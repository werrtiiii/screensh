#pragma once
// Relay fan-out: bridge, audio transformers, video encoder/factory.
#include "prelude.hpp"
#include "output-pipe.hpp"

namespace screensh_direct {

class EncodedPassthroughBuffer : public VideoFrameBuffer {
public:
    EncodedPassthroughBuffer(scoped_refptr<EncodedImageBuffer> payload,
                             VideoFrameType frameType,
                             uint32_t width,
                             uint32_t height,
                             uint32_t upstreamRtpTimestamp,
                             std::shared_ptr<std::atomic<int>> inflight)
        : payload_(std::move(payload)),
          frameType_(frameType),
          width_(width ? width : 1280),
          height_(height ? height : 720),
          upstreamRtpTimestamp_(upstreamRtpTimestamp),
          inflight_(std::move(inflight)) {
        if (inflight_) inflight_->fetch_add(1, std::memory_order_relaxed);
    }

    ~EncodedPassthroughBuffer() override {
        if (inflight_) inflight_->fetch_sub(1, std::memory_order_relaxed);
    }

    Type type() const override { return Type::kNative; }
    int width() const override { return static_cast<int>(width_); }
    int height() const override { return static_cast<int>(height_); }
    scoped_refptr<I420BufferInterface> ToI420() override { return nullptr; }

    const scoped_refptr<EncodedImageBuffer>& payload() const { return payload_; }
    VideoFrameType frameType() const { return frameType_; }
    uint32_t encodedWidth() const { return width_; }
    uint32_t encodedHeight() const { return height_; }
    uint32_t upstreamRtpTimestamp() const { return upstreamRtpTimestamp_; }

private:
    scoped_refptr<EncodedImageBuffer> payload_;
    VideoFrameType frameType_;
    uint32_t width_;
    uint32_t height_;
    uint32_t upstreamRtpTimestamp_;
    std::shared_ptr<std::atomic<int>> inflight_;
};

class RelayVideoTrackSource : public AdaptedVideoTrackSource {
public:
    RelayVideoTrackSource() : AdaptedVideoTrackSource(1) {}
    void push(const VideoFrame& frame) { OnFrame(frame); }
    bool is_screencast() const override { return true; }
    std::optional<bool> needs_denoising() const override { return std::nullopt; }
    SourceState state() const override { return kLive; }
    bool remote() const override { return false; }
};

class RelayBridge {
public:
    RelayBridge(std::function<void()> requestKeyframe,
                std::function<void(uint32_t, std::string)> onBackpressure)
        : requestKeyframe_(std::move(requestKeyframe)),
          onBackpressure_(std::move(onBackpressure)) {}

    void activateVideo(uint32_t seq, scoped_refptr<RelayVideoTrackSource> source) {
        std::lock_guard lock(mutex_);
        videoSeq_ = seq;
        videoSource_ = std::move(source);
        inflight_ = std::make_shared<std::atomic<int>>(0);
        congestedFrames_ = 0;
        congestionStartMs_ = 0;
        droppingUntilKey_ = false;
        hasBaseRtp_ = false;
        videoActive_.store(true, std::memory_order_release);
    }

    void deactivateVideo(uint32_t seq) {
        std::lock_guard lock(mutex_);
        if (seq && videoSeq_ != seq) return;
        videoActive_.store(false, std::memory_order_release);
        videoSource_ = nullptr;
        inflight_.reset();
        congestedFrames_ = 0;
        congestionStartMs_ = 0;
        droppingUntilKey_ = false;
    }

    void setAudioTarget(uint32_t seq, int payloadType) {
        std::lock_guard lock(mutex_);
        audioSeq_ = seq;
        audioPt_ = payloadType;
        audioReady_.store(audioCallback_ != nullptr && audioPt_ >= 0, std::memory_order_release);
    }

    void setAudioCallback(uint32_t seq, scoped_refptr<TransformedFrameCallback> cb) {
        std::lock_guard lock(mutex_);
        if (seq != audioSeq_) return;
        audioCallback_ = std::move(cb);
        audioReady_.store(audioCallback_ != nullptr && audioPt_ >= 0, std::memory_order_release);
    }

    void clearAudio(uint32_t seq) {
        std::lock_guard lock(mutex_);
        if (seq && audioSeq_ != seq) return;
        audioReady_.store(false, std::memory_order_release);
        audioCallback_ = nullptr;
        audioPt_ = -1;
    }

    void pushVideo(const EncodedImage& image, uint32_t fallbackWidth, uint32_t fallbackHeight) {
        if (!videoActive_.load(std::memory_order_acquire)) return;
        scoped_refptr<RelayVideoTrackSource> source;
        std::shared_ptr<std::atomic<int>> inflight;
        uint32_t seq = 0;
        bool backpressure = false;
        bool askKey = false;
        int64_t frameTsUs = 0;
        {
            std::lock_guard lock(mutex_);
            if (!videoSource_ || !inflight_) return;
            const bool isKey = image.FrameType() == VideoFrameType::kVideoFrameKey;
            const int curInflight = inflight_->load(std::memory_order_relaxed);
            const bool congested = curInflight >= (isKey ? kMaxRelayInflight + 2 : kMaxRelayInflight);
            if (congested || (droppingUntilKey_ && !isKey)) {
                const int64_t nowMs = TimeMillis();
                if (!congestionStartMs_) congestionStartMs_ = nowMs;
                droppingUntilKey_ = true;
                askKey = true;
                if (++congestedFrames_ >= kMaxRelayCongested * 3 && (nowMs - congestionStartMs_) >= 3000) {
                    seq = videoSeq_;
                    videoActive_.store(false, std::memory_order_release);
                    videoSource_ = nullptr;
                    inflight_.reset();
                    backpressure = true;
                } else {
                    // Drop delta frames on downstream congestion and wait for keyframe instead of killing relay immediately.
                    goto check_done;
                }
            } else {
                congestedFrames_ = 0;
                congestionStartMs_ = 0;
                droppingUntilKey_ = false;
                source = videoSource_;
                inflight = inflight_;
                const uint32_t rtp = image.RtpTimestamp();
                if (!hasBaseRtp_) {
                    hasBaseRtp_ = true;
                    baseRtp_ = rtp;
                    lastRtp_ = rtp;
                    unwrappedRtp_ = rtp;
                    baseLocalUs_ = TimeMicros();
                } else {
                    const int32_t delta = static_cast<int32_t>(rtp - lastRtp_);
                    unwrappedRtp_ += delta;
                    lastRtp_ = rtp;
                }
                frameTsUs = baseLocalUs_ + ((unwrappedRtp_ - static_cast<int64_t>(baseRtp_)) * 1000LL) / 90LL;
            }
        }
    check_done:
        if (backpressure) {
            onBackpressure_(seq, "分流发送持续积压");
            return;
        }
        if (askKey) {
            requestUpstreamKeyframe();
            return;
        }
        if (!source) return;
        auto payload = EncodedImageBuffer::Create(image.data(), image.size());
        const uint32_t width = image._encodedWidth ? image._encodedWidth : fallbackWidth;
        const uint32_t height = image._encodedHeight ? image._encodedHeight : fallbackHeight;
        auto buffer = make_ref_counted<EncodedPassthroughBuffer>(
            std::move(payload), image.FrameType(), width, height, image.RtpTimestamp(), std::move(inflight));
        auto frame = VideoFrame::Builder()
            .set_video_frame_buffer(std::move(buffer))
            .set_timestamp_us(frameTsUs)
            .build();
        source->push(frame);
    }

    void forwardAudio(TransformableAudioFrameInterface* original) {
        if (!audioReady_.load(std::memory_order_acquire)) return;
        scoped_refptr<TransformedFrameCallback> cb;
        int pt = -1;
        {
            std::lock_guard lock(mutex_);
            cb = audioCallback_;
            pt = audioPt_;
        }
        if (!cb || pt < 0) return;
        auto cloned = CloneSenderAudioFrame(original);
        if (!cloned) return;
        if (cloned->CanSetPayloadType()) cloned->SetPayloadType(static_cast<uint8_t>(pt));
        cb->OnTransformedFrame(std::move(cloned));
    }

    void requestUpstreamKeyframe() {
        const int64_t now = TimeMillis();
        int64_t previous = lastKeyRequestMs_.load(std::memory_order_relaxed);
        if (now - previous < 300) return;
        if (lastKeyRequestMs_.compare_exchange_strong(previous, now)) {
            requestKeyframe_();
        }
    }

private:
    std::function<void()> requestKeyframe_;
    std::function<void(uint32_t, std::string)> onBackpressure_;
    std::mutex mutex_;
    std::atomic<bool> videoActive_{false};
    std::atomic<bool> audioReady_{false};
    std::atomic<int64_t> lastKeyRequestMs_{0};
    uint32_t videoSeq_ = 0;
    uint32_t audioSeq_ = 0;
    int audioPt_ = -1;
    int congestedFrames_ = 0;
    int64_t congestionStartMs_ = 0;
    bool droppingUntilKey_ = false;
    bool hasBaseRtp_ = false;
    uint32_t baseRtp_ = 0;
    uint32_t lastRtp_ = 0;
    int64_t unwrappedRtp_ = 0;
    int64_t baseLocalUs_ = 0;
    scoped_refptr<RelayVideoTrackSource> videoSource_;
    std::shared_ptr<std::atomic<int>> inflight_;
    scoped_refptr<TransformedFrameCallback> audioCallback_;
};

class UpstreamAudioTransformer : public FrameTransformerInterface {
public:
    explicit UpstreamAudioTransformer(RelayBridge& bridge) : bridge_(bridge) {}

    void Transform(std::unique_ptr<TransformableFrameInterface> frame) override {
        if (!frame) return;
        bridge_.forwardAudio(static_cast<TransformableAudioFrameInterface*>(frame.get()));
        scoped_refptr<TransformedFrameCallback> cb;
        {
            std::lock_guard lock(mutex_);
            cb = localCallback_;
        }
        if (cb) cb->OnTransformedFrame(std::move(frame));
    }

    void RegisterTransformedFrameCallback(scoped_refptr<TransformedFrameCallback> cb) override {
        std::lock_guard lock(mutex_);
        localCallback_ = std::move(cb);
    }

    void UnregisterTransformedFrameCallback() override {
        std::lock_guard lock(mutex_);
        localCallback_ = nullptr;
    }

private:
    RelayBridge& bridge_;
    std::mutex mutex_;
    scoped_refptr<TransformedFrameCallback> localCallback_;
};

class DownstreamAudioTransformer : public FrameTransformerInterface {
public:
    DownstreamAudioTransformer(RelayBridge& bridge, uint32_t seq) : bridge_(bridge), seq_(seq) {}

    void Transform(std::unique_ptr<TransformableFrameInterface>) override {
        // Drop any locally generated frames; only upstream Opus frames are forwarded.
    }

    void RegisterTransformedFrameCallback(scoped_refptr<TransformedFrameCallback> cb) override {
        bridge_.setAudioCallback(seq_, std::move(cb));
    }

    void UnregisterTransformedFrameCallback() override {
        bridge_.clearAudio(seq_);
    }

private:
    RelayBridge& bridge_;
    uint32_t seq_;
};

class RelayVideoEncoder : public VideoEncoder {
public:
    RelayVideoEncoder(RelayBridge& bridge, VideoCodecType codec) : bridge_(bridge), codec_(codec) {}

    int InitEncode(const VideoCodec* codec_settings, const VideoEncoder::Settings&) override {
        if (codec_settings) codec_ = codec_settings->codecType;
        waitingForKey_ = true;
        if (std::getenv("SCREENSH_TRACE")) std::fprintf(stderr, "[Relay] InitEncode codec=%d\n", static_cast<int>(codec_));
        return WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t RegisterEncodeCompleteCallback(EncodedImageCallback* callback) override {
        callback_ = callback;
        return WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t Release() override {
        callback_ = nullptr;
        return WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t Encode(const VideoFrame& frame, const std::vector<VideoFrameType>* frame_types) override {
        if (!callback_ || !frame.video_frame_buffer() ||
            frame.video_frame_buffer()->type() != VideoFrameBuffer::Type::kNative) {
            return WEBRTC_VIDEO_CODEC_OK;
        }
        auto* buffer = static_cast<const EncodedPassthroughBuffer*>(frame.video_frame_buffer().get());
        const bool requestedKey = frame_types && !frame_types->empty() &&
            (*frame_types)[0] == VideoFrameType::kVideoFrameKey;
        const bool isKey = buffer->frameType() == VideoFrameType::kVideoFrameKey;
        if ((waitingForKey_ || requestedKey) && !isKey) {
            bridge_.requestUpstreamKeyframe();
            if (waitingForKey_) return WEBRTC_VIDEO_CODEC_OK;
        }
        if (isKey) waitingForKey_ = false;

        EncodedImage encoded;
        encoded.SetEncodedData(buffer->payload());
        encoded._encodedWidth = buffer->encodedWidth();
        encoded._encodedHeight = buffer->encodedHeight();
        encoded._frameType = buffer->frameType();
        encoded.SetRtpTimestamp(buffer->upstreamRtpTimestamp() ? buffer->upstreamRtpTimestamp() : frame.rtp_timestamp());
        encoded.capture_time_ms_ = frame.render_time_ms();
        encoded.content_type_ = VideoContentType::SCREENSHARE;

        CodecSpecificInfo info{};
        info.codecType = codec_;
        if (codec_ == kVideoCodecH264) {
            info.codecSpecific.H264.packetization_mode = H264PacketizationMode::NonInterleaved;
        }
        const auto res = callback_->OnEncodedImage(encoded, &info);
        if (std::getenv("SCREENSH_TRACE") && isKey) {
            std::fprintf(stderr, "[Relay] Encode KEY size=%zu rtp=%u res=%d\n",
                encoded.size(), encoded.RtpTimestamp(), static_cast<int>(res.error));
        }
        return WEBRTC_VIDEO_CODEC_OK;
    }

    void SetRates(const RateControlParameters&) override {}

    EncoderInfo GetEncoderInfo() const override {
        EncoderInfo info;
        info.implementation_name = "ScreenShPassthrough";
        info.supports_native_handle = true;
        info.has_trusted_rate_controller = true;
        info.is_hardware_accelerated = true;
        info.scaling_settings = ScalingSettings::kOff;
        info.supports_simulcast = false;
        return info;
    }

private:
    RelayBridge& bridge_;
    VideoCodecType codec_;
    EncodedImageCallback* callback_ = nullptr;
    bool waitingForKey_ = true;
};

class RelayVideoEncoderFactory : public VideoEncoderFactory {
public:
    RelayVideoEncoderFactory(RelayBridge& bridge, VideoCodecType codec)
        : bridge_(bridge), codec_(codec) {}

    std::vector<SdpVideoFormat> GetSupportedFormats() const override {
        if (codec_ == kVideoCodecAV1) {
            return {SdpVideoFormat("AV1", {{"profile", "0"}})};
        }
        if (codec_ == kVideoCodecH265) {
            return {SdpVideoFormat("H265", {{"profile-id", "1"}})};
        }
        std::vector<SdpVideoFormat> result;
        for (const char* profile : {"42e033", "420033", "4d0033", "640033", "640c33"}) {
            result.emplace_back("H264", CodecParameterMap{
                {"profile-level-id", profile},
                {"level-asymmetry-allowed", "1"},
                {"packetization-mode", "1"},
            });
        }
        return result;
    }

    std::unique_ptr<VideoEncoder> Create(const Environment&, const SdpVideoFormat& format) override {
        const auto codec = PayloadStringToCodecType(format.name);
        if (codec != codec_) return nullptr;
        return std::make_unique<RelayVideoEncoder>(bridge_, codec);
    }

private:
    RelayBridge& bridge_;
    VideoCodecType codec_;
};

} // namespace screensh_direct
