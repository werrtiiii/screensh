#pragma once
// WebRTC VideoEncoder/Factory that forwards pre-encoded frames.
#include "prelude.hpp"
#include "passthrough-video.hpp"
#include "bitrate-hub.hpp"

namespace screensh_direct {

class PublisherVideoEncoder : public VideoEncoder {
public:
    PublisherVideoEncoder(KeyframeHub& hub, BweBitrateHub& bwe, VideoCodecType codec,
                          const std::atomic<int>& ignorePliPeers,
                          std::atomic<uint64_t>* initEpoch = nullptr)
        : hub_(hub), bwe_(bwe), codec_(codec), ignorePliPeers_(ignorePliPeers),
          initEpoch_(initEpoch), peerId_(bwe.registerPeer()) {}
    ~PublisherVideoEncoder() override { bwe_.unregisterPeer(peerId_); }

    int InitEncode(const VideoCodec* codec_settings, const VideoEncoder::Settings&) override {
        if (codec_settings) codec_ = codec_settings->codecType;
        waitingForKey_ = true;
        initMs_ = TimeMillis();
        hub_.requestImmediate();
        if (initEpoch_) initEpoch_->fetch_add(1, std::memory_order_release);
        return WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t RegisterEncodeCompleteCallback(EncodedImageCallback* callback) override {
        callback_ = callback;
        return WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t Release() override {
        callback_ = nullptr;
        bwe_.unregisterPeer(peerId_);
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
        if (waitingForKey_) {
            if (!isKey) {
                hub_.request();
                return WEBRTC_VIDEO_CODEC_OK;
            }
            waitingForKey_ = false;
        } else if (requestedKey && !isKey && ignorePliPeers_.load(std::memory_order_relaxed) == 0) {
            hub_.request();
        }

        EncodedImage encoded;
        encoded.SetEncodedData(buffer->payload());
        encoded._encodedWidth = buffer->encodedWidth();
        encoded._encodedHeight = buffer->encodedHeight();
        encoded._frameType = buffer->frameType();
        encoded.SetRtpTimestamp(frame.rtp_timestamp());
        encoded.capture_time_ms_ = frame.render_time_ms();
        encoded.content_type_ = VideoContentType::SCREENSHARE;

        CodecSpecificInfo info{};
        info.codecType = codec_;
        if (codec_ == kVideoCodecH264) {
            info.codecSpecific.H264.packetization_mode = H264PacketizationMode::NonInterleaved;
        }
        callback_->OnEncodedImage(encoded, &info);
        return WEBRTC_VIDEO_CODEC_OK;
    }

    void SetRates(const RateControlParameters& parameters) override {
        // Ignore initial BWE ramp-up for the first 2s so startup stays crisp.
        if (TimeMillis() - initMs_ < 2000) return;
        const int kbps = static_cast<int>(parameters.bitrate.get_sum_bps() / 1000);
        if (kbps > 0) bwe_.reportBwe(peerId_, kbps);
    }

    EncoderInfo GetEncoderInfo() const override {
        EncoderInfo info;
        info.implementation_name = "ScreenShNativePublisher";
        info.supports_native_handle = true;
        info.has_trusted_rate_controller = true;
        info.is_hardware_accelerated = true;
        info.scaling_settings = ScalingSettings::kOff;
        info.supports_simulcast = false;
        return info;
    }

private:
    KeyframeHub& hub_;
    BweBitrateHub& bwe_;
    VideoCodecType codec_;
    const std::atomic<int>& ignorePliPeers_;
    std::atomic<uint64_t>* initEpoch_ = nullptr;
    uint32_t peerId_;
    int64_t initMs_{0};
    EncodedImageCallback* callback_ = nullptr;
    bool waitingForKey_ = true;
};

class PublisherVideoEncoderFactory : public VideoEncoderFactory {
public:
    PublisherVideoEncoderFactory(KeyframeHub& hub, BweBitrateHub& bwe,
                                 std::function<VideoCodecType()> codecFn,
                                 const std::atomic<int>& ignorePliPeers,
                                 std::atomic<uint64_t>* initEpoch = nullptr)
        : hub_(hub), bwe_(bwe), codecFn_(std::move(codecFn)),
          ignorePliPeers_(ignorePliPeers), initEpoch_(initEpoch) {}

    std::vector<SdpVideoFormat> GetSupportedFormats() const override {
        const VideoCodecType codec = codecFn_ ? codecFn_() : kVideoCodecH264;
        if (codec == kVideoCodecAV1) {
            return {SdpVideoFormat("AV1", {{"profile", "0"}})};
        }
        if (codec == kVideoCodecH265) {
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
        const VideoCodecType activeCodec = codecFn_ ? codecFn_() : kVideoCodecH264;
        if (codec != activeCodec) return nullptr;
        return std::make_unique<PublisherVideoEncoder>(hub_, bwe_, codec, ignorePliPeers_, initEpoch_);
    }

private:
    KeyframeHub& hub_;
    BweBitrateHub& bwe_;
    std::function<VideoCodecType()> codecFn_;
    const std::atomic<int>& ignorePliPeers_;
    std::atomic<uint64_t>* initEpoch_ = nullptr;
};


} // namespace screensh_direct
