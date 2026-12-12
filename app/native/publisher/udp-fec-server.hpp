#pragma once
// Direct UDP + Reed-Solomon FEC server.
#include "prelude.hpp"

namespace screensh_direct {

// --- Direct UDP + Reed-Solomon FEC Server (Sunshine-style zero-congestion-throttle fan-out) ---
struct QwaveApi {
    using FnCreateHandle = BOOL(WINAPI*)(PQOS_VERSION, PHANDLE);
    using FnCloseHandle = BOOL(WINAPI*)(HANDLE);
    using FnAddSocketToFlow = BOOL(WINAPI*)(HANDLE, SOCKET, PSOCKADDR, QOS_TRAFFIC_TYPE, DWORD, PQOS_FLOWID);
    using FnRemoveSocketFromFlow = BOOL(WINAPI*)(HANDLE, SOCKET, QOS_FLOWID, DWORD);
    HMODULE dll = nullptr;
    HANDLE handle = nullptr;
    FnCreateHandle createHandle = nullptr;
    FnCloseHandle closeHandle = nullptr;
    FnAddSocketToFlow addSocket = nullptr;
    FnRemoveSocketFromFlow removeSocket = nullptr;

    bool ensureInit() {
        if (handle) return true;
        if (!dll) {
            dll = LoadLibraryExA("qwave.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
            if (!dll) return false;
            createHandle = reinterpret_cast<FnCreateHandle>(GetProcAddress(dll, "QOSCreateHandle"));
            closeHandle = reinterpret_cast<FnCloseHandle>(GetProcAddress(dll, "QOSCloseHandle"));
            addSocket = reinterpret_cast<FnAddSocketToFlow>(GetProcAddress(dll, "QOSAddSocketToFlow"));
            removeSocket = reinterpret_cast<FnRemoveSocketFromFlow>(GetProcAddress(dll, "QOSRemoveSocketFromFlow"));
        }
        if (!createHandle || !addSocket || !removeSocket) return false;
        QOS_VERSION ver{1, 0};
        return createHandle(&ver, &handle) != FALSE && handle != nullptr;
    }

    QOS_FLOWID addFlow(SOCKET sock, const sockaddr_in& addr) {
        if (!ensureInit() || sock == INVALID_SOCKET) return 0;
        QOS_FLOWID flowId = 0;
        if (!addSocket(handle, sock, reinterpret_cast<PSOCKADDR>(const_cast<sockaddr_in*>(&addr)),
                       QOSTrafficTypeAudioVideo, QOS_NON_ADAPTIVE_FLOW, &flowId)) {
            return 0;
        }
        return flowId;
    }

    void removeFlow(SOCKET sock, QOS_FLOWID flowId) {
        if (handle && flowId && removeSocket && sock != INVALID_SOCKET) {
            removeSocket(handle, sock, flowId, 0);
        }
    }

    void shutdown() {
        if (handle && closeHandle) {
            closeHandle(handle);
            handle = nullptr;
        }
        if (dll) {
            FreeLibrary(dll);
            dll = nullptr;
        }
        createHandle = nullptr;
        closeHandle = nullptr;
        addSocket = nullptr;
        removeSocket = nullptr;
    }
};

class UdpFecServer {
public:
    UdpFecServer(KeyframeHub& keyHub, BweBitrateHub& bweHub, VideoCodecType initialCodec,
                 std::function<int()> bitrateKbpsFn, bool hasAudio, int audioBitrateKbps)
        : keyHub_(keyHub), bweHub_(bweHub), codecType_(initialCodec),
          bitrateKbpsFn_(std::move(bitrateKbpsFn)), hasAudio_(hasAudio),
          audioBitrateBps_(std::clamp(audioBitrateKbps, 32, 320) * 1000) {}

    ~UdpFecServer() { stop(); }

    bool start() {
        sock_ = screensh_udpfec::openUdpSocket(port_, false);
        if (sock_ == INVALID_SOCKET) return false;
        {
            GUID guid = WSAID_WSASENDMSG;
            DWORD bytes = 0;
            if (WSAIoctl(sock_, SIO_GET_EXTENSION_FUNCTION_POINTER, &guid, sizeof(guid),
                         &pfnWSASendMsg_, sizeof(pfnWSASendMsg_), &bytes, nullptr, nullptr) == SOCKET_ERROR) {
                pfnWSASendMsg_ = nullptr;
                gsoUnsupported_.store(true, std::memory_order_relaxed);
            }
        }
        if (hasAudio_) {
            int err = 0;
            opusEnc_ = opus_encoder_create(48000, 2, OPUS_APPLICATION_RESTRICTED_LOWDELAY, &err);
            if (opusEnc_ && err == OPUS_OK) {
                opus_encoder_ctl(opusEnc_, OPUS_SET_BITRATE(audioBitrateBps_));
                opus_encoder_ctl(opusEnc_, OPUS_SET_VBR(0));
            } else if (opusEnc_) {
                opus_encoder_destroy(opusEnc_);
                opusEnc_ = nullptr;
            }
        }
        txStopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        running_ = true;
        rxThread_ = std::thread([this] { rxLoop(); });
        txThread_ = std::thread([this] { txLoop(); });
        pacedTxThread_ = std::thread([this] { pacedTxLoop(); });
        return true;
    }

    void stop() {
        {
            std::lock_guard lock(txMu_);
            running_ = false;
            videoQueue_.clear();
        }
        txCv_.notify_all();
        {
            std::lock_guard lock(pacedTxMu_);
            pacedFrames_.clear();
        }
        pacedTxCv_.notify_one();
        if (txStopEvent_) SetEvent(txStopEvent_);
        if (txThread_.joinable()) txThread_.join();
        if (pacedTxThread_.joinable()) pacedTxThread_.join();
        if (txStopEvent_) {
            CloseHandle(txStopEvent_);
            txStopEvent_ = nullptr;
        }
        if (rxThread_.joinable()) rxThread_.join();
        std::lock_guard audioLock(audioMu_);
        audioAccum_.clear();
        audioAccumOffset_ = 0;
        {
            std::lock_guard lock(mu_);
            for (const auto& [_, peer] : peers_) {
                if (peer.qosFlowId) qwave_.removeFlow(sock_, peer.qosFlowId);
                bweHub_.unregisterPeer(peer.bwePeerId);
            }
            peers_.clear();
            activeCount_ = 0;
            refreshAudioTargetsLocked();
        }
        qwave_.shutdown();
        if (sock_ != INVALID_SOCKET) {
            closesocket(sock_);
            sock_ = INVALID_SOCKET;
        }
        pfnWSASendMsg_ = nullptr;
        if (opusEnc_) {
            opus_encoder_destroy(opusEnc_);
            opusEnc_ = nullptr;
        }
    }

    struct ObsCachedFrame {
        std::vector<uint8_t> bytes;
        uint64_t tsUs = 0;
        bool key = false;
    };

    uint16_t port() const { return port_; }
    void setObsMode(bool enabled) {
        std::lock_guard lock(txMu_);
        obsMode_ = enabled;
        externalEncoder_.store(enabled, std::memory_order_relaxed);
    }
    void setCodecType(VideoCodecType codec) { codecType_.store(codec, std::memory_order_relaxed); }
    VideoCodecType codecType() const { return codecType_.load(std::memory_order_relaxed); }
    bool isAv1() const { return codecType_.load(std::memory_order_relaxed) == kVideoCodecAV1; }
    bool isHevc() const { return codecType_.load(std::memory_order_relaxed) == kVideoCodecH265; }
    bool hasAudio() const { return hasAudio_; }

    uint32_t registerPeer(const std::string& peerId) {
        std::lock_guard lock(mu_);
        uint32_t sid = ++nextSessionId_;
        if (!sid) sid = ++nextSessionId_;
        auto& peer = peers_[peerId];
        if (peer.bwePeerId) bweHub_.unregisterPeer(peer.bwePeerId);
        peer = PeerEntry{sid, {}, false, false, TimeMillis(), bweHub_.registerPeer()};
        return sid;
    }

    void activatePeer(const std::string& peerId, const std::vector<std::pair<std::string, uint16_t>>& endpoints) {
        std::vector<sockaddr_in> addrs;
        uint32_t sid = 0;
        sockaddr_in qosAddr{};
        bool needQos = false;
        bool addrReadyNow = false;
        {
            std::lock_guard lock(mu_);
            auto it = peers_.find(peerId);
            if (it == peers_.end()) return;
            it->second.active = true;
            it->second.lastSeenMs = TimeMillis();
            sid = it->second.sessionId;
            for (const auto& [ip, port] : endpoints) {
                sockaddr_in a{};
                if (screensh_udpfec::makeSockAddr(ip, port, a)) addrs.push_back(a);
            }
            if (!addrs.empty() && !it->second.addrReady) {
                it->second.addr = addrs[0];
                it->second.addrReady = true;
            }
            addrReadyNow = it->second.addrReady;
            if (!it->second.qosFlowId) {
                if (it->second.addrReady && it->second.addr.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) {
                    qosAddr = it->second.addr;
                    needQos = true;
                } else {
                    for (const auto& a : addrs) {
                        if (a.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) {
                            qosAddr = a;
                            needQos = true;
                            break;
                        }
                    }
                }
            }
            activeCount_.store(countActiveLocked(), std::memory_order_release);
            refreshAudioTargetsLocked();
        }
        if (needQos && sock_ != INVALID_SOCKET) {
            const QOS_FLOWID fid = qwave_.addFlow(sock_, qosAddr);
            if (fid) {
                std::lock_guard lock(mu_);
                auto it = peers_.find(peerId);
                if (it != peers_.end() && !it->second.qosFlowId) {
                    it->second.qosFlowId = fid;
                } else {
                    qwave_.removeFlow(sock_, fid);
                }
            }
        }
        // Send initial HELLO punch packets to all advertised endpoints
        if (sock_ != INVALID_SOCKET && sid) {
            screensh_udpfec::PacketHeader hello{};
            hello.magic = screensh_udpfec::kMagic;
            hello.sessionId = sid;
            hello.type = screensh_udpfec::kPktHello;
            hello.timestampUs = static_cast<uint64_t>(TimeMicros());
            for (const auto& a : addrs) {
                sendto(sock_, reinterpret_cast<const char*>(&hello), sizeof(hello), 0,
                       reinterpret_cast<const sockaddr*>(&a), sizeof(a));
            }
        }
        keyHub_.requestImmediate();
        if (addrReadyNow && sid) {
            triggerObsGopCatchup(sid, /*ignoreCooldown=*/true);
        }
    }

    void removePeer(const std::string& peerId) {
        size_t activeAfter = 0;
        {
            std::lock_guard lock(mu_);
            auto peer = peers_.find(peerId);
            if (peer != peers_.end()) {
                if (peer->second.qosFlowId) {
                    qwave_.removeFlow(sock_, peer->second.qosFlowId);
                    peer->second.qosFlowId = 0;
                }
                bweHub_.unregisterPeer(peer->second.bwePeerId);
                peers_.erase(peer);
            }
            activeAfter = countActiveLocked();
            activeCount_.store(activeAfter, std::memory_order_release);
            refreshAudioTargetsLocked();
        }
        if (activeAfter == 0) {
            std::lock_guard lock(txMu_);
            videoQueue_.clear();
            waitingForKey_ = true;
        }
    }

    uint32_t rfiCount() const { return rfiCount_.load(std::memory_order_relaxed); }
    uint32_t lastRfiFirst() const { return lastRfiFirst_.load(std::memory_order_relaxed); }
    uint32_t lastRfiLast() const { return lastRfiLast_.load(std::memory_order_relaxed); }

    // While a link is congested, skip frames before encoding them. Dropping encoded ones costs a keyframe.
    bool congestionBacklog() {
        if (!encoderCongestionCap()) return false;
        std::lock_guard lock(txMu_);
        return videoQueue_.size() >= 2;
    }

    void setSenderDiag(std::string text) {
        std::lock_guard lock(diagMu_);
        senderDiag_ = std::move(text);
    }

    bool hasActivePeers() const {
        return activeCount_.load(std::memory_order_acquire) > 0;
    }

    bool snapshotObsGopCache(std::vector<ObsCachedFrame>& out) {
        out.clear();
        std::lock_guard lock(txMu_);
        if (!obsMode_ || !obsGopComplete_ || obsGopCache_.empty() || !obsGopCache_.front().key) {
            return false;
        }
        out.reserve(obsGopCache_.size());
        for (const auto& job : obsGopCache_) {
            out.push_back(ObsCachedFrame{job.bytes, job.tsUs, job.key});
        }
        return true;
    }

    void triggerObsGopCatchup(uint32_t sessionId, bool ignoreCooldown) {
        if (!sessionId || !running_) return;
        bool pushed = false;
        {
            // Lock order invariant: txMu_ -> mu_
            std::lock_guard txLock(txMu_);
            if (!running_ || !obsMode_ || !obsGopComplete_ || obsGopCache_.empty() ||
                !obsGopCache_.front().key ||
                obsGopCache_.size() > kMaxObsCatchupFrames ||
                obsGopBytes_ > kMaxObsCatchupBytes) {
                return;
            }
            const int64_t nowMs = TimeMillis();
            {
                std::lock_guard muLock(mu_);
                PeerEntry* targetPeer = nullptr;
                for (auto& [_, p] : peers_) {
                    if (p.sessionId == sessionId) {
                        targetPeer = &p;
                        break;
                    }
                }
                if (!targetPeer || !targetPeer->active || !targetPeer->addrReady) return;
                if (!ignoreCooldown && targetPeer->lastGopCatchupMs > 0 &&
                    nowMs - targetPeer->lastGopCatchupMs < kObsCatchupCooldownMs) {
                    return;
                }
                std::erase_if(videoQueue_, [&](const VideoJob& j) {
                    return j.targetSessionId == sessionId;
                });
                size_t pendingUnicast = 0;
                for (const auto& j : videoQueue_) {
                    if (j.targetSessionId != 0) ++pendingUnicast;
                }
                if (pendingUnicast + obsGopCache_.size() > kMaxPendingUnicastFrames) {
                    return;
                }
                for (const auto& job : obsGopCache_) {
                    VideoJob copy = job;
                    copy.targetSessionId = sessionId;
                    videoQueue_.push_back(std::move(copy));
                }
                waitingForKey_ = false;
                targetPeer->minBroadcastSeq = obsGopCache_.back().seq;
                targetPeer->lastGopCatchupMs = nowMs;
                pushed = true;
            }
        }
        if (pushed) txCv_.notify_one();
    }

    void sendVideoFrame(const uint8_t* data, size_t size, uint64_t tsUs, bool isKey) {
        if (!running_ || !data || !size) return;
        const bool active = hasActivePeers();
        if (!active && !obsMode_) return;
        {
            std::lock_guard lock(txMu_);
            if (!running_) return;
            uint64_t seq = 0;
            if (obsMode_) {
                seq = ++obsFrameSeq_;
                if (isKey) {
                    obsGopCache_.clear();
                    obsGopBytes_ = 0;
                    if (size <= kMaxObsCatchupBytes) {
                        obsGopCache_.push_back(VideoJob{std::vector<uint8_t>(data, data + size), tsUs, true, 0, seq});
                        obsGopBytes_ = size;
                        obsGopComplete_ = true;
                    } else {
                        obsGopComplete_ = false;
                    }
                } else if (obsGopComplete_ && !obsGopCache_.empty() &&
                           obsGopCache_.size() < kMaxObsCatchupFrames &&
                           obsGopBytes_ + size <= kMaxObsCatchupBytes) {
                    obsGopCache_.push_back(VideoJob{std::vector<uint8_t>(data, data + size), tsUs, false, 0, seq});
                    obsGopBytes_ += size;
                } else {
                    obsGopCache_.clear();
                    obsGopBytes_ = 0;
                    obsGopComplete_ = false;
                }
            }
            if (!active) return;
            if (waitingForKey_ && !isKey) return;
            const size_t maxQueue = obsMode_ ? 160 : 8;
            size_t broadcastCount = 0;
            for (const auto& j : videoQueue_) {
                if (j.targetSessionId == 0) ++broadcastCount;
            }
            if (broadcastCount >= maxQueue && !isKey) {
                std::erase_if(videoQueue_, [](const VideoJob& job) { return job.targetSessionId == 0 && !job.key; });
                waitingForKey_ = true;
                keyHub_.requestImmediate();
                return;
            }
            if (isKey) {
                videoQueue_.clear();
                waitingForKey_ = false;
            }
            videoQueue_.push_back(VideoJob{std::vector<uint8_t>(data, data + size), tsUs, isKey, 0, seq});
        }
        txCv_.notify_one();
    }

private:
    struct VideoJob {
        std::vector<uint8_t> bytes;
        uint64_t tsUs = 0;
        bool key = false;
        uint32_t targetSessionId = 0;
        uint64_t seq = 0;
    };

    struct TxScratch {
        std::vector<uint8_t> dataFlat;
        std::vector<const uint8_t*> blockPtrs;
        std::vector<std::vector<uint8_t>> parityShards;
        std::vector<std::vector<uint8_t>> blkParity;
        std::vector<uint16_t> sendOrder;
        std::vector<std::vector<uint16_t>> blockLists;
        std::vector<uint8_t> gsoBuf;
        std::vector<uint8_t> fallbackPkt;
    };

    struct SendTarget {
        uint32_t sid = 0;
        sockaddr_in addr{};
        uint32_t frameId = 0;
        int capKbps = 0;
        int64_t sendAtUs = 0;
    };

    struct PacedFrame {
        SendTarget target;
        std::vector<uint8_t> packets;
        size_t packetSize = 0;
        size_t offset = 0;
    };

    // Slow links share a timer, with their own deadlines. No wait for a slow link
    // can hold up the broadcast queue or another paced viewer.
    void pacedTxLoop() {
        std::unique_lock lock(pacedTxMu_);
        while (running_) {
            if (pacedFrames_.empty()) {
                pacedTxCv_.wait(lock);
                continue;
            }
            auto next = pacedFrames_.begin();
            const int64_t waitUs = next->first - TimeMicros();
            if (waitUs > 0) {
                pacedTxCv_.wait_for(lock, std::chrono::microseconds(waitUs));
                continue;
            }
            auto frame = pacedFrames_.extract(next);
            lock.unlock();
            auto& job = frame.mapped();
            const size_t bytes = std::min(job.packetSize * 2, job.packets.size() - job.offset);
            const size_t wireBytes = bytes + bytes / job.packetSize * kIpUdpHeaderBytes;
            const int64_t sentAtUs = TimeMicros();
            int64_t nextShardUs = 0;
            {
                std::lock_guard peerLock(mu_);
                for (auto& [_, peer] : peers_) {
                    if (peer.sessionId != job.target.sid || !peer.active || !peer.addrReady) continue;
                    // A late burst must complete before any newer frame starts.
                    if (job.target.frameId != peer.firstPacedFrameId || sentAtUs < peer.nextPacedShardUs) {
                        nextShardUs = std::max(sentAtUs + 1000, peer.nextPacedShardUs);
                        break;
                    }
                    for (size_t end = job.offset + bytes; job.offset < end; job.offset += job.packetSize) {
                        sendto(sock_, reinterpret_cast<const char*>(job.packets.data() + job.offset),
                               static_cast<int>(job.packetSize), 0, reinterpret_cast<const sockaddr*>(&peer.addr),
                               sizeof(peer.addr));
                    }
                    peer.sentWireBytes += wireBytes;
                    nextShardUs = sentAtUs + static_cast<int64_t>(wireBytes) * 8000 / job.target.capKbps;
                    peer.nextPacedShardUs = nextShardUs;
                    if (job.offset == job.packets.size()) {
                        --peer.pacedFrames;
                        ++peer.firstPacedFrameId;
                    }
                    break;
                }
            }
            lock.lock();
            if (nextShardUs && job.offset < job.packets.size() && running_) {
                frame.key() = nextShardUs;
                pacedFrames_.insert(std::move(frame));
            }
        }
    }

    void txLoop() {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        const HANDLE timer = txStopEvent_ ? CreateWaitableTimerExW(nullptr, nullptr,
            CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_MODIFY_STATE | SYNCHRONIZE) : nullptr;
        int64_t nextSendUs = 0;
        TxScratch scratch;
        while (running_) {
            std::unique_lock lock(txMu_);
            txCv_.wait(lock, [&] { return !running_ || !videoQueue_.empty(); });
            if (!running_) break;
            auto job = std::move(videoQueue_.front());
            videoQueue_.pop_front();
            const bool catchupPace = obsMode_ && videoQueue_.size() > 4;
            const bool catchupKey = catchupPace && job.key;
            lock.unlock();
            const bool allLoopback = sendJob(job, nextSendUs, timer, scratch);
            if (!allLoopback && catchupPace && running_) Sleep(catchupKey ? 45 : 10);
        }
        if (timer) CloseHandle(timer);
    }

    bool sendJob(VideoJob& job, int64_t& nextSendUs, HANDLE timer, TxScratch& scratch) {
        if (job.bytes.empty()) return true;
        const size_t frameSize = job.bytes.size();
        const uint32_t curFec = fecPercent_.load(std::memory_order_relaxed);
        const uint32_t frameFec = (job.key && curFec > 20) ? std::max<uint32_t>(curFec, 100u) : curFec;
        const uint16_t minParity = (curFec >= 60 || (job.key && curFec > 20))
            ? 4
            : (curFec >= 35 ? 3 : screensh_udpfec::kMinParityShards);
        uint16_t k = 0, m = 0;
        size_t shardSize = 0;
        if (!screensh_udpfec::computeVideoFecLayout(frameSize, frameFec, k, m, shardSize, minParity)) return true;
        const size_t pktSize = sizeof(screensh_udpfec::PacketHeader) + shardSize;
        const uint64_t plannedWireBytes = static_cast<uint64_t>(k + m) * (pktSize + kIpUdpHeaderBytes);
        std::vector<SendTarget> targets;
        std::vector<SendTarget> pacedTargets;
        bool allLoopback = true;
        {
            std::lock_guard lock(mu_);
            const bool sharedEncoder = activeCount_.load(std::memory_order_relaxed) > 1;
            const int64_t nowUs = TimeMicros();
            for (auto& [_, p] : peers_) {
                if (!p.active || !p.addrReady) continue;
                if (job.targetSessionId != 0) {
                    if (p.sessionId != job.targetSessionId) continue;
                } else if (job.seq != 0 && job.seq <= p.minBroadcastSeq) {
                    continue;
                }
                const int cap = sharedEncoder ? p.congestion.capKbps() : 0;
                const int64_t sendAtUs = std::max(nowUs, p.pacedUntilUs);
                const int64_t finishUs = cap ? sendAtUs + static_cast<int64_t>(plannedWireBytes) * 8000 / cap : 0;
                // Keep a short prefix of a GOP when the keyframe itself consumes
                // more than the normal queue budget.
                const bool withinPrefix = !job.key && finishUs <= p.pacedPrefixUntilUs;
                // Encoded deltas depend on earlier deltas. After omitting one,
                // wait for a keyframe before admitting any more for this peer.
                const bool backlog = cap ? p.pacedFrames >= 12 || (sendAtUs - nowUs > 20000 && !withinPrefix)
                                         : p.pacedFrames != 0;
                if (backlog || (p.needsPacedKey && !job.key)) {
                    p.needsPacedKey = true;
                    if (!backlog) requestPacedKey(nowUs / 1000);
                    continue;
                }
                p.needsPacedKey = false;
                const uint32_t peerFrameId = ++p.nextFrameId;
                if (cap) {
                    if (!p.pacedFrames) p.firstPacedFrameId = peerFrameId;
                    ++p.pacedFrames;
                    p.pacedUntilUs = finishUs;
                    if (job.key) p.pacedPrefixUntilUs = finishUs + 400000;
                    pacedTargets.push_back(SendTarget{p.sessionId, p.addr, peerFrameId, cap, sendAtUs});
                } else {
                    if (p.addr.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) allLoopback = false;
                    targets.push_back(SendTarget{p.sessionId, p.addr, peerFrameId});
                }
            }
        }
        if (targets.empty() && pacedTargets.empty()) return true;
        const uint8_t baseFlags = (job.key ? screensh_udpfec::kFlagKeyFrame : 0) |
            (isAv1() ? screensh_udpfec::kFlagAv1 : isHevc() ? screensh_udpfec::kFlagHevc : 0);

        // Prepare contiguous zero-padded data shards in reusable flat buffer on txLoop thread
        const size_t totalDataBytes = static_cast<size_t>(k) * shardSize;
        if (scratch.dataFlat.size() < totalDataBytes) scratch.dataFlat.resize(totalDataBytes);
        std::memcpy(scratch.dataFlat.data(), job.bytes.data(), frameSize);
        if (totalDataBytes > frameSize) {
            std::memset(scratch.dataFlat.data() + frameSize, 0, totalDataBytes - frameSize);
        }

        std::vector<screensh_udpfec::FecBlockRange> blocks;
        if (m > 0) {
            blocks = screensh_udpfec::computeFecBlocks(k, m);
            if (blocks.size() == 1) {
                const auto& blk = blocks[0];
                scratch.blockPtrs.resize(blk.dataCount);
                for (uint16_t i = 0; i < blk.dataCount; ++i) {
                    scratch.blockPtrs[i] = scratch.dataFlat.data() + static_cast<size_t>(blk.dataStart + i) * shardSize;
                }
                if (!screensh_udpfec::rsEncode(scratch.blockPtrs, scratch.parityShards, shardSize, blk.parityCount)) {
                    m = 0;
                    blocks.clear();
                }
            } else {
                scratch.parityShards.resize(m);
                for (const auto& blk : blocks) {
                    if (blk.parityCount == 0) continue;
                    scratch.blockPtrs.resize(blk.dataCount);
                    for (uint16_t i = 0; i < blk.dataCount; ++i) {
                        scratch.blockPtrs[i] = scratch.dataFlat.data() + static_cast<size_t>(blk.dataStart + i) * shardSize;
                    }
                    if (!screensh_udpfec::rsEncode(scratch.blockPtrs, scratch.blkParity, shardSize, blk.parityCount)) {
                        m = 0;
                        blocks.clear();
                        break;
                    }
                    for (uint16_t i = 0; i < blk.parityCount; ++i) {
                        scratch.parityShards[blk.parityStart - k + i].assign(
                            scratch.blkParity[i].begin(), scratch.blkParity[i].end());
                    }
                }
            }
        }

        const uint16_t total = static_cast<uint16_t>(k + m);
        const uint64_t wireBytes = static_cast<uint64_t>(total) * (pktSize + kIpUdpHeaderBytes);
        {
            std::lock_guard lock(mu_);
            for (auto& [_, p] : peers_) {
                if (std::any_of(targets.begin(), targets.end(),
                        [&](const SendTarget& target) { return target.sid == p.sessionId; })) p.sentWireBytes += wireBytes;
            }
        }
        // Parity and headers weigh more on small frames, so measure the overhead instead of assuming it.
        wireRatio_.store(wireRatio_.load(std::memory_order_relaxed) * 0.95 +
            0.05 * static_cast<double>(wireBytes) / static_cast<double>(frameSize), std::memory_order_relaxed);
        scratch.sendOrder.clear();
        scratch.sendOrder.reserve(total);
        if (blocks.size() > 1) {
            scratch.blockLists.resize(blocks.size());
            size_t maxBlockLen = 0;
            for (size_t b = 0; b < blocks.size(); ++b) {
                const auto& blk = blocks[b];
                scratch.blockLists[b].clear();
                scratch.blockLists[b].reserve(blk.dataCount + blk.parityCount);
                for (uint16_t i = 0; i < blk.dataCount; ++i) scratch.blockLists[b].push_back(static_cast<uint16_t>(blk.dataStart + i));
                for (uint16_t i = 0; i < blk.parityCount; ++i) scratch.blockLists[b].push_back(static_cast<uint16_t>(blk.parityStart + i));
                maxBlockLen = std::max(maxBlockLen, scratch.blockLists[b].size());
            }
            for (size_t r = 0; r < maxBlockLen; ++r) {
                for (size_t b = 0; b < blocks.size(); ++b) {
                    if (r < scratch.blockLists[b].size()) scratch.sendOrder.push_back(scratch.blockLists[b][r]);
                }
            }
        } else if (m > 0) {
            uint16_t di = 0, pi = 0;
            while (di < k || pi < m) {
                const uint32_t nextDataRatio = (di < k) ? (static_cast<uint32_t>(di) * m) : UINT32_MAX;
                const uint32_t nextParityRatio = (pi < m) ? (static_cast<uint32_t>(pi) * k) : UINT32_MAX;
                if (di < k && nextDataRatio <= nextParityRatio) {
                    scratch.sendOrder.push_back(di++);
                } else if (pi < m) {
                    scratch.sendOrder.push_back(static_cast<uint16_t>(k + pi++));
                }
            }
        } else {
            for (uint16_t i = 0; i < total; ++i) scratch.sendOrder.push_back(i);
        }

        const int64_t targetKbps = static_cast<int64_t>(bitrateKbpsFn_ ? bitrateKbpsFn_() : 4000);
        const bool weakNetPacing = !allLoopback && curFec >= 35;
        const int congestionCap = encoderCongestionCap();
        const bool paced = !allLoopback || congestionCap;
        // Never burst much faster than a congested link drains, or its queue drops keyframes whole.
        const int64_t perPeerBps = congestionCap
            ? static_cast<int64_t>(congestionCap) * 1000 / 8 * 115 / 100
            : weakNetPacing
            ? std::max<int64_t>(targetKbps * 1000 / 8 * 2, 1200000)
            : (targetKbps < 4000
                ? std::max<int64_t>(targetKbps * 1000 / 8 * 3, 500000)
                : std::max<int64_t>(targetKbps * 1000 / 8 * 4, 2500000));
        const int64_t paceBps = perPeerBps * static_cast<int64_t>(targets.size());
        const size_t minBatch = std::max<size_t>(pktSize * 8, 16384);
        const size_t batchLimit = weakNetPacing || congestionCap
            ? std::max<size_t>(pktSize * 2, 2800)
            : static_cast<size_t>(std::clamp<int64_t>(paceBps / 1000, minBatch, 65536));
        size_t batchBytes = 0;

        if (paced) {
            const int64_t nowUs = TimeMicros();
            if (nextSendUs <= 0 || nowUs - nextSendUs > 20000) {
                nextSendUs = nowUs;
            }
        }

        auto fillShardPacket = [&](uint8_t* dst, uint32_t sid, uint32_t frameId, uint16_t idx, uint8_t flags = 0) {
            const bool isParity = idx >= k;
            auto* hdr = reinterpret_cast<screensh_udpfec::PacketHeader*>(dst);
            hdr->magic = screensh_udpfec::kMagic;
            hdr->sessionId = sid;
            hdr->type = screensh_udpfec::kPktVideoShard;
            hdr->flags = baseFlags | flags | (isParity ? screensh_udpfec::kFlagParity : 0);
            hdr->shardIdx = idx;
            hdr->dataShards = k;
            hdr->parityShards = m;
            hdr->frameId = frameId;
            hdr->frameSize = static_cast<uint32_t>(frameSize);
            hdr->timestampUs = job.tsUs;
            const uint8_t* src = isParity
                ? scratch.parityShards[idx - k].data()
                : (scratch.dataFlat.data() + static_cast<size_t>(idx) * shardSize);
            std::memcpy(dst + sizeof(screensh_udpfec::PacketHeader), src, shardSize);
        };

        for (const auto& target : pacedTargets) {
            PacedFrame frame{target, std::vector<uint8_t>(total * pktSize), pktSize};
            for (size_t i = 0; i < total; ++i) {
                fillShardPacket(frame.packets.data() + i * pktSize, target.sid, target.frameId,
                                scratch.sendOrder[i], screensh_udpfec::kFlagPaced);
            }
            std::lock_guard lock(pacedTxMu_);
            if (running_) pacedFrames_.emplace(target.sendAtUs, std::move(frame));
        }
        if (!pacedTargets.empty()) pacedTxCv_.notify_one();
        if (targets.empty()) return allLoopback;

        auto sendSingleShard = [&](uint32_t sid, const sockaddr_in& addr, uint32_t frameId, uint16_t idx, std::vector<uint8_t>& pkt) -> bool {
            if (!running_) return false;
            if (paced && batchBytes > 0 && batchBytes + pktSize > batchLimit) {
                waitForPacer(nextSendUs, timer);
                if (!running_) return false;
                batchBytes = 0;
            }
            fillShardPacket(pkt.data(), sid, frameId, idx);
            sendto(sock_, reinterpret_cast<const char*>(pkt.data()), static_cast<int>(pktSize), 0,
                   reinterpret_cast<const sockaddr*>(&addr), sizeof(addr));
            if (paced) {
                batchBytes += pktSize;
                nextSendUs += static_cast<int64_t>(pktSize) * 1000000 / paceBps;
            }
            return true;
        };

        if (!gsoUnsupported_.load(std::memory_order_relaxed) && pfnWSASendMsg_) {
            const size_t maxBatchPkts = std::max<size_t>(
                1, std::min<size_t>(64, std::min<size_t>(65536 / pktSize, batchLimit / pktSize)));
            const size_t needGsoBytes = maxBatchPkts * pktSize;
            if (scratch.gsoBuf.size() < needGsoBytes) scratch.gsoBuf.resize(needGsoBytes);
            if (scratch.fallbackPkt.size() < pktSize) scratch.fallbackPkt.resize(pktSize);

            for (const auto& target : targets) {
                uint16_t pos = 0;
                while (pos < total) {
                    if (!running_) return allLoopback;
                    if (gsoUnsupported_.load(std::memory_order_relaxed)) {
                        if (!sendSingleShard(target.sid, target.addr, target.frameId, scratch.sendOrder[pos], scratch.fallbackPkt)) return allLoopback;
                        ++pos;
                        continue;
                    }
                    const size_t batchCount = std::min<size_t>(total - pos, maxBatchPkts);
                    const size_t batchSize = batchCount * pktSize;
                    if (paced && batchBytes > 0 && batchBytes + batchSize > batchLimit) {
                        waitForPacer(nextSendUs, timer);
                        if (!running_) return allLoopback;
                        batchBytes = 0;
                    }
                    for (size_t b = 0; b < batchCount; ++b) {
                        fillShardPacket(scratch.gsoBuf.data() + b * pktSize, target.sid, target.frameId, scratch.sendOrder[pos + b]);
                    }
                    if (batchCount == 1) {
                        sendto(sock_, reinterpret_cast<const char*>(scratch.gsoBuf.data()), static_cast<int>(pktSize), 0,
                               reinterpret_cast<const sockaddr*>(&target.addr), sizeof(target.addr));
                    } else {
                        WSABUF iov{};
                        iov.len = static_cast<ULONG>(batchSize);
                        iov.buf = reinterpret_cast<CHAR*>(scratch.gsoBuf.data());
                        char ctrlBuf[WSA_CMSG_SPACE(sizeof(DWORD))]{};
                        WSAMSG msg{};
                        msg.name = reinterpret_cast<LPSOCKADDR>(const_cast<sockaddr_in*>(&target.addr));
                        msg.namelen = sizeof(target.addr);
                        msg.lpBuffers = &iov;
                        msg.dwBufferCount = 1;
                        msg.Control.buf = ctrlBuf;
                        msg.Control.len = sizeof(ctrlBuf);
                        WSACMSGHDR* cmsg = WSA_CMSG_FIRSTHDR(&msg);
                        cmsg->cmsg_level = IPPROTO_UDP;
                        cmsg->cmsg_type = UDP_SEND_MSG_SIZE;
                        cmsg->cmsg_len = WSA_CMSG_LEN(sizeof(DWORD));
                        const DWORD segSize = static_cast<DWORD>(pktSize);
                        std::memcpy(WSA_CMSG_DATA(cmsg), &segSize, sizeof(segSize));
                        DWORD bytesSent = 0;
                        if (pfnWSASendMsg_(sock_, &msg, 0, &bytesSent, nullptr, nullptr) == SOCKET_ERROR) {
                            gsoUnsupported_.store(true, std::memory_order_relaxed);
                            if (!sendSingleShard(target.sid, target.addr, target.frameId, scratch.sendOrder[pos], scratch.fallbackPkt)) return allLoopback;
                            ++pos;
                            continue;
                        }
                    }
                    if (paced) {
                        batchBytes += batchSize;
                        nextSendUs += static_cast<int64_t>(batchSize) * 1000000 / paceBps;
                    }
                    pos = static_cast<uint16_t>(pos + batchCount);
                }
            }
            return allLoopback;
        }

        if (scratch.fallbackPkt.size() < pktSize) scratch.fallbackPkt.resize(pktSize);
        for (uint16_t pos = 0; pos < total; ++pos) {
            for (const auto& target : targets) {
                if (!sendSingleShard(target.sid, target.addr, target.frameId, scratch.sendOrder[pos], scratch.fallbackPkt)) return allLoopback;
            }
        }
        return allLoopback;
    }

    void waitForPacer(int64_t nextSendUs, HANDLE timer) {
        const int64_t waitUs = nextSendUs - TimeMicros();
        if (waitUs <= 0) return;
        LARGE_INTEGER due{};
        due.QuadPart = -waitUs * 10;
        if (timer && SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE)) {
            const HANDLE handles[] = {txStopEvent_, timer};
            if (WaitForMultipleObjects(2, handles, FALSE, INFINITE) != WAIT_FAILED) return;
        }
        std::unique_lock lock(txMu_);
        txCv_.wait_for(lock, std::chrono::microseconds(waitUs), [&] { return !running_; });
    }

public:
    void pushAudioPcm(const int16_t* pcm, size_t samples) {
        if (!running_ || !hasActivePeers() || !pcm || !samples) return;
        std::vector<float> tmp(samples);
        for (size_t i = 0; i < samples; ++i) {
            tmp[i] = static_cast<float>(pcm[i]) / 32768.0f;
        }
        pushAudioPcmFloat(tmp.data(), tmp.size());
    }

    void pushAudioPcmFloat(const float* pcm, size_t samples) {
        if (!running_ || !hasActivePeers() || !pcm || !samples) return;
        std::lock_guard lock(audioMu_);
        if (!running_ || !opusEnc_) return;
        audioAccum_.insert(audioAccum_.end(), pcm, pcm + samples);
        constexpr size_t kFrameSamples = static_cast<size_t>(screensh_udpfec::kAudioFrameSamples) * 2; // 5ms stereo @ 48kHz
        while (audioAccum_.size() - audioAccumOffset_ >= kFrameSamples) {
            uint8_t encoded[512];
            const int n = opus_encode_float(opusEnc_, audioAccum_.data() + audioAccumOffset_,
                static_cast<int>(screensh_udpfec::kAudioFrameSamples), encoded, sizeof(encoded));
            audioAccumOffset_ += kFrameSamples;
            if (n <= 0) continue;

            std::vector<std::pair<uint32_t, sockaddr_in>> targets;
            {
                std::lock_guard alock(audioTargetsMu_);
                targets = audioTargets_;
            }
            if (targets.empty()) continue;

            const uint32_t seq = audioSeq_++;
            const uint64_t tsUs = static_cast<uint64_t>(TimeMicros());
            std::vector<uint8_t> pkt(sizeof(screensh_udpfec::PacketHeader) + static_cast<size_t>(n));
            auto* hdr = reinterpret_cast<screensh_udpfec::PacketHeader*>(pkt.data());
            hdr->magic = screensh_udpfec::kMagic;
            hdr->type = screensh_udpfec::kPktAudioData;
            hdr->flags = 0;
            hdr->shardIdx = static_cast<uint16_t>(seq % screensh_udpfec::kAudioFecDataShards);
            hdr->dataShards = screensh_udpfec::kAudioFecDataShards;
            hdr->parityShards = screensh_udpfec::kAudioFecParityShards;
            hdr->frameId = seq;
            hdr->frameSize = static_cast<uint32_t>(n);
            hdr->timestampUs = tsUs;
            std::memcpy(pkt.data() + sizeof(screensh_udpfec::PacketHeader), encoded, static_cast<size_t>(n));
            for (const auto& [sid, addr] : targets) {
                hdr->sessionId = sid;
                sendto(sock_, reinterpret_cast<const char*>(pkt.data()), static_cast<int>(pkt.size()), 0,
                       reinterpret_cast<const sockaddr*>(&addr), sizeof(addr));
            }

            // Build 4+2 RS audio FEC block (each shard prefixed with 2-byte original length)
            const uint16_t slot = static_cast<uint16_t>(seq % screensh_udpfec::kAudioFecDataShards);
            if (slot == 0) {
                audioFecBaseSeq_ = seq;
                audioFecBlock_.assign(screensh_udpfec::kAudioFecDataShards, {});
                audioFecMaxLen_ = 0;
            }
            audioFecBlock_[slot].resize(2 + static_cast<size_t>(n));
            audioFecBlock_[slot][0] = static_cast<uint8_t>(n & 0xFF);
            audioFecBlock_[slot][1] = static_cast<uint8_t>((n >> 8) & 0xFF);
            std::memcpy(audioFecBlock_[slot].data() + 2, encoded, static_cast<size_t>(n));
            audioFecMaxLen_ = std::max(audioFecMaxLen_, audioFecBlock_[slot].size());

            if (slot == screensh_udpfec::kAudioFecDataShards - 1 && audioFecMaxLen_ > 2) {
                std::vector<const uint8_t*> ptrs(screensh_udpfec::kAudioFecDataShards);
                for (uint16_t i = 0; i < screensh_udpfec::kAudioFecDataShards; ++i) {
                    audioFecBlock_[i].resize(audioFecMaxLen_, 0);
                    ptrs[i] = audioFecBlock_[i].data();
                }
                std::vector<std::vector<uint8_t>> parity;
                if (screensh_udpfec::rsEncode(ptrs, parity, audioFecMaxLen_, screensh_udpfec::kAudioFecParityShards)) {
                    std::vector<uint8_t> fpkt(sizeof(screensh_udpfec::PacketHeader) + audioFecMaxLen_);
                    auto* fhdr = reinterpret_cast<screensh_udpfec::PacketHeader*>(fpkt.data());
                    fhdr->magic = screensh_udpfec::kMagic;
                    fhdr->type = screensh_udpfec::kPktAudioFec;
                    fhdr->flags = screensh_udpfec::kFlagParity;
                    fhdr->dataShards = screensh_udpfec::kAudioFecDataShards;
                    fhdr->parityShards = screensh_udpfec::kAudioFecParityShards;
                    fhdr->frameId = audioFecBaseSeq_;
                    fhdr->frameSize = static_cast<uint32_t>(audioFecMaxLen_);
                    fhdr->timestampUs = tsUs;
                    for (uint16_t r = 0; r < screensh_udpfec::kAudioFecParityShards; ++r) {
                        fhdr->shardIdx = static_cast<uint16_t>(screensh_udpfec::kAudioFecDataShards + r);
                        std::memcpy(fpkt.data() + sizeof(screensh_udpfec::PacketHeader), parity[r].data(), audioFecMaxLen_);
                        for (const auto& [sid, addr] : targets) {
                            fhdr->sessionId = sid;
                            sendto(sock_, reinterpret_cast<const char*>(fpkt.data()), static_cast<int>(fpkt.size()), 0,
                                   reinterpret_cast<const sockaddr*>(&addr), sizeof(addr));
                        }
                    }
                }
            }
        }
        if (audioAccumOffset_ == audioAccum_.size()) {
            audioAccum_.clear();
            audioAccumOffset_ = 0;
        } else if (audioAccumOffset_ >= kFrameSamples * 8) {
            audioAccum_.erase(audioAccum_.begin(),
                audioAccum_.begin() + static_cast<std::ptrdiff_t>(audioAccumOffset_));
            audioAccumOffset_ = 0;
        }
    }

private:
    struct PeerEntry {
        uint32_t sessionId = 0;
        sockaddr_in addr{};
        bool addrReady = false;
        bool active = false;
        int64_t lastSeenMs = 0;
        uint32_t bwePeerId = 0;
        uint64_t feedbackTimestampUs = 0;
        int64_t feedbackAtMs = 0;
        uint16_t lossPermille = 0;
        uint16_t droppedFrames = 0;
        screensh_udpfec::UdpCongestionControl congestion;
        uint64_t sentWireBytes = 0;
        uint64_t sentWireBytesAtFeedback = 0;
        int64_t lastProbeAtUs = 0;
        bool awaitingProbe = false;
        int64_t pacedUntilUs = 0;
        int64_t pacedPrefixUntilUs = 0;
        int64_t nextPacedShardUs = 0;
        uint32_t firstPacedFrameId = 0;
        int pacedFrames = 0;
        bool needsPacedKey = false;
        QOS_FLOWID qosFlowId = 0;
        uint32_t nextFrameId = 0;
        uint64_t minBroadcastSeq = 0;
        int64_t lastGopCatchupMs = 0;
    };

    size_t countActiveLocked() const {
        size_t n = 0;
        for (const auto& [_, p] : peers_) if (p.active) ++n;
        return n;
    }

    // Must be called while holding mu_.
    void refreshAudioTargetsLocked() {
        std::vector<std::pair<uint32_t, sockaddr_in>> nextTargets;
        nextTargets.reserve(peers_.size());
        for (const auto& [_, p] : peers_) {
            if (p.active && p.addrReady) nextTargets.emplace_back(p.sessionId, p.addr);
        }
        std::lock_guard alock(audioTargetsMu_);
        audioTargets_ = std::move(nextTargets);
    }

    int videoShareKbps(int wireKbps) const {
        return static_cast<int>(wireKbps / std::clamp(wireRatio_.load(std::memory_order_relaxed), 1.05, 3.0));
    }

    int encoderCongestionCap() const {
        return activeCount_.load(std::memory_order_relaxed) == 1
            ? congestionCapKbps_.load(std::memory_order_relaxed) : 0;
    }

    int64_t keyframeIntervalMs() const {
        return encoderCongestionCap() ? 400 : 90;
    }

    void requestPacedKey(int64_t nowMs) {
        constexpr int64_t kPacedKeyIntervalMs = 4000;
        int64_t prev = lastPacedKeyRequestMs_.load(std::memory_order_relaxed);
        if (nowMs - prev >= kPacedKeyIntervalMs &&
            lastPacedKeyRequestMs_.compare_exchange_strong(prev, nowMs, std::memory_order_relaxed)) {
            keyHub_.requestImmediate();
        }
    }

    void maybeSendBandwidthProbe(PeerEntry& peer, int64_t nowMs) {
        using namespace screensh_udpfec;
        const int64_t nowUs = TimeMicros();
        if (!peer.congestion.canProbe(nowMs) || nowUs - peer.lastProbeAtUs < 500000) return;
        peer.lastProbeAtUs = nowUs;
        peer.awaitingProbe = true;
        std::array<uint8_t, kBandwidthProbePacketBytes> packet{};
        PacketHeader hdr{};
        hdr.magic = kMagic;
        hdr.type = kPktBandwidthProbe;
        hdr.sessionId = peer.sessionId;
        hdr.timestampUs = static_cast<uint64_t>(nowUs);
        for (uint16_t i = 0; i < kBandwidthProbePackets; ++i) {
            hdr.shardIdx = i;
            std::memcpy(packet.data(), &hdr, sizeof(hdr));
            sendto(sock_, reinterpret_cast<const char*>(packet.data()), static_cast<int>(packet.size()), 0,
                   reinterpret_cast<const sockaddr*>(&peer.addr), sizeof(peer.addr));
        }
    }

    void rxLoop() {
        uint8_t buf[1500];
        int64_t lastIdrReqMs = 0;
        int64_t lastFeedbackCheckMs = -1;
        int fecCleanWindows = 0;
        auto updateDynamicFec = [&](int64_t checkNowMs, bool stepDownAllowed) {
            uint16_t worstLoss = 0;
            uint16_t worstDropped = 0;
            bool hasRecentFeedback = false;
            bool isolatedCongestion = false;
            int congestionCap = 0;
            {
                std::lock_guard lock(mu_);
                const bool shared = activeCount_.load(std::memory_order_relaxed) > 1;
                for (auto& [_, peer] : peers_) {
                    if (!peer.active) continue;
                    if (!shared) congestionCap = peer.congestion.capKbps();
                    if (!peer.feedbackAtMs) continue;
                    if (peer.addrReady && checkNowMs - peer.feedbackAtMs < 3000)
                        maybeSendBandwidthProbe(peer, checkNowMs);
                    if (checkNowMs - peer.feedbackAtMs > 2000) {
                        if (shared && peer.congestion.capKbps() && checkNowMs - peer.feedbackAtMs <= 3000) continue;
                        bweHub_.unregisterPeer(peer.bwePeerId);
                        peer.bwePeerId = bweHub_.registerPeer();
                        peer.feedbackAtMs = 0;
                        peer.lossPermille = 0;
                        peer.droppedFrames = 0;
                        continue;
                    }
                    hasRecentFeedback = true;
                    // Packets lost to a full queue need less traffic, not more parity.
                    if (shared && (peer.congestion.capKbps() || peer.congestion.congestedSince(checkNowMs, 1500) ||
                                   (peer.droppedFrames && peer.lossPermille >= 100))) {
                        isolatedCongestion = true;
                        continue;
                    }
                    if (peer.congestion.congestedSince(checkNowMs, 1500)) continue;
                    worstLoss = std::max(worstLoss, peer.lossPermille);
                    worstDropped = std::max(worstDropped, peer.droppedFrames);
                }
            }
            congestionCapKbps_.store(congestionCap, std::memory_order_relaxed);
            const int curFec = fecPercent_.load(std::memory_order_relaxed);
            int fec = curFec;
            if ((congestionCap || isolatedCongestion) && worstLoss < 10 && !worstDropped) {
                fecCleanWindows = 0;
                fec = congestionCap ? kCongestedFecPercent : screensh_udpfec::kDefaultFecPercent;
            } else {
                const int nextFec = screensh_udpfec::udpConstantBudgetFecPercent(
                    curFec, hasRecentFeedback ? worstLoss : 0, hasRecentFeedback ? worstDropped : 0, fecCleanWindows);
                if (stepDownAllowed || nextFec > curFec) fec = nextFec;
            }
            fecPercent_.store(fec, std::memory_order_relaxed);
            bweHub_.setNetworkLimits(fec, congestionCap ? videoShareKbps(congestionCap) : 0);
        };
        while (running_) {
            const int64_t now = TimeMillis();
            if (now - lastFeedbackCheckMs >= 200) {
                updateDynamicFec(now, true);
                lastFeedbackCheckMs = now;
            }
            fd_set rfds;
            FD_ZERO(&rfds);
            FD_SET(sock_, &rfds);
            timeval tv{0, 20000};
            if (select(0, &rfds, nullptr, nullptr, &tv) <= 0) continue;
            for (int batch = 0; running_ && batch < 256; ++batch) {
                sockaddr_in from{};
                int fromLen = sizeof(from);
                const int n = recvfrom(sock_, reinterpret_cast<char*>(buf), sizeof(buf), 0,
                                       reinterpret_cast<sockaddr*>(&from), &fromLen);
                if (n < static_cast<int>(sizeof(screensh_udpfec::PacketHeader))) break;
                screensh_udpfec::PacketHeader hdr{};
                std::memcpy(&hdr, buf, sizeof(hdr));
                if (hdr.magic != screensh_udpfec::kMagic) continue;

                bool matched = false;
                bool newlyReady = false;
                bool handledRfi = false;
                bool urgentLossFeedback = false;
                bool liftedLimit = false;
                bool peerActive = false;
                bool pacedPeer = false;
                bool pacedRecoveryReady = false;
                {
                    std::lock_guard lock(mu_);
                    for (auto& [_, p] : peers_) {
                        if (p.sessionId == hdr.sessionId) {
                            pacedPeer = activeCount_.load(std::memory_order_relaxed) > 1 &&
                                (p.congestion.capKbps() || (p.droppedFrames && p.lossPermille >= 100));
                            pacedRecoveryReady = p.pacedFrames == 0;
                            if (hdr.type == screensh_udpfec::kPktBandwidthProbeAck) {
                                if (p.active && p.addrReady && p.addr.sin_addr.s_addr == from.sin_addr.s_addr &&
                                    p.addr.sin_port == from.sin_port && p.awaitingProbe &&
                                    hdr.timestampUs == static_cast<uint64_t>(p.lastProbeAtUs) &&
                                    TimeMicros() - p.lastProbeAtUs <= 1000000 && n == sizeof(hdr) &&
                                    hdr.frameSize > 0 && hdr.frameSize <= 200000) {
                                    p.awaitingProbe = false;
                                    constexpr int probeKbitsUs = static_cast<int>(
                                        (screensh_udpfec::kBandwidthProbePackets - 1) *
                                        (screensh_udpfec::kBandwidthProbePacketBytes + kIpUdpHeaderBytes) * 8000);
                                    const int previousCap = p.congestion.capKbps();
                                    p.congestion.reportProbe(TimeMillis(), probeKbitsUs / static_cast<int>(hdr.frameSize),
                                                             bweHub_.userTarget());
                                    liftedLimit = previousCap && !p.congestion.capKbps();
                                }
                                break;
                            }
                            if (hdr.type == screensh_udpfec::kPktFeedback) {
                                const int64_t receivedAt = TimeMillis();
                                if (p.active && p.addrReady && p.addr.sin_addr.s_addr == from.sin_addr.s_addr &&
                                    p.addr.sin_port == from.sin_port && hdr.timestampUs > p.feedbackTimestampUs &&
                                    receivedAt - p.feedbackAtMs >= 80 &&
                                    n == static_cast<int>(sizeof(hdr) + sizeof(screensh_udpfec::VideoFeedback))) {
                                    screensh_udpfec::VideoFeedback feedback{};
                                    std::memcpy(&feedback, buf + sizeof(hdr), sizeof(feedback));
                                    if (feedback.lossPermille <= 1000 && (feedback.hasSamples || feedback.framesDropped)) {
                                        const int64_t elapsedMs = receivedAt - p.feedbackAtMs; // >= 80, checked above
                                        p.feedbackTimestampUs = hdr.timestampUs;
                                        p.feedbackAtMs = receivedAt;
                                        p.lossPermille = feedback.lossPermille;
                                        p.droppedFrames = feedback.framesDropped;
                                        if (feedback.lossPermille >= 3 || feedback.framesDropped > 0) {
                                            urgentLossFeedback = true;
                                        }
                                        // External OBS encodes by itself: its rate cannot follow the link.
                                        const int maxSampleMs = pacedPeer ? 3000 : 1000;
                                        if (elapsedMs < maxSampleMs && !externalEncoder_.load(std::memory_order_relaxed)) {
                                            const int sentKbps = static_cast<int>(
                                                (p.sentWireBytes - p.sentWireBytesAtFeedback) * 8 / elapsedMs);
                                            p.congestion.update(receivedAt, feedback, sentKbps, bweHub_.userTarget(),
                                                                pacedPeer && p.congestion.capKbps());
                                        }
                                        p.sentWireBytesAtFeedback = p.sentWireBytes;
                                    }
                                }
                                break;
                            }
                            if (hdr.type == screensh_udpfec::kPktRefInvalidate) {
                                screensh_udpfec::RefInvalidatePacket rfi{};
                                if (screensh_udpfec::parseRefInvalidatePayload(
                                        buf + sizeof(screensh_udpfec::PacketHeader),
                                        static_cast<size_t>(n) - sizeof(screensh_udpfec::PacketHeader), rfi)) {
                                    lastRfiFirst_.store(rfi.firstLostFrameId, std::memory_order_relaxed);
                                    lastRfiLast_.store(rfi.lastLostFrameId, std::memory_order_relaxed);
                                    rfiCount_.fetch_add(1, std::memory_order_relaxed);
                                    handledRfi = true;
                                    peerActive = p.active;
                                }
                                break;
                            }
                            if (hdr.type != screensh_udpfec::kPktHello && hdr.type != screensh_udpfec::kPktPing &&
                                hdr.type != screensh_udpfec::kPktIdrReq) break;
                            if (!p.addrReady || p.addr.sin_addr.s_addr != from.sin_addr.s_addr ||
                                p.addr.sin_port != from.sin_port) {
                                p.addr = from;
                                p.addrReady = true;
                                newlyReady = true;
                            }
                            p.lastSeenMs = TimeMillis();
                            peerActive = p.active;
                            matched = true;
                            break;
                        }
                    }
                    if (newlyReady) refreshAudioTargetsLocked();
                }
                if (urgentLossFeedback || liftedLimit) updateDynamicFec(TimeMillis(), false);
                if (handledRfi) {
                    const int64_t requestMs = TimeMillis();
                    if (pacedPeer) {
                        if (pacedRecoveryReady) requestPacedKey(requestMs);
                    } else if (requestMs - lastIdrReqMs >= keyframeIntervalMs()) {
                        lastIdrReqMs = requestMs;
                        keyHub_.requestImmediate();
                    }
                    if (peerActive) triggerObsGopCatchup(hdr.sessionId, /*ignoreCooldown=*/false);
                    continue;
                }
                if (!matched) continue;
                if (newlyReady || hdr.type == screensh_udpfec::kPktHello) {
                    screensh_udpfec::PacketHeader reply = hdr;
                    reply.type = screensh_udpfec::kPktHello;
                    sendto(sock_, reinterpret_cast<const char*>(&reply), sizeof(reply), 0,
                           reinterpret_cast<const sockaddr*>(&from), sizeof(from));
                    if (newlyReady) {
                        keyHub_.requestImmediate();
                        if (peerActive) triggerObsGopCatchup(hdr.sessionId, /*ignoreCooldown=*/true);
                    }
                } else if (hdr.type == screensh_udpfec::kPktPing) {
                    std::string diag;
                    {
                        std::lock_guard dlock(diagMu_);
                        diag = senderDiag_;
                    }
                    std::vector<uint8_t> pongPkt(sizeof(screensh_udpfec::PacketHeader) + diag.size());
                    screensh_udpfec::PacketHeader pong = hdr;
                    pong.type = screensh_udpfec::kPktPong;
                    pong.frameSize = static_cast<uint32_t>(diag.size());
                    std::memcpy(pongPkt.data(), &pong, sizeof(pong));
                    if (!diag.empty()) std::memcpy(pongPkt.data() + sizeof(pong), diag.data(), diag.size());
                    sendto(sock_, reinterpret_cast<const char*>(pongPkt.data()), static_cast<int>(pongPkt.size()), 0,
                           reinterpret_cast<const sockaddr*>(&from), sizeof(from));
                } else if (hdr.type == screensh_udpfec::kPktIdrReq) {
                    const int64_t requestMs = TimeMillis();
                    if (pacedPeer) {
                        if (pacedRecoveryReady) requestPacedKey(requestMs);
                    } else if (requestMs - lastIdrReqMs >= keyframeIntervalMs()) {
                        lastIdrReqMs = requestMs;
                        keyHub_.requestImmediate();
                    }
                    if (peerActive) triggerObsGopCatchup(hdr.sessionId, /*ignoreCooldown=*/false);
                }
            }
        }
    }

public:
    void pushEncodedAudio(const uint8_t* encoded, size_t encLen, uint64_t tsUs) {
        if (!hasAudio_ || !running_ || sock_ == INVALID_SOCKET || !encoded || encLen == 0 || encLen > 1400) return;
        std::vector<std::pair<uint32_t, sockaddr_in>> targets;
        {
            std::lock_guard alock(audioTargetsMu_);
            targets = audioTargets_;
        }
        if (targets.empty()) return;

        std::lock_guard lock(audioMu_);
        const uint32_t seq = audioSeq_++;
        const uint32_t slot = seq % screensh_udpfec::kAudioFecDataShards;
        if (slot == 0) {
            audioFecBlock_.assign(screensh_udpfec::kAudioFecDataShards, {});
            audioFecMaxLen_ = 0;
        }
        if (slot < audioFecBlock_.size()) {
            audioFecBlock_[slot].resize(2 + encLen);
            audioFecBlock_[slot][0] = static_cast<uint8_t>(encLen & 0xff);
            audioFecBlock_[slot][1] = static_cast<uint8_t>((encLen >> 8) & 0xff);
            std::memcpy(audioFecBlock_[slot].data() + 2, encoded, encLen);
            audioFecMaxLen_ = std::max(audioFecMaxLen_, audioFecBlock_[slot].size());
        }

        uint8_t pkt[sizeof(screensh_udpfec::PacketHeader) + 1400];
        auto* hdr = reinterpret_cast<screensh_udpfec::PacketHeader*>(pkt);
        hdr->magic = screensh_udpfec::kMagic;
        hdr->type = screensh_udpfec::kPktAudioData;
        hdr->flags = 0;
        hdr->shardIdx = static_cast<uint16_t>(slot);
        hdr->dataShards = screensh_udpfec::kAudioFecDataShards;
        hdr->parityShards = screensh_udpfec::kAudioFecParityShards;
        hdr->frameId = seq;
        hdr->frameSize = static_cast<uint32_t>(encLen);
        hdr->timestampUs = tsUs;
        std::memcpy(pkt + sizeof(screensh_udpfec::PacketHeader), encoded, encLen);
        for (const auto& [sid, addr] : targets) {
            hdr->sessionId = sid;
            sendto(sock_, reinterpret_cast<const char*>(pkt),
                   static_cast<int>(sizeof(screensh_udpfec::PacketHeader) + encLen), 0,
                   reinterpret_cast<const sockaddr*>(&addr), sizeof(addr));
        }

        if (slot == screensh_udpfec::kAudioFecDataShards - 1 && audioFecMaxLen_ > 2 &&
            audioFecBlock_.size() == screensh_udpfec::kAudioFecDataShards) {
            std::vector<const uint8_t*> ptrs(screensh_udpfec::kAudioFecDataShards);
            for (size_t i = 0; i < screensh_udpfec::kAudioFecDataShards; ++i) {
                if (audioFecBlock_[i].size() < audioFecMaxLen_) audioFecBlock_[i].resize(audioFecMaxLen_, 0);
                ptrs[i] = audioFecBlock_[i].data();
            }
            std::vector<std::vector<uint8_t>> parity;
            if (screensh_udpfec::rsEncode(ptrs, parity, audioFecMaxLen_, screensh_udpfec::kAudioFecParityShards)) {
                const uint32_t baseSeq = seq - (screensh_udpfec::kAudioFecDataShards - 1);
                uint8_t fpkt[sizeof(screensh_udpfec::PacketHeader) + 1400];
                auto* fhdr = reinterpret_cast<screensh_udpfec::PacketHeader*>(fpkt);
                fhdr->magic = screensh_udpfec::kMagic;
                fhdr->type = screensh_udpfec::kPktAudioFec;
                fhdr->flags = screensh_udpfec::kFlagParity;
                fhdr->dataShards = screensh_udpfec::kAudioFecDataShards;
                fhdr->parityShards = screensh_udpfec::kAudioFecParityShards;
                fhdr->frameId = baseSeq;
                fhdr->frameSize = static_cast<uint32_t>(audioFecMaxLen_);
                fhdr->timestampUs = tsUs;
                for (uint16_t p = 0; p < screensh_udpfec::kAudioFecParityShards; ++p) {
                    fhdr->shardIdx = static_cast<uint16_t>(screensh_udpfec::kAudioFecDataShards + p);
                    std::memcpy(fpkt + sizeof(screensh_udpfec::PacketHeader), parity[p].data(), audioFecMaxLen_);
                    for (const auto& [sid, addr] : targets) {
                        fhdr->sessionId = sid;
                        sendto(sock_, reinterpret_cast<const char*>(fpkt),
                               static_cast<int>(sizeof(screensh_udpfec::PacketHeader) + audioFecMaxLen_), 0,
                               reinterpret_cast<const sockaddr*>(&addr), sizeof(addr));
                    }
                }
            }
        }
    }

private:
    KeyframeHub& keyHub_;
    BweBitrateHub& bweHub_;
    std::atomic<VideoCodecType> codecType_{kVideoCodecH264};
    std::function<int()> bitrateKbpsFn_;
    const bool hasAudio_;
    const int audioBitrateBps_;
    SOCKET sock_ = INVALID_SOCKET;
    uint16_t port_ = 0;
    LPFN_WSASENDMSG pfnWSASendMsg_ = nullptr;
    std::atomic<bool> gsoUnsupported_{false};
    QwaveApi qwave_;
    std::atomic<uint32_t> rfiCount_{0};
    std::atomic<uint32_t> lastRfiFirst_{0};
    std::atomic<uint32_t> lastRfiLast_{0};
    std::atomic<bool> running_{false};
    std::thread rxThread_;
    std::thread txThread_;
    std::thread pacedTxThread_;
    std::mutex pacedTxMu_;
    std::condition_variable pacedTxCv_;
    std::multimap<int64_t, PacedFrame> pacedFrames_;
    std::atomic<int64_t> lastPacedKeyRequestMs_{0};
    HANDLE txStopEvent_ = nullptr;
    std::mutex txMu_;
    std::condition_variable txCv_;
    std::deque<VideoJob> videoQueue_;
    bool waitingForKey_ = true;
    static constexpr size_t kMaxObsCatchupFrames = 150;
    static constexpr size_t kMaxObsCatchupBytes = 8 * 1024 * 1024;
    static constexpr size_t kMaxPendingUnicastFrames = 300;
    static constexpr int64_t kObsCatchupCooldownMs = 1500;
    bool obsMode_ = false;
    bool obsGopComplete_ = false;
    uint64_t obsFrameSeq_ = 0;
    std::vector<VideoJob> obsGopCache_;
    size_t obsGopBytes_ = 0;
    std::mutex mu_;
    std::map<std::string, PeerEntry> peers_;
    std::atomic<size_t> activeCount_{0};
    uint32_t nextSessionId_ = static_cast<uint32_t>(TimeMicros() & 0x7FFFFFFFu) | 1u;
    std::atomic<int> fecPercent_{screensh_udpfec::kDefaultFecPercent};
    std::mutex diagMu_;
    std::string senderDiag_;
    static constexpr size_t kIpUdpHeaderBytes = screensh_udpfec::kIpUdpHeaderBytes;
    static constexpr int kCongestedFecPercent = 10; // One parity shard for most frames.
    std::atomic<int> congestionCapKbps_{0};
    std::atomic<double> wireRatio_{1.4};
    std::atomic<bool> externalEncoder_{false};

    std::mutex audioMu_;
    OpusEncoder* opusEnc_ = nullptr;
    std::vector<float> audioAccum_;
    size_t audioAccumOffset_ = 0;
    uint32_t audioSeq_ = 0;
    uint32_t audioFecBaseSeq_ = 0;
    std::vector<std::vector<uint8_t>> audioFecBlock_;
    size_t audioFecMaxLen_ = 0;

    std::mutex audioTargetsMu_;
    std::vector<std::pair<uint32_t, sockaddr_in>> audioTargets_;
};

} // namespace screensh_direct
