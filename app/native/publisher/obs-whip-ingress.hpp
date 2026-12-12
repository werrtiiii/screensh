#pragma once
// OBS WHIP zero-transcode ingress.
#include "prelude.hpp"
#include "peer-observers.hpp"
#include "passthrough-video.hpp"
#include "hdr-info.hpp"

namespace screensh_direct {

// --- External OBS WHIP Zero-Transcode Ingress ---
inline bool detectBitstreamKeyframe(VideoCodecType codec, const uint8_t* data, size_t size) {
    if (!data || size == 0) return false;
    if (codec == kVideoCodecAV1) {
        size_t pos = 0;
        while (pos < size) {
            const uint8_t hdr = data[pos++];
            const uint8_t obuType = (hdr >> 3) & 0x0F;
            const bool hasExt = (hdr & 0x04) != 0;
            const bool hasSize = (hdr & 0x02) != 0;
            if (obuType == 1) return true; // OBU_SEQUENCE_HEADER
            if (hasExt) {
                if (pos >= size) break;
                pos++;
            }
            if (!hasSize) break;
            uint64_t obuSize = 0;
            int shift = 0;
            bool ok = false;
            while (pos < size && shift <= 56) {
                const uint8_t b = data[pos++];
                obuSize |= static_cast<uint64_t>(b & 0x7F) << shift;
                if ((b & 0x80) == 0) { ok = true; break; }
                shift += 7;
            }
            if (!ok || obuSize > size - pos) break;
            pos += static_cast<size_t>(obuSize);
        }
        return false;
    }
    if (codec == kVideoCodecH264 || codec == kVideoCodecH265) {
        for (size_t i = 0; i + 3 < size; ++i) {
            size_t scLen = 0;
            if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) scLen = 3;
            else if (i + 4 < size && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) scLen = 4;
            if (!scLen) continue;
            const size_t nalPos = i + scLen;
            if (nalPos >= size) break;
            if (codec == kVideoCodecH264) {
                const uint8_t nalType = data[nalPos] & 0x1F;
                if (nalType == 5 || nalType == 7) return true; // IDR or SPS
            } else {
                const uint8_t nalType = (data[nalPos] >> 1) & 0x3F;
                if ((nalType >= 16 && nalType <= 21) || nalType == 32) return true; // BLA/IDR/CRA or VPS
            }
            i = nalPos;
        }
    }
    return false;
}

class PassthroughVideoDecoder : public VideoDecoder {
public:
    PassthroughVideoDecoder(KeyframeHub& keyHub, UdpFecServer& udpServer,
                            std::atomic<uint64_t>& encodedFrames,
                            std::atomic<uint32_t>& obsWidth, std::atomic<uint32_t>& obsHeight,
                            std::string codecLabel,
                            scoped_refptr<PublisherVideoTrackSource> videoSource,
                            const std::atomic<int>& activeWebrtcPeers,
                            const std::atomic<uint64_t>& webrtcInitEpoch,
                            ObsReferenceWhite& referenceWhite)
        : keyHub_(keyHub), udpServer_(udpServer), encodedFrames_(encodedFrames),
          obsWidth_(obsWidth), obsHeight_(obsHeight), codecLabel_(std::move(codecLabel)),
          videoSource_(std::move(videoSource)), activeWebrtcPeers_(activeWebrtcPeers),
          webrtcInitEpoch_(webrtcInitEpoch), referenceWhite_(referenceWhite) {}

    bool Configure(const Settings& settings) override {
        const auto res = settings.max_render_resolution();
        if (res.Valid()) {
            obsWidth_.store(static_cast<uint32_t>(res.Width()), std::memory_order_relaxed);
            obsHeight_.store(static_cast<uint32_t>(res.Height()), std::memory_order_relaxed);
        }
        return true;
    }

    int32_t Decode(const EncodedImage& input_image, int64_t /*render_time_ms*/) override {
        if (!input_image.data() || input_image.size() == 0) return WEBRTC_VIDEO_CODEC_OK;
        const bool isKey = (input_image._frameType == VideoFrameType::kVideoFrameKey) ||
            detectBitstreamKeyframe(udpServer_.codecType(), input_image.data(), input_image.size());
        if (input_image._encodedWidth > 0 && input_image._encodedHeight > 0) {
            obsWidth_.store(input_image._encodedWidth, std::memory_order_relaxed);
            obsHeight_.store(input_image._encodedHeight, std::memory_order_relaxed);
        }

        const int64_t nowUs = TimeMicros();
        const int64_t nowMs = nowUs / 1000;
        const uint32_t rtpTs = input_image.RtpTimestamp();
        int64_t tsUs = nowUs;
        if (!hasRtpAnchor_) {
            hasRtpAnchor_ = true;
            lastRtpTs_ = rtpTs;
            anchorWallUs_ = nowUs;
            accumulatedRtp90k_ = 0;
        } else {
            const int32_t delta90k = static_cast<int32_t>(rtpTs - lastRtpTs_);
            lastRtpTs_ = rtpTs;
            if (delta90k <= 0 || delta90k > 90000 * 5) {
                anchorWallUs_ = nowUs;
                accumulatedRtp90k_ = 0;
            } else {
                accumulatedRtp90k_ += delta90k;
                tsUs = anchorWallUs_ + (accumulatedRtp90k_ * 1000) / 90;
                if (std::abs(tsUs - nowUs) > 500000) {
                    anchorWallUs_ = nowUs;
                    accumulatedRtp90k_ = 0;
                    tsUs = nowUs;
                }
            }
        }
        if (tsUs <= lastOutTsUs_) tsUs = lastOutTsUs_ + 1;
        lastOutTsUs_ = tsUs;

        const bool hasWebrtcPeers = activeWebrtcPeers_.load(std::memory_order_relaxed) > 0 && videoSource_;
        if (hasWebrtcPeers) {
            const uint64_t curEpoch = webrtcInitEpoch_.load(std::memory_order_acquire);
            if (curEpoch != lastWebrtcInitEpoch_) {
                lastWebrtcInitEpoch_ = curEpoch;
                webrtcPrimed_ = false;
                webrtcWaitStartMs_ = nowMs;
                keyHub_.requestImmediate();
            }
            if (!webrtcPrimed_) {
                if (isKey) {
                    webrtcPrimed_ = true;
                } else if (webrtcWaitStartMs_ > 0 && nowMs - webrtcWaitStartMs_ >= 250) {
                    std::vector<UdpFecServer::ObsCachedFrame> replayGop;
                    if (udpServer_.snapshotObsGopCache(replayGop) && !replayGop.empty()) {
                        for (const auto& cached : replayGop) {
                            pushFrameToWebrtc(cached.bytes.data(), cached.bytes.size(),
                                              static_cast<int64_t>(cached.tsUs), cached.key);
                        }
                        webrtcPrimed_ = true;
                    }
                }
            }
        } else {
            webrtcPrimed_ = false;
            webrtcWaitStartMs_ = 0;
        }

        const auto [data, size] = referenceWhite_.stamp(
            udpServer_.codecType(), input_image.data(), input_image.size(), isKey, nowMs);
        udpServer_.sendVideoFrame(data, size, static_cast<uint64_t>(tsUs), isKey);
        if (hasWebrtcPeers) {
            pushFrameToWebrtc(data, size, tsUs, isKey);
        }
        encodedFrames_.fetch_add(1, std::memory_order_relaxed);

        statFrames_++;
        statBytes_ += input_image.size();
        if (!statWindowStartMs_) statWindowStartMs_ = nowMs;
        const int64_t elapsed = nowMs - statWindowStartMs_;
        if (elapsed >= 1000) {
            const double sec = static_cast<double>(elapsed) / 1000.0;
            const double fps = static_cast<double>(statFrames_) / sec;
            const double kbps = static_cast<double>(statBytes_) * 8.0 / 1000.0 / sec;
            char diag[160];
            std::snprintf(diag, sizeof(diag), "obs-whip %ux%u %.1ffps %.0fkbps %s",
                          obsWidth_.load(std::memory_order_relaxed),
                          obsHeight_.load(std::memory_order_relaxed),
                          fps, kbps, codecLabel_.c_str());
            udpServer_.setSenderDiag(diag);
            statFrames_ = 0;
            statBytes_ = 0;
            statWindowStartMs_ = nowMs;
        }

        bool requestPli = false;
        if (keyHub_.consume() && !isKey && nowMs - lastPliMs_ >= 500) {
            lastPliMs_ = nowMs;
            requestPli = true;
        }
        return requestPli ? WEBRTC_VIDEO_CODEC_OK_REQUEST_KEYFRAME : WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t RegisterDecodeCompleteCallback(DecodedImageCallback* callback) override {
        callback_ = callback;
        return WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t Release() override { return WEBRTC_VIDEO_CODEC_OK; }

    DecoderInfo GetDecoderInfo() const override {
        DecoderInfo info;
        info.implementation_name = "ScreenShObsPassthrough";
        info.is_hardware_accelerated = true;
        return info;
    }

private:
    void pushFrameToWebrtc(const uint8_t* data, size_t size, int64_t tsUs, bool isKey) {
        if (!videoSource_ || !data || size == 0) return;
        const uint32_t w = obsWidth_.load(std::memory_order_relaxed);
        const uint32_t h = obsHeight_.load(std::memory_order_relaxed);
        auto payload = EncodedImageBuffer::Create(data, size);
        auto buf = make_ref_counted<EncodedPassthroughBuffer>(
            std::move(payload),
            isKey ? VideoFrameType::kVideoFrameKey : VideoFrameType::kVideoFrameDelta,
            w, h);
        auto frame = VideoFrame::Builder()
            .set_video_frame_buffer(std::move(buf))
            .set_timestamp_us(tsUs)
            .build();
        videoSource_->push(frame);
    }

    KeyframeHub& keyHub_;
    UdpFecServer& udpServer_;
    std::atomic<uint64_t>& encodedFrames_;
    std::atomic<uint32_t>& obsWidth_;
    std::atomic<uint32_t>& obsHeight_;
    std::string codecLabel_;
    scoped_refptr<PublisherVideoTrackSource> videoSource_;
    const std::atomic<int>& activeWebrtcPeers_;
    const std::atomic<uint64_t>& webrtcInitEpoch_;
    ObsReferenceWhite& referenceWhite_;
    DecodedImageCallback* callback_ = nullptr;
    bool hasRtpAnchor_ = false;
    uint32_t lastRtpTs_ = 0;
    int64_t anchorWallUs_ = 0;
    int64_t accumulatedRtp90k_ = 0;
    int64_t lastOutTsUs_ = 0;
    bool webrtcPrimed_ = false;
    uint64_t lastWebrtcInitEpoch_ = 0;
    int64_t webrtcWaitStartMs_ = 0;
    int64_t lastPliMs_ = 0;
    uint64_t statFrames_ = 0;
    uint64_t statBytes_ = 0;
    int64_t statWindowStartMs_ = 0;
};

class PassthroughVideoDecoderFactory : public VideoDecoderFactory {
public:
    PassthroughVideoDecoderFactory(KeyframeHub& keyHub, UdpFecServer& udpServer,
                                   std::atomic<uint64_t>& encodedFrames,
                                   std::atomic<uint32_t>& obsWidth, std::atomic<uint32_t>& obsHeight,
                                   scoped_refptr<PublisherVideoTrackSource> videoSource,
                                   const std::atomic<int>& activeWebrtcPeers,
                                   const std::atomic<uint64_t>& webrtcInitEpoch,
                                   ObsReferenceWhite& referenceWhite)
        : keyHub_(keyHub), udpServer_(udpServer), encodedFrames_(encodedFrames),
          obsWidth_(obsWidth), obsHeight_(obsHeight), videoSource_(std::move(videoSource)),
          activeWebrtcPeers_(activeWebrtcPeers), webrtcInitEpoch_(webrtcInitEpoch),
          referenceWhite_(referenceWhite) {}

    std::vector<SdpVideoFormat> GetSupportedFormats() const override {
        std::vector<SdpVideoFormat> result{
            SdpVideoFormat("AV1"),
            SdpVideoFormat("AV1", {{"profile", "0"}}),
            SdpVideoFormat("H265"),
            SdpVideoFormat("H265", {{"profile-id", "1"}}),
            SdpVideoFormat("HEVC"),
            SdpVideoFormat("HEVC", {{"profile-id", "1"}}),
        };
        for (const char* profile : {"42e033", "420033", "4d0033", "640033", "640c33"}) {
            for (const char* packetization : {"1", "0"}) {
                result.emplace_back("H264", CodecParameterMap{
                    {"profile-level-id", profile},
                    {"level-asymmetry-allowed", "1"},
                    {"packetization-mode", packetization},
                });
            }
        }
        return result;
    }

    std::unique_ptr<VideoDecoder> Create(const Environment& /*env*/, const SdpVideoFormat& format) override {
        return std::make_unique<PassthroughVideoDecoder>(
            keyHub_, udpServer_, encodedFrames_, obsWidth_, obsHeight_, format.name,
            videoSource_, activeWebrtcPeers_, webrtcInitEpoch_, referenceWhite_);
    }

private:
    KeyframeHub& keyHub_;
    UdpFecServer& udpServer_;
    std::atomic<uint64_t>& encodedFrames_;
    std::atomic<uint32_t>& obsWidth_;
    std::atomic<uint32_t>& obsHeight_;
    scoped_refptr<PublisherVideoTrackSource> videoSource_;
    const std::atomic<int>& activeWebrtcPeers_;
    const std::atomic<uint64_t>& webrtcInitEpoch_;
    ObsReferenceWhite& referenceWhite_;
};

class PassthroughAudioTransformer : public FrameTransformerInterface {
public:
    PassthroughAudioTransformer(UdpFecServer& udpServer,
                                std::shared_ptr<AudioRing> audioRing,
                                const std::atomic<int>& activeWebrtcPeers)
        : udpServer_(udpServer), audioRing_(std::move(audioRing)),
          activeWebrtcPeers_(activeWebrtcPeers) {}

    ~PassthroughAudioTransformer() override {
        std::lock_guard lock(decMu_);
        if (opusDec_) {
            opus_decoder_destroy(opusDec_);
            opusDec_ = nullptr;
        }
    }

    void Transform(std::unique_ptr<TransformableFrameInterface> frame) override {
        if (!frame) return;
        const auto data = frame->GetData();
        if (!data.empty()) {
            udpServer_.pushEncodedAudio(data.data(), data.size(), static_cast<uint64_t>(TimeMicros()));
            if (audioRing_ && activeWebrtcPeers_.load(std::memory_order_relaxed) > 0) {
                std::lock_guard lock(decMu_);
                if (!opusDec_) {
                    int err = 0;
                    opusDec_ = opus_decoder_create(48000, 2, &err);
                    if (err != OPUS_OK) {
                        if (opusDec_) opus_decoder_destroy(opusDec_);
                        opusDec_ = nullptr;
                    }
                    if (pcmBuf_.empty()) pcmBuf_.resize(5760 * 2);
                }
                if (opusDec_) {
                    const int decoded = opus_decode(
                        opusDec_, data.data(), static_cast<opus_int32>(data.size()),
                        pcmBuf_.data(), 5760, 0);
                    if (decoded > 0) {
                        audioRing_->push(pcmBuf_.data(), static_cast<size_t>(decoded) * 2);
                    }
                }
                wasWebrtcActive_ = true;
            } else if (audioRing_ && wasWebrtcActive_) {
                std::lock_guard lock(decMu_);
                if (opusDec_) opus_decoder_ctl(opusDec_, OPUS_RESET_STATE);
                audioRing_->clear();
                wasWebrtcActive_ = false;
            }
        }
        // Zero-transcode for UDP-FEC; on-demand Opus decode feeds audioRing_ only while WebRTC viewers exist.
    }

private:
    UdpFecServer& udpServer_;
    std::shared_ptr<AudioRing> audioRing_;
    const std::atomic<int>& activeWebrtcPeers_;
    std::mutex decMu_;
    OpusDecoder* opusDec_ = nullptr;
    std::vector<int16_t> pcmBuf_;
    bool wasWebrtcActive_ = false;
};

class ObsWhipIngress {
public:
    ObsWhipIngress(PeerConnectionFactoryInterface* factory, Thread* signaling,
                   UdpFecServer& udpServer, ControlOut& out,
                   int reqW, int reqH, int bitrateKbps,
                   std::atomic<uint32_t>& obsWidth, std::atomic<uint32_t>& obsHeight,
                   std::shared_ptr<AudioRing> audioRing,
                   const std::atomic<int>& activeWebrtcPeers)
        : factory_(factory), signaling_(signaling), udpServer_(udpServer), out_(out),
          reqW_(reqW), reqH_(reqH), bitrateKbps_(bitrateKbps),
          obsWidth_(obsWidth), obsHeight_(obsHeight),
          audioRing_(std::move(audioRing)), activeWebrtcPeers_(activeWebrtcPeers) {}

    ~ObsWhipIngress() { stop(); }

    bool start(std::string& outWhipUrl) {
        listenSock_ = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (listenSock_ == INVALID_SOCKET) return false;
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0;
        if (bind(listenSock_, reinterpret_cast<const sockaddr*>(&addr), sizeof(addr)) == SOCKET_ERROR ||
            listen(listenSock_, 4) == SOCKET_ERROR) {
            closesocket(listenSock_);
            listenSock_ = INVALID_SOCKET;
            return false;
        }
        int len = sizeof(addr);
        if (getsockname(listenSock_, reinterpret_cast<sockaddr*>(&addr), &len) != 0) {
            closesocket(listenSock_);
            listenSock_ = INVALID_SOCKET;
            return false;
        }
        port_ = ntohs(addr.sin_port);
        outWhipUrl = "http://127.0.0.1:" + std::to_string(port_) + "/whip";
        running_ = true;
        httpThread_ = std::thread([this] { serveLoop(); });
        return true;
    }

    void stop() {
        running_ = false;
        if (listenSock_ != INVALID_SOCKET) {
            closesocket(listenSock_);
            listenSock_ = INVALID_SOCKET;
        }
        if (httpThread_.joinable()) httpThread_.join();
        if (signaling_) {
            signaling_->BlockingCall([this] { closeSessionOnSignaling(); });
        }
    }

private:
    class DummyVideoSink : public VideoSinkInterface<VideoFrame> {
    public:
        void OnFrame(const VideoFrame&) override {}
    };

    class WhipPeer : public PeerConnectionObserver {
    public:
        explicit WhipPeer(scoped_refptr<PassthroughAudioTransformer> audioTx)
            : audioTx_(std::move(audioTx)) {}
        ~WhipPeer() override {
            if (videoTrack_) videoTrack_->RemoveSink(&videoSink_);
        }

        scoped_refptr<PeerConnectionInterface> pc;
        std::mutex mu;
        std::condition_variable cv;
        bool done = false;
        bool ok = false;
        std::string error;
        std::string answerSdp;

        void finish(bool success, std::string err, std::string sdp = {}) {
            {
                std::lock_guard lock(mu);
                if (done) return;
                done = true;
                ok = success;
                error = std::move(err);
                answerSdp = std::move(sdp);
            }
            cv.notify_all();
        }

        void OnSignalingChange(PeerConnectionInterface::SignalingState) override {}
        void OnDataChannel(scoped_refptr<DataChannelInterface>) override {}
        void OnIceConnectionChange(PeerConnectionInterface::IceConnectionState) override {}
        void OnIceGatheringChange(PeerConnectionInterface::IceGatheringState state) override {
            if (state == PeerConnectionInterface::kIceGatheringComplete && pc && pc->local_description()) {
                std::string sdp;
                pc->local_description()->ToString(&sdp);
                finish(true, "", std::move(sdp));
            }
        }
        void OnIceCandidate(const IceCandidate*) override {}
        void OnTrack(scoped_refptr<RtpTransceiverInterface> transceiver) override {
            if (!transceiver || !transceiver->receiver()) return;
            if (transceiver->media_type() == MediaType::AUDIO && audioTx_) {
                transceiver->receiver()->SetFrameTransformer(audioTx_);
            } else if (transceiver->media_type() == MediaType::VIDEO && transceiver->receiver()->track()) {
                videoTrack_ = scoped_refptr<VideoTrackInterface>(
                    static_cast<VideoTrackInterface*>(transceiver->receiver()->track().get()));
                videoTrack_->AddOrUpdateSink(&videoSink_, VideoSinkWants());
            }
        }

    private:
        scoped_refptr<PassthroughAudioTransformer> audioTx_;
        scoped_refptr<VideoTrackInterface> videoTrack_;
        DummyVideoSink videoSink_;
    };

    class WhipCreateAnswer : public CreateSessionDescriptionObserver {
    public:
        explicit WhipCreateAnswer(std::shared_ptr<WhipPeer> peer) : peer_(std::move(peer)) {}
        void OnSuccess(SessionDescriptionInterface* desc) override {
            std::unique_ptr<SessionDescriptionInterface> owned(desc);
            if (!peer_->pc) { peer_->finish(false, "WHIP PeerConnection closed"); return; }
            auto p = peer_;
            peer_->pc->SetLocalDescription(std::move(owned), make_ref_counted<PeerSetDesc>(
                [p](std::string err) { p->finish(false, std::move(err)); },
                [p]() {
                    if (p->pc && p->pc->ice_gathering_state() == PeerConnectionInterface::kIceGatheringComplete &&
                        p->pc->local_description()) {
                        std::string sdp;
                        p->pc->local_description()->ToString(&sdp);
                        p->finish(true, "", std::move(sdp));
                    }
                }));
        }
        void OnFailure(RTCError err) override { peer_->finish(false, err.message()); }
    private:
        std::shared_ptr<WhipPeer> peer_;
    };

    static VideoCodecType detectCodecFromSdp(const std::string& sdp, std::string& outName) {
        std::string lower;
        lower.reserve(sdp.size());
        for (char c : sdp) lower.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
        if (lower.find("av1/90000") != std::string::npos || lower.find("av1x/90000") != std::string::npos) {
            outName = "av1";
            return kVideoCodecAV1;
        }
        if (lower.find("h265/90000") != std::string::npos || lower.find("hevc/90000") != std::string::npos) {
            outName = "hevc";
            return kVideoCodecH265;
        }
        outName = "h264";
        return kVideoCodecH264;
    }

    void closeSessionOnSignaling() {
        if (session_) {
            if (session_->pc) session_->pc->Close();
            session_->finish(false, "closed");
            session_.reset();
        }
    }

    std::string handleWhipOffer(const std::string& offerSdp, int& statusCode, std::string& statusText) {
        std::string codecName;
        const VideoCodecType codec = detectCodecFromSdp(offerSdp, codecName);
        udpServer_.setCodecType(codec);

        std::shared_ptr<WhipPeer> peer;
        signaling_->BlockingCall([&] {
            closeSessionOnSignaling();
            auto audioTx = make_ref_counted<PassthroughAudioTransformer>(udpServer_, audioRing_, activeWebrtcPeers_);
            peer = std::make_shared<WhipPeer>(audioTx);
            PeerConnectionInterface::RTCConfiguration cfg;
            cfg.bundle_policy = PeerConnectionInterface::kBundlePolicyBalanced;
            cfg.rtcp_mux_policy = PeerConnectionInterface::kRtcpMuxPolicyRequire;
            cfg.tcp_candidate_policy = PeerConnectionInterface::kTcpCandidatePolicyDisabled;
            auto res = factory_->CreatePeerConnectionOrError(cfg, PeerConnectionDependencies(peer.get()));
            if (!res.ok()) {
                peer->finish(false, res.error().message());
                return;
            }
            peer->pc = res.MoveValue();
            session_ = peer;
            SdpParseError err;
            auto offer = CreateSessionDescription(SdpType::kOffer, offerSdp, &err);
            if (!offer) {
                peer->finish(false, err.description);
                return;
            }
            peer->pc->SetRemoteDescription(std::move(offer), make_ref_counted<PeerSetDesc>(
                [peer](std::string msg) { peer->finish(false, std::move(msg)); },
                [peer]() {
                    if (!peer->pc) { peer->finish(false, "WHIP PeerConnection closed"); return; }
                    peer->pc->CreateAnswer(
                        make_ref_counted<WhipCreateAnswer>(peer).get(),
                        PeerConnectionInterface::RTCOfferAnswerOptions());
                }));
        });

        std::unique_lock lock(peer->mu);
        peer->cv.wait_for(lock, std::chrono::seconds(4), [&] { return peer->done || !running_; });
        if (!peer->done && peer->pc) {
            signaling_->BlockingCall([&] {
                if (peer->pc && peer->pc->local_description()) {
                    std::string sdp;
                    peer->pc->local_description()->ToString(&sdp);
                    peer->finish(true, "", std::move(sdp));
                }
            });
        }
        if (!peer->ok || peer->answerSdp.empty()) {
            statusCode = 500;
            statusText = "Internal Server Error";
            return peer->error.empty() ? "WHIP negotiation failed" : peer->error;
        }
        if (!readyEmitted_.exchange(true, std::memory_order_acq_rel)) {
            const uint32_t w = obsWidth_.load(std::memory_order_relaxed);
            const uint32_t h = obsHeight_.load(std::memory_order_relaxed);
            out_.send("{\"type\":\"ready\",\"width\":" + std::to_string(w ? w : static_cast<uint32_t>(reqW_ > 0 ? reqW_ : 1920)) +
                ",\"height\":" + std::to_string(h ? h : static_cast<uint32_t>(reqH_ > 0 ? reqH_ : 1080)) +
                ",\"bitrate\":" + std::to_string(bitrateKbps_) +
                ",\"actualEncoder\":\"obs-whip-" + codecName +
                "\",\"codec\":\"" + codecName +
                "\",\"captureBackend\":\"obs-whip\"}");
        }
        statusCode = 201;
        statusText = "Created";
        return peer->answerSdp;
    }

    static bool readHttpRequest(SOCKET client, std::string& method, std::string& path, std::string& body) {
        std::string req;
        char buf[4096];
        size_t headerEnd = std::string::npos;
        size_t contentLength = 0;
        while (true) {
            const int n = recv(client, buf, sizeof(buf), 0);
            if (n <= 0) break;
            req.append(buf, n);
            if (headerEnd == std::string::npos) {
                headerEnd = req.find("\r\n\r\n");
                if (headerEnd != std::string::npos) {
                    const std::string hdrs = req.substr(0, headerEnd);
                    std::string lower;
                    lower.reserve(hdrs.size());
                    for (char c : hdrs) lower.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
                    const size_t clPos = lower.find("content-length:");
                    if (clPos != std::string::npos) {
                        const size_t lineEnd = lower.find("\r\n", clPos);
                        contentLength = static_cast<size_t>(std::strtoul(
                            lower.substr(clPos + 15, lineEnd == std::string::npos ? std::string::npos : lineEnd - (clPos + 15)).c_str(),
                            nullptr, 10));
                        if (contentLength > 256 * 1024) return false;
                    }
                }
            }
            if (headerEnd != std::string::npos && req.size() >= headerEnd + 4 + contentLength) break;
            if (req.size() > 512 * 1024) return false;
        }
        if (headerEnd == std::string::npos) return false;
        const size_t lineEnd = req.find("\r\n");
        const std::string reqLine = req.substr(0, lineEnd);
        const size_t sp1 = reqLine.find(' ');
        const size_t sp2 = sp1 == std::string::npos ? std::string::npos : reqLine.find(' ', sp1 + 1);
        if (sp1 == std::string::npos || sp2 == std::string::npos) return false;
        method = reqLine.substr(0, sp1);
        path = reqLine.substr(sp1 + 1, sp2 - sp1 - 1);
        body = req.substr(headerEnd + 4, contentLength);
        return true;
    }

    static void sendHttpResponse(SOCKET client, int code, const std::string& text,
                                 const std::string& contentType, const std::string& body,
                                 const std::string& extraHeaders = {}) {
        std::string resp = "HTTP/1.1 " + std::to_string(code) + " " + text + "\r\n"
            "Connection: close\r\n"
            "Content-Length: " + std::to_string(body.size()) + "\r\n";
        if (!contentType.empty()) resp += "Content-Type: " + contentType + "\r\n";
        resp += extraHeaders;
        resp += "\r\n";
        resp += body;
        size_t sent = 0;
        while (sent < resp.size()) {
            const int n = send(client, resp.data() + sent, static_cast<int>(resp.size() - sent), 0);
            if (n <= 0) break;
            sent += static_cast<size_t>(n);
        }
    }

    void serveLoop() {
        while (running_) {
            fd_set rfds;
            FD_ZERO(&rfds);
            FD_SET(listenSock_, &rfds);
            timeval tv{0, 100000};
            if (select(0, &rfds, nullptr, nullptr, &tv) <= 0) continue;
            SOCKET client = accept(listenSock_, nullptr, nullptr);
            if (client == INVALID_SOCKET) continue;
            DWORD rcvTimeout = 3000;
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&rcvTimeout), sizeof(rcvTimeout));
            std::string method, path, body;
            if (!readHttpRequest(client, method, path, body)) {
                sendHttpResponse(client, 400, "Bad Request", "text/plain", "Bad Request");
                closesocket(client);
                continue;
            }
            if (method == "POST" && path == "/whip") {
                int code = 500;
                std::string text = "Error";
                std::string respBody = handleWhipOffer(body, code, text);
                if (code == 201) {
                    sendHttpResponse(client, 201, "Created", "application/sdp", respBody,
                        "Location: /whip/session\r\n");
                } else {
                    sendHttpResponse(client, code, text, "text/plain", respBody);
                }
            } else if (method == "DELETE" && path == "/whip/session") {
                signaling_->BlockingCall([this] { closeSessionOnSignaling(); });
                sendHttpResponse(client, 200, "OK", "text/plain", "ok");
            } else {
                sendHttpResponse(client, 404, "Not Found", "text/plain", "Not Found");
            }
            closesocket(client);
        }
    }

    PeerConnectionFactoryInterface* factory_;
    Thread* signaling_;
    UdpFecServer& udpServer_;
    ControlOut& out_;
    int reqW_;
    int reqH_;
    int bitrateKbps_;
    std::atomic<uint32_t>& obsWidth_;
    std::atomic<uint32_t>& obsHeight_;
    std::shared_ptr<AudioRing> audioRing_;
    const std::atomic<int>& activeWebrtcPeers_;
    SOCKET listenSock_ = INVALID_SOCKET;
    uint16_t port_ = 0;
    std::atomic<bool> running_{false};
    std::atomic<bool> readyEmitted_{false};
    std::thread httpThread_;
    std::shared_ptr<WhipPeer> session_;
};

} // namespace screensh_direct
