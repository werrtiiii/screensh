#pragma once
// Direct UDP + Reed-Solomon FEC receiver loop.
#include "prelude.hpp"

namespace screensh_direct {

// --- Direct UDP + Reed-Solomon FEC Receiver (Sunshine-style zero-congestion-throttle playback) ---
inline int runUdpFecReceiver(const screensh_udpfec::SdpUdpFecInfo& info,
                      OutputPipe& output,
                      bool loopback,
                      bool gpu,
                      const std::string& gpuId,
                      bool nativeWindow = false,
                      bool nativeAudio = false) {
    uint16_t rxPort = 0;
    SOCKET sock = screensh_udpfec::openUdpSocket(rxPort, loopback);
    if (sock == INVALID_SOCKET) {
        output.message(kError, "Unable to open UDP-FEC receiver socket");
        return 3;
    }

    // Build minimal valid Answer SDP with a=x-screensh-udpfec:1 and host UDP candidates
    std::vector<std::string> localIps;
    if (loopback) {
        localIps.push_back("127.0.0.1");
    } else {
        char hostName[256]{};
        if (gethostname(hostName, sizeof(hostName)) == 0) {
            addrinfo hints{};
            hints.ai_family = AF_INET;
            hints.ai_socktype = SOCK_DGRAM;
            addrinfo* res = nullptr;
            if (getaddrinfo(hostName, nullptr, &hints, &res) == 0 && res) {
                for (auto* p = res; p; p = p->ai_next) {
                    char ipStr[INET_ADDRSTRLEN]{};
                    auto* sin = reinterpret_cast<sockaddr_in*>(p->ai_addr);
                    if (inet_ntop(AF_INET, &sin->sin_addr, ipStr, sizeof(ipStr))) {
                        std::string s(ipStr);
                        if (s != "127.0.0.1" && std::find(localIps.begin(), localIps.end(), s) == localIps.end()) {
                            localIps.push_back(std::move(s));
                        }
                    }
                }
                freeaddrinfo(res);
            }
        }
        if (localIps.empty()) localIps.push_back("127.0.0.1");
    }

    std::string answer = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
    answer += "a=x-screensh-udpfec:1 " + std::to_string(info.sessionId) + " " +
        info.codecName() + " " + (info.hasAudio ? "1" : "0") + "\r\n";
    answer += "m=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\n";
    answer += std::string("a=rtpmap:96 ") + info.rtpCodecName() + "/90000\r\n";
    answer += "a=recvonly\r\n";
    for (const auto& ip : localIps) {
        answer += "a=candidate:udpfec 1 udp 2122260223 " + ip + " " + std::to_string(rxPort) + " typ host\r\n";
    }
    if (info.hasAudio) {
        answer += "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=rtpmap:111 opus/48000/2\r\na=recvonly\r\n";
    }
    output.message(kAnswer, answer);

    std::vector<sockaddr_in> remoteAddrs;
    for (const auto& [ip, port] : info.endpoints) {
        sockaddr_in a{};
        if (screensh_udpfec::makeSockAddr(ip, port, a)) remoteAddrs.push_back(a);
    }
    if (remoteAddrs.empty()) {
        closesocket(sock);
        output.message(kError, "No valid UDP-FEC sender endpoints in SDP");
        return 3;
    }

    std::mutex peerMu;
    sockaddr_in activeRemote = remoteAddrs[0];
    bool lockedRemote = false;

    auto sendRawCtrl = [&](const void* data, int size) {
        std::lock_guard lock(peerMu);
        if (lockedRemote) {
            sendto(sock, reinterpret_cast<const char*>(data), size, 0,
                   reinterpret_cast<const sockaddr*>(&activeRemote), sizeof(activeRemote));
        } else {
            for (const auto& a : remoteAddrs) {
                sendto(sock, reinterpret_cast<const char*>(data), size, 0,
                       reinterpret_cast<const sockaddr*>(&a), sizeof(a));
            }
        }
    };

    auto sendCtrl = [&](uint8_t type, uint64_t tsUs = 0,
                        const screensh_udpfec::VideoFeedback* feedback = nullptr) {
        screensh_udpfec::PacketHeader h{};
        h.magic = screensh_udpfec::kMagic;
        h.sessionId = info.sessionId;
        h.type = type;
        h.timestampUs = tsUs;
        char packet[sizeof(h) + sizeof(screensh_udpfec::VideoFeedback)];
        std::memcpy(packet, &h, sizeof(h));
        if (feedback) std::memcpy(packet + sizeof(h), feedback, sizeof(*feedback));
        const int size = sizeof(h) + (feedback ? sizeof(*feedback) : 0);
        sendRawCtrl(packet, size);
    };

    auto sendRefInvalidate = [&](uint32_t firstLostFrameId, uint32_t lastLostFrameId) {
        const auto pkt = screensh_udpfec::serializeRefInvalidate(
            info.sessionId, firstLostFrameId, lastLostFrameId, static_cast<uint64_t>(TimeMicros()));
        sendRawCtrl(pkt.data(), static_cast<int>(pkt.size()));
    };

    struct DecodeTiming { int64_t decodeStartedAt; int64_t sourceUs; };
    std::mutex decMu;
    std::map<int64_t, DecodeTiming> decodeStartMap;
    int64_t serial = 0;
    const bool isAv1 = info.isAv1;
    const bool isHevc = info.isHevc;
    std::atomic<bool> shareGpu{gpu};
    Decoder decoder(isAv1 ? AV_CODEC_ID_AV1 : isHevc ? AV_CODEC_ID_HEVC : AV_CODEC_ID_H264, gpu,
        [&](FrameHeader& header, const void* data, bool display) {
            auto it = decodeStartMap.find(header.timestamp);
            if (it != decodeStartMap.end()) {
                header.decode_us = static_cast<uint32_t>(std::max<int64_t>(0, header.decoded_at_us - it->second.decodeStartedAt));
                header.source_us = it->second.sourceUs;
                decodeStartMap.erase(it);
            }
            header.timestamp = output.epochMicros(TimeMillis());
            if (isAv1) header.flags |= 8;
            if (isHevc) header.flags |= 16;
            return !display || output.frame(header, data);
        },
        [&](const FrameHeader& header, const void* data) { return output.frame(header, data); },
        gpuId);

    NativeD3d11Presenter nativePresenter;
    bool presenterReady = false;
    uint32_t presenterWidth = 0;
    uint32_t presenterHeight = 0;
    if (nativeWindow) {
        decoder.setRawFrameCallback([&](const FrameHeader&, AVFrame* frame) {
            return presentFrameNative(nativePresenter, presenterReady, presenterWidth, presenterHeight, frame);
        });
    }

    bool software = false;
    bool decReady = decoder.open(true);
    if (!decReady) {
        software = true;
        decReady = decoder.open(false);
    }
    if (!decReady) {
        closesocket(sock);
        output.message(kError, "Failed to open FFmpeg video decoder");
        return 3;
    }

    OpusDecoder* opusDec = nullptr;
    if (info.hasAudio) {
        int err = 0;
        opusDec = opus_decoder_create(48000, 2, &err);
        if (err != OPUS_OK) opusDec = nullptr;
    }

    AVPacket* avpkt = av_packet_alloc();
    std::atomic<bool> running{true};
    std::atomic<bool> connected{false};
    std::atomic<uint64_t> videoBytes{0};
    std::atomic<uint64_t> audioPackets{0};
    std::atomic<uint64_t> audioSamples{0};
    std::atomic<int64_t> rttUs{-1};
    screensh_udpfec::VideoFrameReassembler reassembler;
    std::mutex statsMu;
    std::string senderDiag;
    double rttVarianceMs = 0.0;
    bool hasRttVar = false;

    struct UdpRelayPeer {
        uint32_t seq = 0;
        uint32_t sessionId = 0;
        SOCKET sock = INVALID_SOCKET;
        uint16_t port = 0;
        bool active = false;
        bool addrReady = false;
        sockaddr_in addr{};
        int64_t lastIdrFwdMs = 0;
        int64_t feedbackAtMs = 0;
        uint64_t feedbackTimestampUs = 0;
        screensh_udpfec::VideoFeedback feedback{};
    };
    std::mutex relayMu;
    UdpRelayPeer relayPeer;
    uint32_t nextRelaySid = static_cast<uint32_t>(TimeMicros() & 0x7FFFFFFFu) | 1u;

    auto closeRelayPeer = [&](uint32_t seq) {
        std::lock_guard lock(relayMu);
        if (seq && relayPeer.seq != seq) return;
        if (relayPeer.sock != INVALID_SOCKET) {
            closesocket(relayPeer.sock);
            relayPeer.sock = INVALID_SOCKET;
        }
        relayPeer = UdpRelayPeer{};
    };

    screensh_udpfec::AudioJitterFecQueue audioQueue;
    int lastOpusFrameSamples = static_cast<int>(screensh_udpfec::kAudioFrameSamples);
    NativeWasapiRenderer wasapiAudio;
    const bool useNativeAudio = nativeAudio && info.hasAudio && wasapiAudio.start();

    auto emitOpusDecoded = [&](const float* interleaved, int frames, uint64_t tsUs) {
        if (frames <= 0 || frames > 2880) return;
        lastOpusFrameSamples = frames;
        audioPackets.fetch_add(1, std::memory_order_relaxed);
        audioSamples.fetch_add(static_cast<uint64_t>(frames), std::memory_order_relaxed);
        if (useNativeAudio) {
            wasapiAudio.push(interleaved, frames);
            return;
        }
        float planar[2880 * 2];
        for (int ch = 0; ch < 2; ++ch) {
            for (int f = 0; f < frames; ++f) {
                planar[ch * frames + f] = std::clamp(interleaved[f * 2 + ch], -1.0f, 1.0f);
            }
        }
        FrameHeader fh{output.epochMicros(TimeMillis()), static_cast<uint32_t>(frames * 2 * sizeof(float)),
            0, static_cast<uint32_t>(frames), 2, 3, 0, 0};
        fh.source_us = static_cast<int64_t>(tsUs);
        output.frame(fh, planar);
    };

    auto emitOpusPacket = [&](const uint8_t* payload, size_t len, uint64_t tsUs) {
        if (!opusDec || !payload || len == 0) return;
        float interleaved[2880 * 2];
        const int frames = opus_decode_float(opusDec, payload, static_cast<opus_int32>(len), interleaved, 2880, 0);
        emitOpusDecoded(interleaved, frames, tsUs);
    };

    auto emitOpusPlc = [&](uint64_t tsUs) {
        if (!opusDec) return;
        float interleaved[2880 * 2];
        const int frames = opus_decode_float(opusDec, nullptr, 0, interleaved, lastOpusFrameSamples, 0);
        emitOpusDecoded(interleaved, frames, tsUs);
    };

    struct QueuedVideoFrame {
        screensh_udpfec::VideoFrameReassembler::CompletedFrame frame;
        int64_t enqueuedAtUs = 0;
    };
    std::mutex videoQueueMu;
    std::condition_variable videoQueueCv;
    std::vector<QueuedVideoFrame> videoQueue;
    std::atomic<uint64_t> videoQueueDelayUsSum{0};
    std::atomic<uint64_t> videoQueueDelayCount{0};
    std::atomic<bool> videoWaitingForKey{true};

    std::thread videoDecodeThread([&] {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        int64_t lastDecIdrMs = 0;
        int hwConsecutiveErrors = 0;
        int64_t hwFallbackAtMs = 0;
        while (running) {
            QueuedVideoFrame qframe;
            {
                std::unique_lock lock(videoQueueMu);
                videoQueueCv.wait_for(lock, std::chrono::milliseconds(20), [&] {
                    return !running || !videoQueue.empty();
                });
                if (!running) break;
                if (videoQueue.empty()) continue;
                qframe = std::move(videoQueue.front());
                videoQueue.erase(videoQueue.begin());
            }
            const int64_t qDelayUs = std::max<int64_t>(0, TimeMicros() - qframe.enqueuedAtUs);
            videoQueueDelayUsSum.fetch_add(static_cast<uint64_t>(qDelayUs), std::memory_order_relaxed);
            videoQueueDelayCount.fetch_add(1, std::memory_order_relaxed);
            screensh_udpfec::VideoFrameReassembler::CompletedFrame frame = std::move(qframe.frame);
            if (frame.data.empty()) continue;
            if (videoWaitingForKey.load(std::memory_order_acquire) && !frame.isKey) {
                const int64_t nowMs = TimeMillis();
                if (nowMs - lastDecIdrMs >= 250) {
                    lastDecIdrMs = nowMs;
                    sendCtrl(screensh_udpfec::kPktIdrReq, 0);
                }
                continue;
            }
            videoWaitingForKey.store(false, std::memory_order_release);
            std::lock_guard dlock(decMu);
            if (software && hwFallbackAtMs > 0 && frame.isKey && TimeMillis() - hwFallbackAtMs >= 30000) {
                if (decoder.open(true)) {
                    software = false;
                    hwFallbackAtMs = 0;
                    hwConsecutiveErrors = 0;
                } else {
                    hwFallbackAtMs = TimeMillis();
                }
            }
            if (av_new_packet(avpkt, static_cast<int>(frame.data.size())) == 0) {
                std::memcpy(avpkt->data, frame.data.data(), frame.data.size());
                avpkt->pts = avpkt->dts = ++serial;
                decodeStartMap[serial] = DecodeTiming{frameEpochMicros(), static_cast<int64_t>(frame.timestampUs)};
                while (decodeStartMap.size() > 16) decodeStartMap.erase(decodeStartMap.begin());
                const bool ok = decoder.decode(avpkt, 0);
                av_packet_unref(avpkt);
                if (ok) {
                    hwConsecutiveErrors = 0;
                } else {
                    if (!software) {
                        ++hwConsecutiveErrors;
                        if (hwConsecutiveErrors >= 6) {
                            software = true;
                            decoder.open(false);
                            hwFallbackAtMs = TimeMillis();
                        } else if (hwConsecutiveErrors == 3) {
                            if (!decoder.open(true)) decoder.reset();
                        } else {
                            decoder.reset();
                        }
                    } else {
                        decoder.reset();
                    }
                    decodeStartMap.clear();
                    videoWaitingForKey.store(true, std::memory_order_release);
                    if (!nativeWindow) output.frame({}, nullptr);
                    sendCtrl(screensh_udpfec::kPktIdrReq, 0);
                }
            }
        }
        nativePresenter.close();
    });

    std::thread rxThread([&] {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        uint8_t buf[2048];
        int64_t lastPingMs = 0;
        int64_t lastFeedbackMs = 0;
        screensh_udpfec::VideoFrameReassembler::Stats previousFeedback{};
        int64_t lastHelloMs = 0;
        int64_t lastIdrMs = 0;
        int64_t lastRfiMs = 0;
        int64_t lastRxMs = TimeMillis();
        bool reportedDisconnect = false;
        uint32_t lastCompletedFrameId = 0;
        bool hasCompletedFrameId = false;
        uint32_t maxSeenFrameId = 0;
        bool hasSeenFrameId = false;

        auto emitRecoveryRequests = [&](int64_t nowMs, uint32_t firstLost, uint32_t lastLost) {
            if (static_cast<int32_t>(lastLost - firstLost) < 0) lastLost = firstLost;
            if (nowMs - lastRfiMs >= 50) {
                lastRfiMs = nowMs;
                sendRefInvalidate(firstLost, lastLost);
            }
            if (nowMs - lastIdrMs >= 90) {
                lastIdrMs = nowMs;
                sendCtrl(screensh_udpfec::kPktIdrReq, 0);
            }
        };

        sendCtrl(screensh_udpfec::kPktHello, static_cast<uint64_t>(TimeMicros()));
        sendCtrl(screensh_udpfec::kPktIdrReq, 0);

        uint64_t probeId = 0;
        int64_t probeFirstUs = 0;
        uint16_t nextProbeShard = 0;
        while (running) {
            const int64_t nowMs = TimeMillis();
            if (!connected.load(std::memory_order_relaxed) && nowMs - lastHelloMs >= 100) {
                lastHelloMs = nowMs;
                sendCtrl(screensh_udpfec::kPktHello, static_cast<uint64_t>(TimeMicros()));
            }
            if (nowMs - lastPingMs >= 250) {
                lastPingMs = nowMs;
                sendCtrl(screensh_udpfec::kPktPing, static_cast<uint64_t>(TimeMicros()));
            }
            if (connected.load(std::memory_order_relaxed) && nowMs - lastFeedbackMs >= 200) {
                lastFeedbackMs = nowMs;
                screensh_udpfec::VideoFeedback feedback{};
                bool expired = false;
                {
                    std::lock_guard lock(statsMu);
                    expired = reassembler.expire(nowMs);
                    const auto& stats = reassembler.stats();
                    feedback = stats.feedbackSince(previousFeedback, rttUs.load(std::memory_order_relaxed));
                    previousFeedback = stats;
                }
                if (expired) {
                    videoWaitingForKey.store(true, std::memory_order_release);
                    const uint32_t firstLost = hasCompletedFrameId
                        ? (lastCompletedFrameId + 1)
                        : (hasSeenFrameId ? maxSeenFrameId : 0);
                    const uint32_t lastLost = hasSeenFrameId ? maxSeenFrameId : firstLost;
                    emitRecoveryRequests(nowMs, firstLost, lastLost);
                }
                {
                    std::lock_guard lock(relayMu);
                    if (relayPeer.active && relayPeer.feedbackAtMs &&
                        nowMs - relayPeer.feedbackAtMs < 1000) {
                        const auto& downstream = relayPeer.feedback;
                        feedback.lossPermille = std::max(feedback.lossPermille, downstream.lossPermille);
                        feedback.framesDropped = std::max(feedback.framesDropped, downstream.framesDropped);
                        feedback.framesRecovered = std::max(feedback.framesRecovered, downstream.framesRecovered);
                        feedback.jitterMs = std::max(feedback.jitterMs, downstream.jitterMs);
                        feedback.congested |= downstream.congested;
                        feedback.hasSamples |= downstream.hasSamples;
                        if (downstream.rttMs != 0xffff) {
                            feedback.rttMs = feedback.rttMs == 0xffff ? downstream.rttMs :
                                static_cast<uint16_t>(std::min(65534, feedback.rttMs + downstream.rttMs));
                        }
                    }
                }
                if (feedback.hasSamples || feedback.framesDropped) {
                    sendCtrl(screensh_udpfec::kPktFeedback, static_cast<uint64_t>(TimeMicros()), &feedback);
                }
            }
            if (connected.load(std::memory_order_relaxed) && !reportedDisconnect && nowMs - lastRxMs > 6000) {
                reportedDisconnect = true;
                output.message(kConnectionState, "disconnected");
            }

            SOCKET rSock = INVALID_SOCKET;
            uint32_t rSid = 0;
            {
                std::lock_guard lock(relayMu);
                rSock = relayPeer.sock;
                rSid = relayPeer.sessionId;
            }

            fd_set rfds;
            FD_ZERO(&rfds);
            FD_SET(sock, &rfds);
            if (rSock != INVALID_SOCKET) FD_SET(rSock, &rfds);
            timeval tv{0, 5000};
            if (select(0, &rfds, nullptr, nullptr, &tv) <= 0) {
                audioQueue.drainWithTimestamp(TimeMillis(), emitOpusPacket, emitOpusPlc);
                continue;
            }

            if (rSock != INVALID_SOCKET && FD_ISSET(rSock, &rfds)) {
                for (int batch = 0; running && batch < 256; ++batch) {
                    sockaddr_in rFrom{};
                    int rFromLen = sizeof(rFrom);
                    const int rn = recvfrom(rSock, reinterpret_cast<char*>(buf), sizeof(buf), 0,
                                            reinterpret_cast<sockaddr*>(&rFrom), &rFromLen);
                    if (rn < static_cast<int>(sizeof(screensh_udpfec::PacketHeader))) break;
                    screensh_udpfec::PacketHeader rhdr{};
                    std::memcpy(&rhdr, buf, sizeof(rhdr));
                    if (rhdr.magic != screensh_udpfec::kMagic || rhdr.sessionId != rSid) continue;
                    if (rhdr.type == screensh_udpfec::kPktFeedback) {
                        bool urgentRelayFb = false;
                        screensh_udpfec::VideoFeedback urgentFb{};
                        const int64_t tMs = TimeMillis();
                        {
                            std::lock_guard lock(relayMu);
                            if (relayPeer.sock == rSock && relayPeer.active && relayPeer.addrReady &&
                                relayPeer.addr.sin_addr.s_addr == rFrom.sin_addr.s_addr &&
                                relayPeer.addr.sin_port == rFrom.sin_port &&
                                rhdr.timestampUs > relayPeer.feedbackTimestampUs &&
                                rn == static_cast<int>(sizeof(rhdr) + sizeof(screensh_udpfec::VideoFeedback))) {
                                screensh_udpfec::VideoFeedback feedback{};
                                std::memcpy(&feedback, buf + sizeof(rhdr), sizeof(feedback));
                                if (feedback.lossPermille <= 1000) {
                                    relayPeer.feedback = feedback;
                                    relayPeer.feedbackTimestampUs = rhdr.timestampUs;
                                    relayPeer.feedbackAtMs = tMs;
                                    if ((feedback.lossPermille >= 3 || feedback.framesDropped > 0) &&
                                        tMs - lastFeedbackMs >= 80) {
                                        lastFeedbackMs = tMs;
                                        urgentFb = feedback;
                                        urgentRelayFb = true;
                                    }
                                }
                            }
                        }
                        if (urgentRelayFb && connected.load(std::memory_order_relaxed)) {
                            sendCtrl(screensh_udpfec::kPktFeedback, static_cast<uint64_t>(TimeMicros()), &urgentFb);
                        }
                        continue;
                    }
                    {
                        std::lock_guard lock(relayMu);
                        if (relayPeer.sock == rSock) {
                            relayPeer.addr = rFrom;
                            relayPeer.addrReady = true;
                        }
                    }
                    if (rhdr.type == screensh_udpfec::kPktHello) {
                        screensh_udpfec::PacketHeader reply{};
                        reply.magic = screensh_udpfec::kMagic;
                        reply.sessionId = rSid;
                        reply.type = screensh_udpfec::kPktHello;
                        reply.timestampUs = static_cast<uint64_t>(TimeMicros());
                        sendto(rSock, reinterpret_cast<const char*>(&reply), sizeof(reply), 0,
                               reinterpret_cast<const sockaddr*>(&rFrom), sizeof(rFrom));
                    } else if (rhdr.type == screensh_udpfec::kPktPing) {
                        std::string diagCopy;
                        {
                            std::lock_guard slock(statsMu);
                            diagCopy = senderDiag;
                        }
                        std::vector<uint8_t> pongPkt(sizeof(screensh_udpfec::PacketHeader) + diagCopy.size());
                        screensh_udpfec::PacketHeader pong{};
                        pong.magic = screensh_udpfec::kMagic;
                        pong.sessionId = rSid;
                        pong.type = screensh_udpfec::kPktPong;
                        pong.frameSize = static_cast<uint32_t>(diagCopy.size());
                        pong.timestampUs = rhdr.timestampUs;
                        std::memcpy(pongPkt.data(), &pong, sizeof(pong));
                        if (!diagCopy.empty()) {
                            std::memcpy(pongPkt.data() + sizeof(pong), diagCopy.data(), diagCopy.size());
                        }
                        sendto(rSock, reinterpret_cast<const char*>(pongPkt.data()), static_cast<int>(pongPkt.size()), 0,
                               reinterpret_cast<const sockaddr*>(&rFrom), sizeof(rFrom));
                    } else if (rhdr.type == screensh_udpfec::kPktIdrReq) {
                        bool fwd = false;
                        const int64_t tMs = TimeMillis();
                        {
                            std::lock_guard lock(relayMu);
                            if (relayPeer.sock == rSock && tMs - relayPeer.lastIdrFwdMs >= 90) {
                                relayPeer.lastIdrFwdMs = tMs;
                                fwd = true;
                            }
                        }
                        if (fwd) sendCtrl(screensh_udpfec::kPktIdrReq, 0);
                    }
                }
            }

            if (!FD_ISSET(sock, &rfds)) {
                audioQueue.drainWithTimestamp(TimeMillis(), emitOpusPacket, emitOpusPlc);
                continue;
            }

            for (int batch = 0; running && batch < 256; ++batch) {
                sockaddr_in from{};
                int fromLen = sizeof(from);
                const int n = recvfrom(sock, reinterpret_cast<char*>(buf), sizeof(buf), 0,
                                       reinterpret_cast<sockaddr*>(&from), &fromLen);
                if (n < static_cast<int>(sizeof(screensh_udpfec::PacketHeader))) break;
                screensh_udpfec::PacketHeader hdr{};
                std::memcpy(&hdr, buf, sizeof(hdr));
                if (hdr.magic != screensh_udpfec::kMagic || hdr.sessionId != info.sessionId) continue;

                lastRxMs = TimeMillis();
                if (!lockedRemote) {
                    std::lock_guard lock(peerMu);
                    activeRemote = from;
                    lockedRemote = true;
                }
                if (!connected.exchange(true, std::memory_order_acq_rel) || reportedDisconnect) {
                    reportedDisconnect = false;
                    output.message(kConnectionState, "connected");
                }

                const uint8_t* payload = buf + sizeof(screensh_udpfec::PacketHeader);
                const size_t payloadLen = static_cast<size_t>(n) - sizeof(screensh_udpfec::PacketHeader);

                if (hdr.type == screensh_udpfec::kPktVideoShard ||
                    hdr.type == screensh_udpfec::kPktAudioData ||
                    hdr.type == screensh_udpfec::kPktAudioFec) {
                    SOCKET fwdSock = INVALID_SOCKET;
                    uint32_t fwdSid = 0;
                    sockaddr_in fwdAddr{};
                    {
                        std::lock_guard lock(relayMu);
                        if (relayPeer.active && relayPeer.addrReady && relayPeer.sock != INVALID_SOCKET) {
                            fwdSock = relayPeer.sock;
                            fwdSid = relayPeer.sessionId;
                            fwdAddr = relayPeer.addr;
                        }
                    }
                    if (fwdSock != INVALID_SOCKET) {
                        std::memcpy(buf + offsetof(screensh_udpfec::PacketHeader, sessionId), &fwdSid, sizeof(fwdSid));
                        sendto(fwdSock, reinterpret_cast<const char*>(buf), n, 0,
                               reinterpret_cast<const sockaddr*>(&fwdAddr), sizeof(fwdAddr));
                    }
                }

                if (hdr.type == screensh_udpfec::kPktBandwidthProbe && n == screensh_udpfec::kBandwidthProbePacketBytes) {
                    const int64_t nowUs = TimeMicros();
                    if (hdr.shardIdx == 0) {
                        probeId = hdr.timestampUs;
                        probeFirstUs = nowUs;
                        nextProbeShard = 1;
                    } else if (hdr.timestampUs == probeId && hdr.shardIdx == nextProbeShard &&
                               ++nextProbeShard == screensh_udpfec::kBandwidthProbePackets) {
                        const int64_t spanUs = nowUs - probeFirstUs;
                        if (spanUs <= 200000) {
                            hdr.type = screensh_udpfec::kPktBandwidthProbeAck;
                            hdr.frameSize = static_cast<uint32_t>(std::max<int64_t>(spanUs, 1));
                            sendto(sock, reinterpret_cast<const char*>(&hdr), sizeof(hdr), 0,
                                   reinterpret_cast<const sockaddr*>(&from), sizeof(from));
                        }
                    }
                } else if (hdr.type == screensh_udpfec::kPktPong) {
                    const int64_t nowUs = TimeMicros();
                    const int64_t sample = nowUs - static_cast<int64_t>(hdr.timestampUs);
                    if (sample >= 0 && sample < 5000000) {
                        const int64_t prev = rttUs.load(std::memory_order_relaxed);
                        const double sampleRttMs = sample / 1000.0;
                        if (prev >= 0) {
                            const double prevRttMs = prev / 1000.0;
                            std::lock_guard slock(statsMu);
                            rttVarianceMs = hasRttVar
                                ? (0.875 * rttVarianceMs + 0.125 * std::abs(sampleRttMs - prevRttMs))
                                : 0.0;
                            hasRttVar = true;
                        }
                        rttUs.store(prev < 0 ? sample : (prev * 3 + sample) / 4, std::memory_order_relaxed);
                    }
                    if (payloadLen > 0 && payloadLen < 256) {
                        std::lock_guard slock(statsMu);
                        senderDiag.assign(reinterpret_cast<const char*>(payload), payloadLen);
                    }
                } else if (hdr.type == screensh_udpfec::kPktVideoShard) {
                    videoBytes.fetch_add(static_cast<uint64_t>(n), std::memory_order_relaxed);
                    if (!hasSeenFrameId || static_cast<int32_t>(hdr.frameId - maxSeenFrameId) > 0) {
                        maxSeenFrameId = hdr.frameId;
                        hasSeenFrameId = true;
                    }
                    screensh_udpfec::VideoFrameReassembler::CompletedFrame frame;
                    bool needIdr = false;
                    bool ready = false;
                    {
                        std::lock_guard slock(statsMu);
                        ready = reassembler.pushShard(hdr, payload, payloadLen, lastRxMs, frame, needIdr, TimeMicros());
                    }
                    if (needIdr) {
                        videoWaitingForKey.store(true, std::memory_order_release);
                        uint32_t firstLost = hasCompletedFrameId ? (lastCompletedFrameId + 1) : hdr.frameId;
                        uint32_t lastLost = maxSeenFrameId;
                        if (ready && !frame.data.empty() && hasCompletedFrameId &&
                            static_cast<int32_t>(frame.frameId - lastCompletedFrameId) > 1) {
                            firstLost = lastCompletedFrameId + 1;
                            lastLost = frame.frameId - 1;
                        }
                        emitRecoveryRequests(lastRxMs, firstLost, lastLost);
                        if (connected.load(std::memory_order_relaxed) && lastRxMs - lastFeedbackMs >= 80) {
                            lastFeedbackMs = lastRxMs;
                            screensh_udpfec::VideoFeedback urgentFb{};
                            {
                                std::lock_guard slock(statsMu);
                                const auto& st = reassembler.stats();
                                urgentFb = st.feedbackSince(previousFeedback, rttUs.load(std::memory_order_relaxed));
                                previousFeedback = st;
                            }
                            if (urgentFb.hasSamples || urgentFb.framesDropped) {
                                sendCtrl(screensh_udpfec::kPktFeedback, static_cast<uint64_t>(TimeMicros()), &urgentFb);
                            }
                        }
                    }
                    if (ready && !frame.data.empty()) {
                        lastCompletedFrameId = frame.frameId;
                        hasCompletedFrameId = true;
                        bool queuedFrame = false;
                        {
                            std::lock_guard qlock(videoQueueMu);
                            if (videoQueue.size() >= 32) {
                                // Drop oldest non-keyframe only if decoder is severely backed up
                                if (!frame.isKey) {
                                    videoWaitingForKey.store(true, std::memory_order_release);
                                    videoQueue.clear();
                                } else {
                                    videoQueue.clear();
                                    videoQueue.push_back(QueuedVideoFrame{std::move(frame), TimeMicros()});
                                    queuedFrame = true;
                                }
                            } else {
                                videoQueue.push_back(QueuedVideoFrame{std::move(frame), TimeMicros()});
                                queuedFrame = true;
                            }
                        }
                        if (queuedFrame) {
                            videoQueueCv.notify_one();
                        } else if (lastRxMs - lastIdrMs >= 90) {
                            lastIdrMs = lastRxMs;
                            sendCtrl(screensh_udpfec::kPktIdrReq, 0);
                        }
                    }
                } else if (hdr.type == screensh_udpfec::kPktAudioData && payloadLen > 0) {
                    audioQueue.pushData(hdr.frameId, payload, payloadLen, lastRxMs, hdr.timestampUs);
                    audioQueue.drainWithTimestamp(lastRxMs, emitOpusPacket, emitOpusPlc);
                } else if (hdr.type == screensh_udpfec::kPktAudioFec && payloadLen > 2) {
                    audioQueue.pushFec(hdr.frameId, hdr.shardIdx, payload, payloadLen, lastRxMs);
                    audioQueue.drainWithTimestamp(lastRxMs, emitOpusPacket, emitOpusPlc);
                }
            }
        }
    });

    PacketHeader command{};
    while (std::fread(&command, sizeof(command), 1, stdin) == 1) {
        if (command.size == 1) {
            sendCtrl(screensh_udpfec::kPktIdrReq, 0);
        } else if (command.size == 2) {
            screensh_udpfec::VideoFrameReassembler::Stats rs{};
            std::string diagCopy;
            double rttVarCopy = 0.0;
            bool hasRttVarCopy = false;
            {
                std::lock_guard slock(statsMu);
                rs = reassembler.stats();
                diagCopy = senderDiag;
                rttVarCopy = rttVarianceMs;
                hasRttVarCopy = hasRttVar;
            }
            uint64_t ffFrames = 0, texDrops = 0, ffDecUs = 0;
            {
                std::lock_guard dlock(decMu);
                ffFrames = decoder.decodedFrames();
                texDrops = decoder.textureDrops();
                ffDecUs = decoder.decodeTimeUs();
            }
            const int64_t curRttUs = rttUs.load(std::memory_order_relaxed);
            const uint64_t vqDelayUs = videoQueueDelayUsSum.load(std::memory_order_relaxed);
            const uint64_t vqDelayCnt = videoQueueDelayCount.load(std::memory_order_relaxed);
            std::string msg = "{";
            msg += "\"received\":" + std::to_string(rs.framesCompleted) + ",";
            msg += "\"webrtcFramesReceived\":" + std::to_string(rs.framesCompleted) + ",";
            msg += "\"webrtcFramesDecoded\":" + std::to_string(ffFrames) + ",";
            msg += "\"webrtcFramesDropped\":" + std::to_string(rs.framesDropped) + ",";
            msg += "\"packetsReceived\":" + std::to_string(rs.packetsReceived) + ",";
            msg += "\"packetsLost\":" + std::to_string(rs.packetsLost) + ",";
            msg += "\"nackCount\":" + std::to_string(rs.framesRecoveredByFec) + ",";
            msg += "\"jitterMs\":" + std::to_string(rs.jitterMs) + ",";
            msg += "\"rawPacketsLost\":" + std::to_string(rs.rawPacketsLost) + ",";
            msg += "\"rawPacketsExpected\":" + std::to_string(rs.rawPacketsExpected) + ",";
            msg += "\"framesRecoveredByFec\":" + std::to_string(rs.framesRecoveredByFec) + ",";
            msg += "\"videoBytesReceived\":" + std::to_string(videoBytes.load(std::memory_order_relaxed)) + ",";
            msg += "\"audioPacketsReceived\":" + std::to_string(audioPackets.load(std::memory_order_relaxed)) + ",";
            msg += "\"audioSamplesReceived\":" + std::to_string(audioSamples.load(std::memory_order_relaxed)) + ",";
            if (useNativeAudio) {
                msg += "\"nativeAudioFramesPlayed\":" + std::to_string(wasapiAudio.renderedFrames()) + ",";
                msg += "\"nativeAudioPeak\":" + std::to_string(wasapiAudio.takePeak()) + ",";
                msg += "\"nativeAudioUnderruns\":" + std::to_string(wasapiAudio.underruns()) + ",";
                msg += "\"nativeAudioDiscardedFrames\":" + std::to_string(wasapiAudio.discardedFrames()) + ",";
                msg += "\"nativeAudioQueuedMs\":" + std::to_string(wasapiAudio.queuedFrames() / 48) + ",";
                msg += "\"nativeAudioTargetMs\":" + std::to_string(wasapiAudio.targetFrames() / 48) + ",";
            }
            if (curRttUs >= 0) {
                msg += "\"rttMs\":" + std::to_string(curRttUs / 1000.0) + ",";
                if (hasRttVarCopy) msg += "\"rttVarianceMs\":" + std::to_string(rttVarCopy) + ",";
            }
            msg += "\"videoQueueDelaySeconds\":" + std::to_string(vqDelayUs / 1000000.0) + ",";
            msg += "\"videoQueueDelayCount\":" + std::to_string(vqDelayCnt) + ",";
            msg += "\"ffmpegFramesDecoded\":" + std::to_string(ffFrames) + ",";
            msg += "\"texturePoolDrops\":" + std::to_string(texDrops) + ",";
            msg += "\"ffmpegDecodeSeconds\":" + std::to_string(ffDecUs / 1000000.0) + ",";
            msg += "\"transport\":\"udp-fec\",";
            if (!diagCopy.empty()) msg += "\"senderDiag\":\"" + diagCopy + "\",";
            msg += "\"senderClock\":true}";
            output.message(kStats, msg);
        } else if (command.size == 3) {
            closeRelayPeer(0);
            uint16_t rPort = 0;
            SOCKET rSock = screensh_udpfec::openUdpSocket(rPort, loopback);
            if (rSock == INVALID_SOCKET) {
                output.message(kRelayError, "无法打开 UDP-FEC 分流套接字", command.generation);
                continue;
            }
            const uint32_t rSid = (++nextRelaySid) ? nextRelaySid : ++nextRelaySid;
            {
                std::lock_guard lock(relayMu);
                relayPeer = UdpRelayPeer{command.generation, rSid, rSock, rPort, false, false, {}, 0};
            }
            std::string offer = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
            offer += "a=x-screensh-udpfec:1 " + std::to_string(rSid) + " " +
                info.codecName() + " " + (info.hasAudio ? "1" : "0") + "\r\n";
            offer += "m=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\n";
            offer += std::string("a=rtpmap:96 ") + info.rtpCodecName() + "/90000\r\n";
            offer += "a=sendonly\r\n";
            for (const auto& ip : localIps) {
                offer += "a=candidate:udpfec 1 udp 2122260223 " + ip + " " + std::to_string(rPort) + " typ host\r\n";
            }
            if (info.hasAudio) {
                offer += "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=rtpmap:111 opus/48000/2\r\na=sendonly\r\n";
            }
            output.message(kRelayOffer, offer, command.generation);
        } else if (command.size == 4) {
            const int64_t len = command.timestamp;
            if (len > 0 && len <= static_cast<int64_t>(kMaxSdp)) {
                std::string ansSdp(static_cast<size_t>(len), '\0');
                if (std::fread(ansSdp.data(), ansSdp.size(), 1, stdin) != 1) break;
                const auto rInfo = screensh_udpfec::parseSdpUdpFec(ansSdp);
                SOCKET rSock = INVALID_SOCKET;
                uint32_t rSid = 0;
                std::vector<sockaddr_in> rAddrs;
                for (const auto& [ip, port] : rInfo.endpoints) {
                    sockaddr_in a{};
                    if (screensh_udpfec::makeSockAddr(ip, port, a)) rAddrs.push_back(a);
                }
                {
                    std::lock_guard lock(relayMu);
                    if (relayPeer.seq == command.generation && relayPeer.sock != INVALID_SOCKET && !rAddrs.empty()) {
                        relayPeer.addr = rAddrs[0];
                        relayPeer.addrReady = true;
                        relayPeer.active = true;
                        rSock = relayPeer.sock;
                        rSid = relayPeer.sessionId;
                    }
                }
                if (rSock != INVALID_SOCKET) {
                    screensh_udpfec::PacketHeader hello{};
                    hello.magic = screensh_udpfec::kMagic;
                    hello.sessionId = rSid;
                    hello.type = screensh_udpfec::kPktHello;
                    hello.timestampUs = static_cast<uint64_t>(TimeMicros());
                    for (const auto& a : rAddrs) {
                        sendto(rSock, reinterpret_cast<const char*>(&hello), sizeof(hello), 0,
                               reinterpret_cast<const sockaddr*>(&a), sizeof(a));
                    }
                    sendCtrl(screensh_udpfec::kPktIdrReq, 0);
                }
            }
        } else if (command.size == 5) {
            closeRelayPeer(command.generation);
        } else if (command.size == 6) {
            if (useNativeAudio) {
                wasapiAudio.setGain(std::clamp(static_cast<float>(command.generation) / 1000.0f, 0.0f, 1.0f));
            }
        } else if (command.size == 0) {
            std::lock_guard dlock(decMu);
            const auto handle = static_cast<uint64_t>(command.timestamp);
            if (!handle) shareGpu = false;
            decoder.releaseTexture(handle);
        }
    }

    running = false;
    wasapiAudio.stop();
    videoQueueCv.notify_all();
    if (rxThread.joinable()) rxThread.join();
    closeRelayPeer(0);
    closesocket(sock);
    if (videoDecodeThread.joinable()) videoDecodeThread.join();
    if (opusDec) opus_decoder_destroy(opusDec);
    av_packet_free(&avpkt);
    return 0;
}

} // namespace screensh_direct
