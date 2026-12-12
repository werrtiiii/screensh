#define SCREENSH_WEBRTC_RECEIVER
#include "direct-decoder.cpp"
#include "direct-udp-fec.hpp"
#include "third_party/opus/src/include/opus.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstring>
#include <condition_variable>
#include <cstdlib>
#include <cstdio>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <mmdeviceapi.h>
#include <audioclient.h>
#include <mmreg.h>
#include <ks.h>
#include <ksmedia.h>

#include "api/audio_codecs/audio_decoder_factory_template.h"
#include "api/audio_codecs/audio_encoder_factory_template.h"
#include "api/audio_codecs/opus/audio_decoder_opus.h"
#include "api/audio_codecs/opus/audio_encoder_opus.h"
#include "api/audio_options.h"
#include "api/field_trials_view.h"
#include "api/create_modular_peer_connection_factory.h"
#include "api/enable_media.h"
#include "api/environment/environment_factory.h"
#include "api/frame_transformer_interface.h"
#include "audio/channel_send_frame_transformer_delegate.h"
#include "api/make_ref_counted.h"
#include "api/peer_connection_interface.h"
#include "api/stats/rtc_stats_collector_callback.h"
#include "api/stats/rtcstats_objects.h"
#include "api/video/encoded_image.h"
#include "api/video/video_frame_buffer.h"
#include "api/video_codecs/video_decoder_factory.h"
#include "api/video_codecs/video_encoder.h"
#include "api/video_codecs/video_encoder_factory.h"
#include "media/base/adapted_video_track_source.h"
#include "modules/audio_device/include/test_audio_device.h"
#include "modules/video_coding/include/video_codec_interface.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "rtc_base/network_constants.h"
#include "rtc_base/thread.h"
#include "rtc_base/time_utils.h"
#include "rtc_base/win32_socket_init.h"

namespace {
using namespace webrtc;
constexpr size_t kMaxSdp = 65536;
constexpr int kMaxPacket = 2 * 1024 * 1024;
constexpr int kAnswer = 5, kError = 6, kConnectionState = 7, kStats = 8;
constexpr int kRelayOffer = 9, kRelayError = 10;
constexpr int kMaxRelayInflight = 24;
constexpr int kMaxRelayCongested = 24;

bool containsCaseInsensitive(std::string_view haystack, std::string_view needle) {
    if (needle.empty() || needle.size() > haystack.size()) return false;
    for (size_t i = 0; i + needle.size() <= haystack.size(); ++i) {
        size_t j = 0;
        while (j < needle.size() &&
               std::tolower(static_cast<unsigned char>(haystack[i + j])) ==
               std::tolower(static_cast<unsigned char>(needle[j]))) {
            ++j;
        }
        if (j == needle.size()) return true;
    }
    return false;
}

std::string filterLoopbackSdp(std::string sdp) {
    for (size_t pos = sdp.find("a=candidate:"); pos != std::string::npos;) {
        const auto end = sdp.find('\n', pos);
        const size_t length = end == std::string::npos ? sdp.size() - pos : end + 1 - pos;
        if (std::string_view(sdp).substr(pos, length).find(" 127.0.0.1 ") == std::string_view::npos)
            sdp.erase(pos, length);
        else pos += length;
        pos = sdp.find("a=candidate:", pos);
    }
    return sdp;
}

void normalizeHevcRtpmap(std::string& sdp) {
    for (size_t pos = sdp.find("a=rtpmap:"); pos != std::string::npos; pos = sdp.find("a=rtpmap:", pos + 1)) {
        const auto space = sdp.find(' ', pos);
        if (space == std::string::npos || space > sdp.find('\n', pos)) continue;
        if (containsCaseInsensitive(std::string_view(sdp).substr(space, 11), " HEVC/90000")) {
            sdp.replace(space + 1, 4, "H265");
        }
    }
}

VideoCodecType detectVideoCodec(const std::string& sdp) {
    const auto videoPos = sdp.find("m=video ");
    if (videoPos == std::string::npos) return kVideoCodecH264;
    const auto nextMedia = sdp.find("\nm=", videoPos + 1);
    const std::string_view section = nextMedia == std::string::npos
        ? std::string_view(sdp).substr(videoPos)
        : std::string_view(sdp).substr(videoPos, nextMedia - videoPos);
    if (containsCaseInsensitive(section, "H265/90000") ||
        containsCaseInsensitive(section, "HEVC/90000")) return kVideoCodecH265;
    return containsCaseInsensitive(section, "AV1/90000") ? kVideoCodecAV1 : kVideoCodecH264;
}

int parseOpusPayloadType(const std::string& sdp) {
    const auto audioPos = sdp.find("m=audio ");
    if (audioPos == std::string::npos) return 111;
    const auto nextMedia = sdp.find("\nm=", audioPos + 1);
    const std::string_view section = nextMedia == std::string::npos
        ? std::string_view(sdp).substr(audioPos)
        : std::string_view(sdp).substr(audioPos, nextMedia - audioPos);
    size_t pos = 0;
    while ((pos = section.find("a=rtpmap:", pos)) != std::string_view::npos) {
        const auto lineEnd = section.find('\n', pos);
        const auto line = lineEnd == std::string_view::npos
            ? section.substr(pos) : section.substr(pos, lineEnd - pos);
        if (containsCaseInsensitive(line, " opus/48000")) {
            const auto space = line.find(' ');
            if (space != std::string_view::npos && space > 9) {
                const int pt = std::atoi(std::string(line.substr(9, space - 9)).c_str());
                if (pt >= 0 && pt <= 127) return pt;
            }
        }
        if (lineEnd == std::string_view::npos) break;
        pos = lineEnd + 1;
    }
    return 111;
}

class OutputPipe {
public:
    int64_t epochMicros(int64_t rtcMillis) const { return epochOffset + rtcMillis * 1000; }

    bool frame(const FrameHeader& header, const void* data) {
        std::lock_guard lock(mutex);
        return std::fwrite(&header, sizeof(header), 1, stdout) == 1 &&
            (!header.size || std::fwrite(data, header.size, 1, stdout) == 1) &&
            std::fflush(stdout) == 0;
    }

    void message(uint32_t format, std::string_view message, uint32_t generation = 0) {
        frame({0, static_cast<uint32_t>(message.size()), generation, 0, 0, format, 0, 0}, message.data());
    }

private:
    const int64_t epochOffset = std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count() - TimeMicros();
    std::mutex mutex;
};

// libwebrtc needs decoded frame metadata for its timing controller. The pixel
// buffer is delivered over the frame pipe, and this track has no video sinks.
class FrameMetadata : public VideoFrameBuffer {
public:
    FrameMetadata(int width, int height) : width_(width), height_(height) {}
    Type type() const override { return Type::kNative; }
    int width() const override { return width_; }
    int height() const override { return height_; }
    scoped_refptr<I420BufferInterface> ToI420() override { return nullptr; }

private:
    int width_, height_;
};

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

class NativeDecoder;

static bool presentFrameNative(NativeD3d11Presenter& presenter,
                               bool& ready,
                               uint32_t& width,
                               uint32_t& height,
                               AVFrame* frame) {
    if (!frame || frame->width <= 0 || frame->height <= 0) return false;
    MSG msg{};
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    const uint32_t w = static_cast<uint32_t>(frame->width);
    const uint32_t h = static_cast<uint32_t>(frame->height);
    if (!ready) {
        ready = presenter.init(nullptr, w, h);
        if (!ready) return false;
        width = w;
        height = h;
    } else if (w != width || h != height) {
        if (presenter.resize(w, h)) {
            width = w;
            height = h;
        }
    }
    return presenter.presentFrame(frame, true);
}

struct DecodeSession {
    OutputPipe& output;
    RelayBridge& relay;
    std::atomic<bool> shareGpu;
    std::string gpuId;
    bool nativeWindow = false;
    std::mutex mutex;
    std::vector<NativeDecoder*> decoders;
};

class NativeDecoder : public VideoDecoder {
public:
    NativeDecoder(DecodeSession& session, AVCodecID codec)
        : session(session), isAv1(codec == AV_CODEC_ID_AV1), isHevc(codec == AV_CODEC_ID_HEVC), decoder(codec, session.shareGpu.load(),
            [this](FrameHeader& header, const void* data, bool display) { return output(header, data, display); },
            [&session](const FrameHeader& header, const void* data) { return session.output.frame(header, data); },
            session.gpuId) {
        if (session.nativeWindow) {
            decoder.setRawFrameCallback([this](const FrameHeader&, AVFrame* frame) {
                return presentFrameNative(nativePresenter, presenterReady, presenterWidth, presenterHeight, frame);
            });
        }
        std::lock_guard lock(session.mutex);
        session.decoders.push_back(this);
    }
    ~NativeDecoder() override {
        std::lock_guard lock(session.mutex);
        std::erase(session.decoders, this);
        nativePresenter.close();
        av_packet_free(&packet);
    }

    bool Configure(const Settings&) override {
        std::lock_guard lock(session.mutex);
        waitingForKey = true;
        stamps.clear();
        ready = packet && (decoder.open(!software) || fallback());
        return ready;
    }

    int32_t Decode(const EncodedImage& image, int64_t renderTime) override {
        if (image.size() && image.size() <= kMaxPacket) {
            session.relay.pushVideo(image, lastWidth, lastHeight);
        }
        std::lock_guard lock(session.mutex);
        if (!ready || (waitingForKey && image.FrameType() != VideoFrameType::kVideoFrameKey))
            return WEBRTC_VIDEO_CODEC_ERROR;
        if (!image.size() || image.size() > kMaxPacket ||
            av_new_packet(packet, static_cast<int>(image.size())) < 0) return WEBRTC_VIDEO_CODEC_ERROR;
        std::memcpy(packet->data, image.data(), image.size());
        packet->pts = packet->dts = ++serial;
        const int64_t mappedRenderTime = renderTime > 0 ? renderTime : TimeMillis();
        const int64_t decodeStartedAt = frameEpochMicros();
        stamps.emplace(serial, TimestampMapping{image.RtpTimestamp(), mappedRenderTime, decodeStartedAt});
        if (trace) {
            std::fprintf(stderr, "[ScreenSh TRACE] decode_input frame_id=%lld rtp=%u epoch_us=%lld\n",
                static_cast<long long>(session.output.epochMicros(mappedRenderTime)), image.RtpTimestamp(),
                static_cast<long long>(decodeStartedAt));
        }
        while (stamps.size() > 16) stamps.erase(stamps.begin());
        if (software && hwFallbackAtMs > 0 &&
            image.FrameType() == VideoFrameType::kVideoFrameKey &&
            TimeMillis() - hwFallbackAtMs >= 30000) {
            if (decoder.open(true)) {
                software = false;
                hwFallbackAtMs = 0;
                hwConsecutiveErrors = 0;
            } else {
                hwFallbackAtMs = TimeMillis();
            }
        }
        waitingForKey = false;
        hasOutput = false;
        const bool decoded = decoder.decode(packet, 0);
        av_packet_unref(packet);
        if (decoded) {
            hwConsecutiveErrors = 0;
            return hasOutput ? WEBRTC_VIDEO_CODEC_OK : WEBRTC_VIDEO_CODEC_NO_OUTPUT;
        }
        if (!software) {
            ++hwConsecutiveErrors;
            if (hwConsecutiveErrors >= 6) {
                ready = fallback();
                hwFallbackAtMs = TimeMillis();
            } else if (hwConsecutiveErrors == 3) {
                if (!decoder.open(true)) decoder.reset();
            } else {
                decoder.reset();
            }
        } else {
            decoder.reset();
        }
        stamps.clear();
        waitingForKey = true;
        session.output.frame({}, nullptr);
        return WEBRTC_VIDEO_CODEC_ERROR;
    }

    int32_t RegisterDecodeCompleteCallback(DecodedImageCallback* value) override {
        callback = value;
        return WEBRTC_VIDEO_CODEC_OK;
    }

    int32_t Release() override { return WEBRTC_VIDEO_CODEC_OK; }
    void releaseTexture(uint64_t handle) { decoder.releaseTexture(handle); }
    uint64_t decodedFrames() const { return decoder.decodedFrames(); }
    uint64_t textureDrops() const { return decoder.textureDrops(); }
    uint64_t decodeTimeUs() const { return decoder.decodeTimeUs(); }

private:
    bool fallback() {
        software = true;
        return decoder.open(false);
    }

    bool output(FrameHeader& header, const void* data, bool display) {
        const auto timing = stamps.extract(header.timestamp);
        if (timing.empty()) return false;
        lastWidth = header.width;
        lastHeight = header.height;
        header.decode_us = static_cast<uint32_t>(
            std::max<int64_t>(0, header.decoded_at_us - timing.mapped().decodeStartedAt));
        header.timestamp = session.output.epochMicros(timing.mapped().renderTime);
        const uint32_t rtp = timing.mapped().rtp;
        if (!hasRtpBase) {
            hasRtpBase = true;
            baseRtp = rtp;
            lastRtp = rtp;
            unwrappedRtp = rtp;
        } else {
            unwrappedRtp += static_cast<int32_t>(rtp - lastRtp);
            lastRtp = rtp;
        }
        header.source_us = ((unwrappedRtp - static_cast<int64_t>(baseRtp)) * 1000LL) / 90LL + 1;
        if (trace) {
            std::fprintf(stderr, "[ScreenSh TRACE] ffmpeg_output frame_id=%lld rtp=%u epoch_us=%lld decode_us=%u\n",
                static_cast<long long>(header.timestamp), timing.mapped().rtp,
                static_cast<long long>(header.decoded_at_us), header.decode_us);
        }
        if (isAv1) header.flags |= 8;
        if (isHevc) header.flags |= 16;
        if (display && !session.output.frame(header, data)) return false;
        hasOutput = true;
        if (callback) {
            auto frame = VideoFrame::Builder()
                .set_video_frame_buffer(make_ref_counted<FrameMetadata>(header.width, header.height))
                .set_rtp_timestamp(timing.mapped().rtp)
                .set_timestamp_ms(timing.mapped().renderTime)
                .build();
            callback->Decoded(frame);
        }
        return true;
    }

    struct TimestampMapping { uint32_t rtp; int64_t renderTime; int64_t decodeStartedAt; };
    DecodeSession& session;
    const bool isAv1;
    const bool isHevc;
    const bool trace = std::getenv("SCREENSH_TRACE") != nullptr;
    Decoder decoder;
    AVPacket* packet = av_packet_alloc();
    DecodedImageCallback* callback = nullptr;
    std::map<int64_t, TimestampMapping> stamps;
    int64_t serial = 0;
    bool hasRtpBase = false;
    uint32_t baseRtp = 0, lastRtp = 0;
    int64_t unwrappedRtp = 0;
    int hwConsecutiveErrors = 0;
    int64_t hwFallbackAtMs = 0;
    uint32_t lastWidth = 1280, lastHeight = 720;
    bool ready = false, software = false, waitingForKey = true, hasOutput = false;
    NativeD3d11Presenter nativePresenter;
    bool presenterReady = false;
    uint32_t presenterWidth = 0;
    uint32_t presenterHeight = 0;
};

class DecoderFactory : public VideoDecoderFactory {
public:
    explicit DecoderFactory(DecodeSession& session) : session(session) {}

    std::vector<SdpVideoFormat> GetSupportedFormats() const override {
        std::vector<SdpVideoFormat> result{SdpVideoFormat("AV1", {{"profile", "0"}}),
            SdpVideoFormat("H265", {{"profile-id", "1"}})};
        for (const char* profile : {"42e033", "420033", "4d0033", "640033", "640c33"}) {
            for (const char* packetization : {"1", "0"})
                result.emplace_back("H264", CodecParameterMap{{"profile-level-id", profile},
                    {"level-asymmetry-allowed", "1"}, {"packetization-mode", packetization}});
        }
        return result;
    }

    std::unique_ptr<VideoDecoder> Create(const Environment&, const SdpVideoFormat& format) override {
        const auto codec = PayloadStringToCodecType(format.name);
        if (codec == kVideoCodecH264) return std::make_unique<NativeDecoder>(session, AV_CODEC_ID_H264);
        if (codec == kVideoCodecAV1) return std::make_unique<NativeDecoder>(session, AV_CODEC_ID_AV1);
        if (codec == kVideoCodecH265) return std::make_unique<NativeDecoder>(session, AV_CODEC_ID_HEVC);
        return nullptr;
    }

private:
    DecodeSession& session;
};

class Stats : public RTCStatsCollectorCallback {
public:
    Stats(OutputPipe& output, DecodeSession& session) : output(output), session(session) {}
    void OnStatsDelivered(const scoped_refptr<const RTCStatsReport>& report) override {
        std::string message = "{";
        bool synced = true, hasVideo = false;
        for (auto* inbound : report->GetStatsOfType<RTCInboundRtpStreamStats>()) {
            if (inbound->kind == "video") {
                hasVideo = true;
                message += "\"received\":" + std::to_string(inbound->frames_received.value_or(0)) + ",";
                message += "\"webrtcFramesReceived\":" + std::to_string(inbound->frames_received.value_or(0)) + ",";
                message += "\"webrtcFramesDecoded\":" + std::to_string(inbound->frames_decoded.value_or(0)) + ",";
                message += "\"webrtcFramesDropped\":" + std::to_string(inbound->frames_dropped.value_or(0)) + ",";
                message += "\"packetsReceived\":" + std::to_string(inbound->packets_received.value_or(0)) + ",";
                message += "\"packetsLost\":" + std::to_string(inbound->packets_lost.value_or(0)) + ",";
                message += "\"nackCount\":" + std::to_string(inbound->nack_count.value_or(0)) + ",";
                message += "\"jitterMs\":" + std::to_string(inbound->jitter.value_or(0) * 1000) + ",";
                message += "\"videoBytesReceived\":" + std::to_string(inbound->bytes_received.value_or(0)) + ",";
                message += "\"assemblySeconds\":" + std::to_string(inbound->total_assembly_time.value_or(0)) + ",";
                message += "\"assemblyCount\":" + std::to_string(inbound->frames_assembled_from_multiple_packets.value_or(0)) + ",";
                message += "\"webrtcDecodeSeconds\":" + std::to_string(inbound->total_decode_time.value_or(0)) + ",";
                message += "\"webrtcDecodeCount\":" + std::to_string(inbound->frames_decoded.value_or(0)) + ",";
                appendBuffer(message, *inbound, "videoBuffer");
            } else if (inbound->kind == "audio") {
                message += "\"audioPacketsReceived\":" + std::to_string(inbound->packets_received.value_or(0)) + ",";
                message += "\"audioSamplesReceived\":" + std::to_string(inbound->total_samples_received.value_or(0)) + ",";
                appendBuffer(message, *inbound, "audioBuffer");
            }
            synced &= inbound->remote_id.has_value();
        }
        for (auto* transport : report->GetStatsOfType<RTCTransportStats>()) {
            if (!transport->selected_candidate_pair_id) continue;
            const auto* pair = report->GetAs<RTCIceCandidatePairStats>(*transport->selected_candidate_pair_id);
            if (pair && pair->current_round_trip_time)
                message += "\"rttMs\":" + std::to_string(*pair->current_round_trip_time * 1000) + ",";
            break;
        }
        uint64_t ffmpegFrames = 0, textureDrops = 0, ffmpegDecodeUs = 0;
        {
            std::lock_guard lock(session.mutex);
            for (const auto* decoder : session.decoders) {
                ffmpegFrames += decoder->decodedFrames();
                textureDrops += decoder->textureDrops();
                ffmpegDecodeUs += decoder->decodeTimeUs();
            }
        }
        message += "\"ffmpegFramesDecoded\":" + std::to_string(ffmpegFrames) + ",";
        message += "\"texturePoolDrops\":" + std::to_string(textureDrops) + ",";
        message += "\"ffmpegDecodeSeconds\":" + std::to_string(ffmpegDecodeUs / 1000000.0) + ",";
        message += (hasVideo && synced) ? "\"senderClock\":true}" : "\"senderClock\":false}";
        output.message(kStats, message);
    }
private:
    void appendBuffer(std::string& message, const RTCInboundRtpStreamStats& stats, const char* prefix) {
        if (!stats.jitter_buffer_delay || !stats.jitter_buffer_emitted_count) return;
        const std::string field = std::string("\"") + prefix;
        message += field + "Seconds\":" + std::to_string(*stats.jitter_buffer_delay) + ",";
        message += field + "Count\":" + std::to_string(*stats.jitter_buffer_emitted_count) + ",";
    }
    OutputPipe& output;
    DecodeSession& session;
};

class RelayPeer;

class RelaySetDesc : public SetLocalDescriptionObserverInterface,
                     public SetRemoteDescriptionObserverInterface {
public:
    RelaySetDesc(std::function<void(std::string)> onError, std::function<void()> onSuccess = {})
        : onError_(std::move(onError)), onSuccess_(std::move(onSuccess)) {}
    void OnSetLocalDescriptionComplete(RTCError error) override {
        if (!error.ok()) onError_(error.message());
        else if (onSuccess_) onSuccess_();
    }
    void OnSetRemoteDescriptionComplete(RTCError error) override {
        if (!error.ok()) onError_(error.message());
        else if (onSuccess_) onSuccess_();
    }
private:
    std::function<void(std::string)> onError_;
    std::function<void()> onSuccess_;
};

class RelayCreateOffer : public CreateSessionDescriptionObserver {
public:
    RelayCreateOffer(scoped_refptr<PeerConnectionInterface> pc, std::function<void(std::string)> onError)
        : pc_(std::move(pc)), onError_(std::move(onError)) {}
    void OnSuccess(SessionDescriptionInterface* description) override {
        std::unique_ptr<SessionDescriptionInterface> offer(description);
        if (pc_) pc_->SetLocalDescription(std::move(offer), make_ref_counted<RelaySetDesc>(onError_));
    }
    void OnFailure(RTCError error) override { onError_(error.message()); }
private:
    scoped_refptr<PeerConnectionInterface> pc_;
    std::function<void(std::string)> onError_;
};

class RelayPeer : public PeerConnectionObserver {
public:
    RelayPeer(uint32_t seq, OutputPipe& output, RelayBridge& bridge, Thread* signaling, bool loopback,
              std::function<void(uint32_t, std::string)> onFail)
        : seq_(seq), output_(output), bridge_(bridge), signaling_(signaling), loopback_(loopback),
          onFail_(std::move(onFail)), disconnectGen_(std::make_shared<std::atomic<uint32_t>>(0)) {}

    uint32_t seq() const { return seq_; }

    void OnSignalingChange(PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(scoped_refptr<DataChannelInterface>) override {}
    void OnIceCandidate(const IceCandidate*) override {}

    void OnIceGatheringChange(PeerConnectionInterface::IceGatheringState state) override {
        if (closed_ || state != PeerConnectionInterface::kIceGatheringComplete || sentOffer_) return;
        std::string offer;
        if (!pc || !pc->local_description() || !pc->local_description()->ToString(&offer)) {
            onFail_(seq_, "Unable to serialize relay offer SDP");
            return;
        }
        if (loopback_) offer = filterLoopbackSdp(std::move(offer));
        sentOffer_ = true;
        output_.message(kRelayOffer, offer, seq_);
    }

    void OnConnectionChange(PeerConnectionInterface::PeerConnectionState state) override {
        using State = PeerConnectionInterface::PeerConnectionState;
        if (std::getenv("SCREENSH_TRACE")) std::fprintf(stderr, "[Relay] PC state=%d seq=%u\n", static_cast<int>(state), seq_);
        if (closed_) return;
        if (state == State::kConnected) {
            disconnectGen_->fetch_add(1, std::memory_order_acq_rel);
            return;
        }
        if (state == State::kDisconnected) {
            const uint32_t gen = disconnectGen_->fetch_add(1, std::memory_order_acq_rel) + 1;
            auto genRef = disconnectGen_;
            auto failFn = onFail_;
            const uint32_t id = seq_;
            signaling_->PostDelayedTask([genRef, failFn, id, gen]() {
                if (genRef->load(std::memory_order_acquire) == gen) {
                    failFn(id, "分流媒体连接恢复超时");
                }
            }, TimeDelta::Seconds(5));
            return;
        }
        if (state == State::kFailed || state == State::kClosed) {
            disconnectGen_->store(0, std::memory_order_release);
            onFail_(seq_, "分流媒体连接已中断");
        }
    }

    void stop() {
        if (closed_) return;
        closed_ = true;
        disconnectGen_->store(0, std::memory_order_release);
        bridge_.deactivateVideo(seq_);
        bridge_.clearAudio(seq_);
        if (pc) pc->Close();
        pc = nullptr;
        videoSource = nullptr;
    }

    scoped_refptr<PeerConnectionInterface> pc;
    scoped_refptr<RelayVideoTrackSource> videoSource;

private:
    uint32_t seq_;
    OutputPipe& output_;
    RelayBridge& bridge_;
    Thread* signaling_;
    const bool loopback_;
    std::function<void(uint32_t, std::string)> onFail_;
    std::shared_ptr<std::atomic<uint32_t>> disconnectGen_;
    bool sentOffer_ = false;
    bool closed_ = false;
};

class Receiver : public PeerConnectionObserver, public AudioTrackSinkInterface {
public:
    Receiver(OutputPipe& output, DecodeSession& session, RelayBridge& relay, Thread* signaling, bool loopback, bool hasAudio)
        : output(output), session(session), relay(relay), signaling(signaling), loopback(loopback), hasAudio(hasAudio),
          upstreamAudioTransformer(make_ref_counted<UpstreamAudioTransformer>(relay)) {}

    void OnSignalingChange(PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(scoped_refptr<DataChannelInterface>) override {}
    void OnIceCandidate(const IceCandidate*) override {}
    void OnIceGatheringChange(PeerConnectionInterface::IceGatheringState state) override {
        if (state != PeerConnectionInterface::kIceGatheringComplete || sentAnswer) return;
        std::string answer;
        if (!pc->local_description() || !pc->local_description()->ToString(&answer)) {
            output.message(kError, "Unable to serialize local SDP");
            return;
        }
        if (loopback) answer = filterLoopbackSdp(std::move(answer));
        sentAnswer = true;
        output.message(kAnswer, answer);
    }

    void OnConnectionChange(PeerConnectionInterface::PeerConnectionState state) override {
        using State = PeerConnectionInterface::PeerConnectionState;
        if (state == State::kConnected) output.message(kConnectionState, "connected");
        if (state == State::kDisconnected) output.message(kConnectionState, "disconnected");
        if (state == State::kFailed) output.message(kConnectionState, "failed");
    }

    void OnTrack(scoped_refptr<RtpTransceiverInterface> transceiver) override {
        auto receiver = transceiver->receiver();
        auto track = receiver->track();
        if (track->kind() == MediaStreamTrackInterface::kAudioKind && !audio) {
            receiver->SetJitterBufferMinimumDelay(0.02);
            receiver->SetFrameTransformer(upstreamAudioTransformer);
            audio = static_cast<AudioTrackInterface*>(track.get());
            audio->AddSink(this);
        } else if (track->kind() == MediaStreamTrackInterface::kVideoKind) {
            receiver->SetJitterBufferMinimumDelay(0.0);
            video = static_cast<VideoTrackInterface*>(track.get());
        }
    }

    void OnData(const void* samples, int bits, int rate, size_t channels, size_t frames,
                std::optional<int64_t> absolute_capture_timestamp_ms) override {
        if (bits != 16 || rate != 48000 || !frames || frames > 480 || channels < 1 || channels > 2) return;
        float planar[960];
        const auto* pcm = static_cast<const int16_t*>(samples);
        for (size_t channel = 0; channel < channels; ++channel)
            for (size_t frame = 0; frame < frames; ++frame)
                planar[channel * frames + frame] = pcm[frame * channels + channel] / 32768.f;
        FrameHeader fh{output.epochMicros(TimeMillis()), static_cast<uint32_t>(frames * channels * sizeof(float)),
            0, static_cast<uint32_t>(frames), static_cast<uint32_t>(channels), 3, 0, 0};
        if (absolute_capture_timestamp_ms && *absolute_capture_timestamp_ms > 0) {
            fh.source_us = *absolute_capture_timestamp_ms * 1000;
        }
        output.frame(fh, planar);
    }

    void keyframe() { if (video) video->GetSource()->GenerateKeyFrame(); }
    void stats() {
        if (!pc) return;
        auto observer = make_ref_counted<Stats>(output, session);
        pc->GetStats(observer.get());
    }

    void failRelay(uint32_t seq, const std::string& message) {
        if (!relayPeer || relayPeer->seq() != seq) return;
        relayPeer->stop();
        relayPeer.reset();
        output.message(kRelayError, message, seq);
    }

    void stopRelay(uint32_t seq) {
        if (!relayPeer || (seq && relayPeer->seq() != seq)) return;
        relayPeer->stop();
        relayPeer.reset();
    }

    void startRelay(uint32_t seq, PeerConnectionFactoryInterface* factory) {
        stopRelay(0);
        if (!pc || !factory) {
            output.message(kRelayError, "当前观看无法分流", seq);
            return;
        }
        auto postFail = [this](uint32_t id, std::string msg) {
            signaling->PostTask([this, id, msg = std::move(msg)]() { failRelay(id, msg); });
        };
        auto peer = std::make_unique<RelayPeer>(seq, output, relay, signaling, loopback, postFail);
        PeerConnectionInterface::RTCConfiguration config;
        config.bundle_policy = PeerConnectionInterface::kBundlePolicyMaxBundle;
        config.tcp_candidate_policy = PeerConnectionInterface::kTcpCandidatePolicyDisabled;
        auto result = factory->CreatePeerConnectionOrError(config, PeerConnectionDependencies(peer.get()));
        if (!result.ok()) {
            output.message(kRelayError, result.error().message(), seq);
            return;
        }
        peer->pc = result.MoveValue();
        BitrateSettings br;
        br.min_bitrate_bps = 1000000;
        br.start_bitrate_bps = 12000000;
        br.max_bitrate_bps = 50000000;
        peer->pc->SetBitrate(br);
        peer->videoSource = make_ref_counted<RelayVideoTrackSource>();
        auto videoTrack = factory->CreateVideoTrack(peer->videoSource, "relay-video");
        RtpTransceiverInit videoInit;
        videoInit.direction = RtpTransceiverDirection::kSendOnly;
        auto videoTx = peer->pc->AddTransceiver(videoTrack, videoInit);
        if (!videoTx.ok()) {
            peer->stop();
            output.message(kRelayError, videoTx.error().message(), seq);
            return;
        }
        if (hasAudio) {
            relay.setAudioTarget(seq, -1);
            auto audioSource = factory->CreateAudioSource(AudioOptions());
            auto audioTrack = factory->CreateAudioTrack("relay-audio", audioSource.get());
            RtpTransceiverInit audioInit;
            audioInit.direction = RtpTransceiverDirection::kSendOnly;
            auto audioTx = peer->pc->AddTransceiver(audioTrack, audioInit);
            if (!audioTx.ok()) {
                peer->stop();
                output.message(kRelayError, audioTx.error().message(), seq);
                return;
            }
            audioTx.value()->sender()->SetFrameTransformer(
                make_ref_counted<DownstreamAudioTransformer>(relay, seq));
        }
        relayPeer = std::move(peer);
        auto observer = make_ref_counted<RelayCreateOffer>(relayPeer->pc,
            [postFail, seq](std::string msg) { postFail(seq, std::move(msg)); });
        relayPeer->pc->CreateOffer(observer.get(), {});
    }

    void answerRelay(uint32_t seq, const std::string& sdp) {
        if (!relayPeer || relayPeer->seq() != seq || !relayPeer->pc) return;
        SdpParseError parseError;
        auto answer = CreateSessionDescription(SdpType::kAnswer, sdp, &parseError);
        if (!answer) {
            failRelay(seq, parseError.description);
            return;
        }
        const int opusPt = hasAudio ? parseOpusPayloadType(sdp) : -1;
        auto peer = relayPeer.get();
        auto source = peer->videoSource;
        peer->pc->SetRemoteDescription(std::move(answer), make_ref_counted<RelaySetDesc>(
            [this, seq](std::string msg) {
                signaling->PostTask([this, seq, msg = std::move(msg)]() { failRelay(seq, msg); });
            },
            [this, seq, source, opusPt]() {
                if (!relayPeer || relayPeer->seq() != seq) return;
                if (std::getenv("SCREENSH_TRACE")) std::fprintf(stderr, "[Relay] SetRemoteDescription OK seq=%u\n", seq);
                if (hasAudio && opusPt >= 0) relay.setAudioTarget(seq, opusPt);
                relay.activateVideo(seq, source);
                keyframe();
            }));
    }

    void stop() {
        stopRelay(0);
        if (audio) audio->RemoveSink(this);
        audio = nullptr;
        video = nullptr;
        if (pc) pc->Close();
        pc = nullptr;
    }

    scoped_refptr<PeerConnectionInterface> pc;

private:
    OutputPipe& output;
    DecodeSession& session;
    RelayBridge& relay;
    Thread* signaling;
    const bool loopback;
    const bool hasAudio;
    bool sentAnswer = false;
    scoped_refptr<UpstreamAudioTransformer> upstreamAudioTransformer;
    scoped_refptr<AudioTrackInterface> audio;
    scoped_refptr<VideoTrackInterface> video;
    std::unique_ptr<RelayPeer> relayPeer;
};

class SetAnswer : public SetLocalDescriptionObserverInterface {
public:
    explicit SetAnswer(OutputPipe& output) : output(output) {}
    void OnSetLocalDescriptionComplete(RTCError error) override {
        if (!error.ok()) output.message(kError, error.message());
    }
private:
    OutputPipe& output;
};

class CreateAnswer : public CreateSessionDescriptionObserver {
public:
    CreateAnswer(Receiver& receiver, OutputPipe& output) : receiver(receiver), output(output) {}
    void OnSuccess(SessionDescriptionInterface* description) override {
        std::unique_ptr<SessionDescriptionInterface> answer(description);
        if (receiver.pc) receiver.pc->SetLocalDescription(std::move(answer), make_ref_counted<SetAnswer>(output));
    }
    void OnFailure(RTCError error) override { output.message(kError, error.message()); }
private:
    Receiver& receiver;
    OutputPipe& output;
};

class SetOffer : public SetRemoteDescriptionObserverInterface {
public:
    SetOffer(Receiver& receiver, OutputPipe& output) : receiver(receiver), output(output) {}
    void OnSetRemoteDescriptionComplete(RTCError error) override {
        if (!error.ok()) {
            output.message(kError, error.message());
        } else if (receiver.pc) {
            auto observer = make_ref_counted<CreateAnswer>(receiver, output);
            receiver.pc->CreateAnswer(observer.get(), {});
        }
    }
private:
    Receiver& receiver;
    OutputPipe& output;
};

struct StereoOpusDecoder {
    using Config = AudioDecoderOpus::Config;
    static std::optional<Config> SdpToConfig(const SdpAudioFormat& format) {
        auto config = AudioDecoderOpus::SdpToConfig(format);
        if (config && !config->num_channels.has_value()) config->num_channels = 2;
        return config;
    }
    static void AppendSupportedDecoders(std::vector<AudioCodecSpec>* specs) {
        AudioCodecInfo info{48000, 2, 128000, 6000, 510000};
        info.allow_comfort_noise = false;
        info.supports_network_adaption = true;
        specs->push_back({SdpAudioFormat("opus", 48000, 2,
            {{"minptime", "10"}, {"useinbandfec", "1"}, {"stereo", "1"}, {"sprop-stereo", "1"}}), info});
    }
    static std::unique_ptr<AudioDecoder> MakeAudioDecoder(const Environment& env, Config config) {
        return AudioDecoderOpus::MakeAudioDecoder(env, config);
    }
    static std::unique_ptr<AudioDecoder> MakeAudioDecoder(
        const Environment& env, Config config, std::optional<AudioCodecPairId>) {
        return AudioDecoderOpus::MakeAudioDecoder(env, config);
    }
};

struct StereoOpusEncoder {
    using Config = AudioEncoderOpus::Config;
    static std::optional<Config> SdpToConfig(const SdpAudioFormat& format) {
        auto config = AudioEncoderOpus::SdpToConfig(format);
        if (config) {
            config->num_channels = 2;
            config->fec_enabled = true;
        }
        return config;
    }
    static void AppendSupportedEncoders(std::vector<AudioCodecSpec>* specs) {
        AudioEncoderOpus::AppendSupportedEncoders(specs);
        for (auto& spec : *specs) {
            spec.format.parameters["stereo"] = "1";
            spec.format.parameters["sprop-stereo"] = "1";
            spec.format.parameters["useinbandfec"] = "1";
            spec.info.num_channels = 2;
        }
    }
    static AudioCodecInfo QueryAudioEncoder(const Config& config) {
        return AudioEncoderOpus::QueryAudioEncoder(config);
    }
    static std::unique_ptr<AudioEncoder> MakeAudioEncoder(
        const Environment& env, const Config& config, const AudioEncoderFactory::Options& options) {
        return AudioEncoderOpus::MakeAudioEncoder(env, config, options);
    }
};

class AudioRingBuffer {
public:
    static constexpr size_t kChannels = 2;
    static constexpr size_t kSampleRate = 48000;
    static constexpr size_t kCapacityFrames = 9600; // 200ms @ 48kHz
    static constexpr size_t kPrimeFrames = 1440;    // 30ms @ 48kHz
    static constexpr size_t kFadeFrames = 96;       // 2ms @ 48kHz
    static constexpr size_t kMaxAheadFrames = 3840; // 80ms @ 48kHz
    static constexpr size_t kTrimKeepFrames = 1680; // 35ms @ 48kHz
    // The playout target grows after each underrun and shrinks back once playback has been steady.
    // Latency matters more than the last glitch, so it never exceeds 80ms.
    static constexpr size_t kMaxPrimeFrames = 3840;   // 80ms @ 48kHz
    static constexpr size_t kPrimeGrowFrames = 480;   // 10ms per underrun
    static constexpr size_t kPrimeShrinkFrames = 240; // 5ms per step
    static constexpr int64_t kSteadyBeforeShrinkMs = 10000;
    static constexpr int64_t kShrinkIntervalMs = 2000;

    AudioRingBuffer() : buf_(kCapacityFrames * kChannels, 0.0f) {}

    void setStartupDropUntilMs(int64_t untilMs) {
        std::lock_guard lock(mu_);
        startupDropUntilMs_ = untilMs;
    }

    void reset(int64_t dropUntilMs = 0) {
        std::lock_guard lock(mu_);
        readPos_ = 0;
        writePos_ = 0;
        countFrames_ = 0;
        priming_ = true;
        primeFrames_ = kPrimeFrames;
        lastUnderrunMs_ = 0;
        lastShrinkMs_ = 0;
        shrinkRemaining_ = shrinkPhase_ = 0;
        fadeInRemaining_ = 0;
        crossfadeRemaining_ = 0;
        crossfadeOffset_ = 0;
        startupDropUntilMs_ = dropUntilMs;
    }

    void setGain(float gain) {
        targetGain_.store(std::clamp(gain, 0.0f, 1.0f), std::memory_order_relaxed);
    }

    size_t queuedFrames() const {
        std::lock_guard lock(mu_);
        return countFrames_;
    }

    size_t targetFrames() const {
        std::lock_guard lock(mu_);
        return primeFrames_;
    }

    void push(const float* interleaved, size_t frames, int64_t nowMs) {
        if (!interleaved || frames == 0) return;
        std::lock_guard lock(mu_);
        if (startupDropUntilMs_ > 0) {
            if (nowMs < startupDropUntilMs_) return;
            startupDropUntilMs_ = 0;
        }
        if (frames >= kCapacityFrames) {
            interleaved += (frames - kCapacityFrames) * kChannels;
            frames = kCapacityFrames;
        }
        if (countFrames_ + frames > kCapacityFrames) {
            const size_t overflow = (countFrames_ + frames) - kCapacityFrames;
            readPos_ = (readPos_ + overflow) % kCapacityFrames;
            countFrames_ -= overflow;
            discardedFrames_.fetch_add(overflow, std::memory_order_relaxed);
        }
        for (size_t i = 0; i < frames; ++i) {
            const size_t idx = writePos_ * kChannels;
            buf_[idx] = std::clamp(interleaved[i * kChannels], -1.0f, 1.0f);
            buf_[idx + 1] = std::clamp(interleaved[i * kChannels + 1], -1.0f, 1.0f);
            writePos_ = (writePos_ + 1) % kCapacityFrames;
        }
        countFrames_ += frames;

        if (countFrames_ > primeFrames_ + (kMaxAheadFrames - kPrimeFrames)) {
            const size_t drop = countFrames_ - (primeFrames_ + (kTrimKeepFrames - kPrimeFrames));
            const size_t oldCount = std::min(kFadeFrames, drop);
            for (size_t i = 0; i < oldCount; ++i) {
                const size_t pos = ((readPos_ + i) % kCapacityFrames) * kChannels;
                crossfadeOld_[i * kChannels] = buf_[pos];
                crossfadeOld_[i * kChannels + 1] = buf_[pos + 1];
            }
            readPos_ = (readPos_ + drop) % kCapacityFrames;
            countFrames_ -= drop;
            discardedFrames_.fetch_add(drop, std::memory_order_relaxed);
            shrinkRemaining_ = shrinkPhase_ = 0;
            crossfadeTotal_ = oldCount;
            crossfadeRemaining_ = oldCount;
            crossfadeOffset_ = 0;
        }
    }

    size_t pop(float* outInterleaved, size_t frames, int64_t nowMs = TimeMillis()) {
        if (!outInterleaved || frames == 0) return 0;
        std::lock_guard lock(mu_);
        const float target = targetGain_.load(std::memory_order_relaxed);
        constexpr float kGainStep = 1.0f / static_cast<float>(kFadeFrames);

        if (priming_) {
            if (countFrames_ < primeFrames_) {
                std::fill_n(outInterleaved, frames * kChannels, 0.0f);
                currentGain_ = target;
                return 0;
            }
            priming_ = false;
            fadeInRemaining_ = kFadeFrames;
        }

        const size_t avail = std::min(frames, countFrames_);
        // Consume one extra stereo frame per 200 outputs (+0.5%), paying
        // back a 5ms target reduction in one second. Pause on low supply.
        constexpr size_t kPeriod = 200;
        size_t extra = countFrames_ > std::max(frames, primeFrames_)
            ? std::min(shrinkRemaining_, countFrames_ - std::max(frames, primeFrames_)) : 0;
        for (size_t i = 0; i < avail; ++i) {
            const size_t pos = readPos_ * kChannels;
            float l = buf_[pos];
            float r = buf_[pos + 1];
            readPos_ = (readPos_ + 1) % kCapacityFrames;
            if (extra || (shrinkPhase_ && i + 1 < countFrames_)) {
                const float alpha = static_cast<float>(shrinkPhase_) / kPeriod;
                l += (buf_[readPos_ * kChannels] - l) * alpha;
                r += (buf_[readPos_ * kChannels + 1] - r) * alpha;
                if (extra && ++shrinkPhase_ == kPeriod) {
                    shrinkPhase_ = 0;
                    readPos_ = (readPos_ + 1) % kCapacityFrames;
                    --countFrames_;
                    --shrinkRemaining_;
                    --extra;
                }
            }

            if (crossfadeRemaining_ > 0) {
                const float alpha = static_cast<float>(crossfadeOffset_ + 1) / static_cast<float>(crossfadeTotal_ + 1);
                l = crossfadeOld_[crossfadeOffset_ * kChannels] * (1.0f - alpha) + l * alpha;
                r = crossfadeOld_[crossfadeOffset_ * kChannels + 1] * (1.0f - alpha) + r * alpha;
                ++crossfadeOffset_;
                --crossfadeRemaining_;
            }
            if (fadeInRemaining_ > 0) {
                const float fadeIn = static_cast<float>(kFadeFrames - fadeInRemaining_ + 1) / static_cast<float>(kFadeFrames);
                l *= fadeIn;
                r *= fadeIn;
                --fadeInRemaining_;
            }

            if (std::abs(target - currentGain_) <= kGainStep) {
                currentGain_ = target;
            } else {
                currentGain_ += (target > currentGain_) ? kGainStep : -kGainStep;
            }
            outInterleaved[i * kChannels] = l * currentGain_;
            outInterleaved[i * kChannels + 1] = r * currentGain_;
        }
        countFrames_ -= avail;

        if (avail < frames) {
            if (avail > 0) {
                const size_t tail = std::min(avail, kFadeFrames);
                for (size_t i = 0; i < tail; ++i) {
                    const float fadeOut = static_cast<float>(tail - 1 - i) / static_cast<float>(tail);
                    const size_t outIdx = (avail - tail + i) * kChannels;
                    outInterleaved[outIdx] *= fadeOut;
                    outInterleaved[outIdx + 1] *= fadeOut;
                }
            }
            std::fill_n(outInterleaved + avail * kChannels, (frames - avail) * kChannels, 0.0f);
            priming_ = true;
            crossfadeRemaining_ = 0;
            underruns_.fetch_add(1, std::memory_order_relaxed);
            primeFrames_ = std::min(kMaxPrimeFrames, primeFrames_ + kPrimeGrowFrames);
            shrinkRemaining_ = shrinkPhase_ = 0;
            lastUnderrunMs_ = nowMs;
        } else if (primeFrames_ > kPrimeFrames) {
            if (nowMs - lastUnderrunMs_ >= kSteadyBeforeShrinkMs && nowMs - lastShrinkMs_ >= kShrinkIntervalMs) {
                shrinkRemaining_ += kPrimeShrinkFrames;
                primeFrames_ = std::max(kPrimeFrames, primeFrames_ - kPrimeShrinkFrames);
                lastShrinkMs_ = nowMs;
            }
        }
        return avail;
    }

    // Audible glitches: the device ran dry, or queued audio was discarded to bound latency.
    uint64_t underruns() const { return underruns_.load(std::memory_order_relaxed); }
    uint64_t discardedFrames() const { return discardedFrames_.load(std::memory_order_relaxed); }

private:
    std::atomic<uint64_t> underruns_{0};
    std::atomic<uint64_t> discardedFrames_{0};
    size_t primeFrames_ = kPrimeFrames;
    int64_t lastUnderrunMs_ = 0;
    int64_t lastShrinkMs_ = 0;
    size_t shrinkRemaining_ = 0;
    size_t shrinkPhase_ = 0;
    mutable std::mutex mu_;
    std::vector<float> buf_;
    size_t readPos_ = 0;
    size_t writePos_ = 0;
    size_t countFrames_ = 0;
    bool priming_ = true;
    size_t fadeInRemaining_ = 0;
    size_t crossfadeRemaining_ = 0;
    size_t crossfadeTotal_ = kFadeFrames;
    size_t crossfadeOffset_ = 0;
    float crossfadeOld_[kFadeFrames * kChannels]{};
    float currentGain_ = 1.0f;
    std::atomic<float> targetGain_{1.0f};
    int64_t startupDropUntilMs_ = 0;
};

class AvrtTaskGuard {
public:
    explicit AvrtTaskGuard(const wchar_t* taskName) {
        dll_ = LoadLibraryW(L"avrt.dll");
        if (!dll_) return;
        auto setChars = reinterpret_cast<HANDLE(WINAPI*)(LPCWSTR, LPDWORD)>(
            GetProcAddress(dll_, "AvSetMmThreadCharacteristicsW"));
        revertFn_ = reinterpret_cast<BOOL(WINAPI*)(HANDLE)>(
            GetProcAddress(dll_, "AvRevertMmThreadCharacteristics"));
        if (setChars) {
            DWORD taskIndex = 0;
            handle_ = setChars(taskName, &taskIndex);
        }
    }
    ~AvrtTaskGuard() {
        if (handle_ && revertFn_) revertFn_(handle_);
        if (dll_) FreeLibrary(dll_);
    }
    AvrtTaskGuard(const AvrtTaskGuard&) = delete;
    AvrtTaskGuard& operator=(const AvrtTaskGuard&) = delete;

private:
    HMODULE dll_ = nullptr;
    HANDLE handle_ = nullptr;
    BOOL(WINAPI* revertFn_)(HANDLE) = nullptr;
};

class NativeWasapiRenderer {
public:
    NativeWasapiRenderer() = default;
    ~NativeWasapiRenderer() { stop(); }
    NativeWasapiRenderer(const NativeWasapiRenderer&) = delete;
    NativeWasapiRenderer& operator=(const NativeWasapiRenderer&) = delete;

    bool start() {
        stop();
        stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!stopEvent_) return false;
        ring_.reset(TimeMillis() + 300);
        running_ = true;
        {
            std::lock_guard lock(initMu_);
            initDone_ = false;
            initOk_ = false;
        }
        thread_ = std::thread([this] { renderLoop(); });
        std::unique_lock lock(initMu_);
        initCv_.wait(lock, [this] { return initDone_; });
        if (!initOk_) {
            lock.unlock();
            stop();
            return false;
        }
        return true;
    }

    void stop() {
        running_ = false;
        if (stopEvent_) SetEvent(stopEvent_);
        if (thread_.joinable()) thread_.join();
        if (stopEvent_) {
            CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
        }
    }

    void push(const float* interleaved, int frames) {
        if (frames <= 0) return;
        ring_.push(interleaved, static_cast<size_t>(frames), TimeMillis());
    }

    void setGain(float gain) {
        ring_.setGain(gain);
    }

    // Frames of decoded audio written to the device, and the loudest output sample since the last call.
    uint64_t renderedFrames() const { return renderedFrames_.load(std::memory_order_relaxed); }
    uint64_t underruns() const { return ring_.underruns(); }
    uint64_t discardedFrames() const { return ring_.discardedFrames(); }
    size_t queuedFrames() const { return ring_.queuedFrames(); }
    size_t targetFrames() const { return ring_.targetFrames(); }
    float takePeak() {
        uint32_t bits = peakBits_.exchange(0, std::memory_order_relaxed);
        float peak;
        std::memcpy(&peak, &bits, sizeof(peak));
        return peak;
    }

private:
    std::atomic<uint64_t> renderedFrames_{0};
    std::atomic<uint32_t> peakBits_{0};
    void recordOutput(const float* samples, size_t frames) {
        if (!frames) return;
        renderedFrames_.fetch_add(frames, std::memory_order_relaxed);
        float peak = 0.0f;
        for (size_t i = 0; i < frames * 2; ++i) peak = std::max(peak, std::fabs(samples[i]));
        uint32_t bits;
        std::memcpy(&bits, &peak, sizeof(bits));
        uint32_t previous = peakBits_.load(std::memory_order_relaxed);
        // Non-negative floats order the same as their bit patterns.
        while (bits > previous && !peakBits_.compare_exchange_weak(previous, bits, std::memory_order_relaxed)) {}
    }

    template <typename T>
    static void safeRelease(T*& ptr) {
        if (ptr) {
            ptr->Release();
            ptr = nullptr;
        }
    }

    static std::wstring queryDefaultDeviceId(IMMDeviceEnumerator* enumerator) {
        if (!enumerator) return {};
        IMMDevice* dev = nullptr;
        if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &dev)) || !dev) return {};
        LPWSTR idStr = nullptr;
        std::wstring result;
        if (SUCCEEDED(dev->GetId(&idStr)) && idStr) {
            result = idStr;
            CoTaskMemFree(idStr);
        }
        dev->Release();
        return result;
    }

    bool openDevice(IMMDeviceEnumerator* enumerator,
                    IAudioClient*& audioClient,
                    IAudioRenderClient*& renderClient,
                    HANDLE& audioEvent,
                    UINT32& bufferFrames,
                    bool& isFloat,
                    std::wstring& deviceId) {
        safeRelease(renderClient);
        safeRelease(audioClient);
        if (audioEvent) {
            CloseHandle(audioEvent);
            audioEvent = nullptr;
        }
        deviceId.clear();

        IMMDevice* dev = nullptr;
        if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &dev)) || !dev) return false;
        LPWSTR idStr = nullptr;
        if (SUCCEEDED(dev->GetId(&idStr)) && idStr) {
            deviceId = idStr;
            CoTaskMemFree(idStr);
        }

        HRESULT hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                                   reinterpret_cast<void**>(&audioClient));
        dev->Release();
        if (FAILED(hr) || !audioClient) return false;

        DWORD channelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
        WAVEFORMATEX* mixFormat = nullptr;
        if (SUCCEEDED(audioClient->GetMixFormat(&mixFormat)) && mixFormat) {
            if (mixFormat->nChannels == 2 && mixFormat->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
                const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(mixFormat);
                if (ext->dwChannelMask != 0) channelMask = ext->dwChannelMask;
            }
            CoTaskMemFree(mixFormat);
        }

        constexpr DWORD kStreamFlags =
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY |
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK;

        WAVEFORMATEXTENSIBLE wf{};
        wf.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
        wf.Format.nChannels = static_cast<WORD>(AudioRingBuffer::kChannels);
        wf.Format.nSamplesPerSec = static_cast<DWORD>(AudioRingBuffer::kSampleRate);
        wf.Format.wBitsPerSample = 32;
        wf.Format.nBlockAlign = 8;
        wf.Format.nAvgBytesPerSec = static_cast<DWORD>(AudioRingBuffer::kSampleRate * 8);
        wf.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
        wf.Samples.wValidBitsPerSample = 32;
        wf.dwChannelMask = channelMask;
        wf.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

        isFloat = true;
        hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, kStreamFlags, 0, 0, &wf.Format, nullptr);
        if (FAILED(hr)) {
            wf.Format.wBitsPerSample = 16;
            wf.Format.nBlockAlign = 4;
            wf.Format.nAvgBytesPerSec = static_cast<DWORD>(AudioRingBuffer::kSampleRate * 4);
            wf.Samples.wValidBitsPerSample = 16;
            wf.SubFormat = KSDATAFORMAT_SUBTYPE_PCM;
            isFloat = false;
            hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, kStreamFlags, 0, 0, &wf.Format, nullptr);
        }
        if (FAILED(hr)) {
            safeRelease(audioClient);
            return false;
        }

        audioEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!audioEvent || FAILED(audioClient->SetEventHandle(audioEvent))) {
            if (audioEvent) {
                CloseHandle(audioEvent);
                audioEvent = nullptr;
            }
            safeRelease(audioClient);
            return false;
        }

        if (FAILED(audioClient->GetBufferSize(&bufferFrames)) || bufferFrames == 0) {
            CloseHandle(audioEvent);
            audioEvent = nullptr;
            safeRelease(audioClient);
            return false;
        }

        if (FAILED(audioClient->GetService(__uuidof(IAudioRenderClient),
                                           reinterpret_cast<void**>(&renderClient))) || !renderClient) {
            CloseHandle(audioEvent);
            audioEvent = nullptr;
            safeRelease(audioClient);
            return false;
        }

        BYTE* data = nullptr;
        if (SUCCEEDED(renderClient->GetBuffer(bufferFrames, &data)) && data) {
            const size_t bytes = static_cast<size_t>(bufferFrames) * 2 * (isFloat ? sizeof(float) : sizeof(int16_t));
            std::memset(data, 0, bytes);
            renderClient->ReleaseBuffer(bufferFrames, AUDCLNT_BUFFERFLAGS_SILENT);
        }

        if (FAILED(audioClient->Start())) {
            safeRelease(renderClient);
            CloseHandle(audioEvent);
            audioEvent = nullptr;
            safeRelease(audioClient);
            return false;
        }
        return true;
    }

    void renderLoop() {
        const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const bool comInit = SUCCEEDED(comHr);
        AvrtTaskGuard mmcss(L"Pro Audio");

        IMMDeviceEnumerator* enumerator = nullptr;
        HRESULT enumHr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                          __uuidof(IMMDeviceEnumerator),
                                          reinterpret_cast<void**>(&enumerator));
        IAudioClient* audioClient = nullptr;
        IAudioRenderClient* renderClient = nullptr;
        HANDLE audioEvent = nullptr;
        UINT32 bufferFrames = 0;
        bool isFloat = true;
        std::wstring deviceId;

        const bool opened = SUCCEEDED(enumHr) && enumerator &&
            openDevice(enumerator, audioClient, renderClient, audioEvent, bufferFrames, isFloat, deviceId);
        {
            std::lock_guard lock(initMu_);
            initOk_ = opened;
            initDone_ = true;
        }
        initCv_.notify_all();

        if (opened) {
            std::vector<float> scratch;
            int64_t lastDeviceCheckMs = TimeMillis();
            while (running_) {
                HANDLE handles[2] = { stopEvent_, audioEvent };
                const DWORD waitRes = WaitForMultipleObjects(audioEvent ? 2u : 1u, handles, FALSE, 100);
                if (!running_ || waitRes == WAIT_OBJECT_0) break;

                const int64_t nowMs = TimeMillis();
                bool needReconnect = false;
                if (!audioClient || !renderClient) {
                    needReconnect = true;
                } else if (nowMs - lastDeviceCheckMs >= 500) {
                    lastDeviceCheckMs = nowMs;
                    const std::wstring latestId = queryDefaultDeviceId(enumerator);
                    if (!latestId.empty() && latestId != deviceId) {
                        needReconnect = true;
                    }
                }

                if (needReconnect) {
                    if (audioClient) audioClient->Stop();
                    if (!openDevice(enumerator, audioClient, renderClient, audioEvent, bufferFrames, isFloat, deviceId)) {
                        Sleep(50);
                    }
                    continue;
                }

                UINT32 padding = 0;
                HRESULT hr = audioClient->GetCurrentPadding(&padding);
                if (FAILED(hr) || padding > bufferFrames) {
                    audioClient->Stop();
                    safeRelease(renderClient);
                    safeRelease(audioClient);
                    continue;
                }

                const UINT32 framesAvail = bufferFrames - padding;
                if (framesAvail == 0) continue;

                BYTE* data = nullptr;
                hr = renderClient->GetBuffer(framesAvail, &data);
                if (FAILED(hr) || !data) {
                    if (hr == AUDCLNT_E_DEVICE_INVALIDATED) {
                        audioClient->Stop();
                        safeRelease(renderClient);
                        safeRelease(audioClient);
                    }
                    continue;
                }

                if (isFloat) {
                    const size_t played = ring_.pop(reinterpret_cast<float*>(data), framesAvail);
                    recordOutput(reinterpret_cast<const float*>(data), played);
                } else {
                    const size_t samples = static_cast<size_t>(framesAvail) * 2;
                    if (scratch.size() < samples) scratch.resize(samples);
                    const size_t played = ring_.pop(scratch.data(), framesAvail);
                    recordOutput(scratch.data(), played);
                    auto* pcm = reinterpret_cast<int16_t*>(data);
                    for (size_t i = 0; i < samples; ++i) {
                        const float clamped = std::clamp(scratch[i], -1.0f, 1.0f);
                        pcm[i] = static_cast<int16_t>(std::lrintf(clamped * 32767.0f));
                    }
                }
                renderClient->ReleaseBuffer(framesAvail, 0);
            }
        }

        if (audioClient) audioClient->Stop();
        safeRelease(renderClient);
        safeRelease(audioClient);
        if (audioEvent) CloseHandle(audioEvent);
        safeRelease(enumerator);
        if (comInit) CoUninitialize();
    }

    AudioRingBuffer ring_;
    HANDLE stopEvent_ = nullptr;
    std::thread thread_;
    std::atomic<bool> running_{false};
    std::mutex initMu_;
    std::condition_variable initCv_;
    bool initDone_ = false;
    bool initOk_ = false;
};

// --- Direct UDP + Reed-Solomon FEC Receiver (Sunshine-style zero-congestion-throttle playback) ---
int runUdpFecReceiver(const screensh_udpfec::SdpUdpFecInfo& info,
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
} // namespace

static int runUdpFecSelfTest() {
    // 1. Multi-block RS-FEC recovery for >280KB frame (400KB)
    {
        std::vector<uint8_t> src(400 * 1024);
        for (size_t i = 0; i < src.size(); ++i) src[i] = static_cast<uint8_t>((i * 131 + 17) & 0xFF);
        uint16_t k = 0, m = 0;
        size_t shardSize = 0;
        if (!screensh_udpfec::computeVideoFecLayout(src.size(), 20, k, m, shardSize) || k <= 200 || m == 0) return 10;
        const auto blocks = screensh_udpfec::computeFecBlocks(k, m);
        if (blocks.size() < 2) return 11;
        std::vector<std::vector<uint8_t>> shards(k + m);
        for (uint16_t i = 0; i < k; ++i) {
            shards[i].assign(shardSize, 0);
            const size_t off = static_cast<size_t>(i) * shardSize;
            if (off < src.size()) std::memcpy(shards[i].data(), src.data() + off, std::min(shardSize, src.size() - off));
        }
        for (const auto& blk : blocks) {
            std::vector<const uint8_t*> ptrs(blk.dataCount);
            for (uint16_t i = 0; i < blk.dataCount; ++i) ptrs[i] = shards[blk.dataStart + i].data();
            std::vector<std::vector<uint8_t>> parity;
            if (!screensh_udpfec::rsEncode(ptrs, parity, shardSize, blk.parityCount)) return 12;
            for (uint16_t i = 0; i < blk.parityCount; ++i) shards[blk.parityStart + i] = std::move(parity[i]);
        }
        screensh_udpfec::VideoFrameReassembler rx;
        screensh_udpfec::VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false, completed = false;
        for (uint16_t idx = 0; idx < k + m; ++idx) {
            // Drop shard 5 and shard 205 (one per block) to exercise multi-block recovery.
            if (idx == 5 || idx == 205) continue;
            screensh_udpfec::PacketHeader h{};
            h.magic = screensh_udpfec::kMagic;
            h.type = screensh_udpfec::kPktVideoShard;
            h.flags = screensh_udpfec::kFlagKeyFrame;
            h.shardIdx = idx;
            h.dataShards = k;
            h.parityShards = m;
            h.frameId = 1;
            h.frameSize = static_cast<uint32_t>(src.size());
            if (rx.pushShard(h, shards[idx].data(), shards[idx].size(), 100, out, needIdr)) completed = true;
        }
        if (!completed || !out.recoveredByFec || out.data != src) return 13;
        rx.expire(1000); // Missing shards count as lost only after the late-arrival window.
        const auto& stats = rx.stats();
        const auto feedback = stats.feedbackSince({}, 42500);
        if (stats.rawPacketsLost != 2 || stats.rawPacketsExpected != k || stats.packetsLost ||
            feedback.lossPermille != 2000 / k || feedback.framesRecovered != 1 ||
            feedback.framesDropped || feedback.rttMs != 43 || !feedback.hasSamples) return 21;
    }
    // 2. Huge frame (>960KB) un-FEC'd fallback must not be dropped
    {
        std::vector<uint8_t> huge(1200 * 1024, 0x5A);
        uint16_t k = 0, m = 0;
        size_t shardSize = 0;
        if (!screensh_udpfec::computeVideoFecLayout(huge.size(), 20, k, m, shardSize) || m != 0) return 14;
        screensh_udpfec::VideoFrameReassembler rx;
        screensh_udpfec::VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false, completed = false;
        for (uint16_t idx = 0; idx < k; ++idx) {
            const size_t off = static_cast<size_t>(idx) * shardSize;
            const size_t n = std::min(shardSize, huge.size() - off);
            screensh_udpfec::PacketHeader h{};
            h.magic = screensh_udpfec::kMagic;
            h.type = screensh_udpfec::kPktVideoShard;
            h.flags = screensh_udpfec::kFlagKeyFrame;
            h.shardIdx = idx;
            h.dataShards = k;
            h.parityShards = 0;
            h.frameId = 2;
            h.frameSize = static_cast<uint32_t>(huge.size());
            if (rx.pushShard(h, huge.data() + off, n, 200, out, needIdr)) completed = true;
        }
        if (!completed || out.data != huge) return 15;
    }
    // 3. Ordered audio jitter + FEC recovery + PLC
    {
        screensh_udpfec::AudioJitterFecQueue aq;
        std::vector<uint8_t> d0 = {10, 11, 12}, d1 = {20, 21, 22}, d2 = {30, 31, 32}, d3 = {40, 41, 42};
        std::vector<std::vector<uint8_t>> blk(4);
        const std::vector<uint8_t>* raw[4] = {&d0, &d1, &d2, &d3};
        std::vector<const uint8_t*> ptrs(4);
        for (int i = 0; i < 4; ++i) {
            blk[i].resize(2 + raw[i]->size());
            blk[i][0] = static_cast<uint8_t>(raw[i]->size());
            blk[i][1] = 0;
            std::memcpy(blk[i].data() + 2, raw[i]->data(), raw[i]->size());
            ptrs[i] = blk[i].data();
        }
        std::vector<std::vector<uint8_t>> parity;
        if (!screensh_udpfec::rsEncode(ptrs, parity, 5, 2)) return 16;
        std::vector<uint8_t> played;
        std::vector<uint64_t> playedTs;
        int plcCount = 0;
        auto onPkt = [&](const uint8_t* p, size_t len, uint64_t tsUs) {
            if (len > 0) { played.push_back(p[0]); playedTs.push_back(tsUs); }
        };
        auto onPlc = [&](uint64_t) { ++plcCount; };
        // Establish baseline at seq 0, then lose seq 1 while seq 2 and 3 arrive: must NOT emit 2,3 before seq 1 recovers.
        aq.pushData(0, d0.data(), d0.size(), 5, 100000);
        aq.drainWithTimestamp(5, onPkt, onPlc);
        if (played != std::vector<uint8_t>{10} || plcCount != 0) return 17;
        aq.pushData(2, d2.data(), d2.size(), 15, 120000);
        aq.pushData(3, d3.data(), d3.size(), 20, 130000);
        aq.drainWithTimestamp(20, onPkt, onPlc);
        if (played != std::vector<uint8_t>{10} || plcCount != 0) return 17;
        // Now FEC parity arrives -> recovers seq 1 -> emits 20, 30, 40 in exact order with estimated ts!
        aq.pushFec(0, 4, parity[0].data(), parity[0].size(), 25);
        aq.drainWithTimestamp(25, onPkt, onPlc);
        if (played != std::vector<uint8_t>{10, 20, 30, 40}) return 18;
        if (playedTs != std::vector<uint64_t>{100000, 110000, 120000, 130000}) return 18;
        // Missing seq 4 with seq 5 arriving -> PLC after 35ms timeout -> emits PLC then seq 5
        std::vector<uint8_t> d5 = {50, 51, 52};
        aq.pushData(5, d5.data(), d5.size(), 30, 150000);
        aq.drainWithTimestamp(30, onPkt, onPlc);
        if (plcCount != 0) return 19;
        aq.drainWithTimestamp(70, onPkt, onPlc);
        if (plcCount != 1 || played.back() != 50) return 20;
    }
    {
        using namespace screensh_udpfec;
        VideoFrameReassembler rx;
        VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false;
        const uint8_t data[4]{0, 1, 2, 3};
        screensh_udpfec::PacketHeader header{kMagic, 1, kPktVideoShard, kFlagHevc, 0, 2, 0, 1, 8, 1000};
        if (rx.pushShard(header, data, sizeof(data), 100, out, needIdr, 100000)) return 22;
        header.shardIdx = 1;
        if (!rx.pushShard(header, data, sizeof(data), 104, out, needIdr, 104000) ||
            !out.isHevc || rx.stats().jitterMs <= 0) return 23;
        const auto previous = rx.stats();
        header.shardIdx = 0;
        header.frameId = 3; // Frame 2 never arrived.
        header.timestampUs += 33000;
        if (rx.pushShard(header, data, sizeof(data), 133, out, needIdr, 133000) || !rx.expire(260)) return 24;
        if (rx.pushShard(header, data, sizeof(data), 270, out, needIdr, 270000) || rx.expire(500)) return 25;
        const auto feedback = rx.stats().feedbackSince(previous, -1);
        if (feedback.lossPermille != 500 || feedback.framesDropped != 2 ||
            !feedback.congested || feedback.rttMs != 0xffff) return 26;
        const auto hevc = parseSdpUdpFec(injectUdpFecIntoSdp("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
            123, 4321, false, true, true, true));
        if (!hevc.enabled || !hevc.isHevc || hevc.isAv1 || !hevc.hasAudio ||
            hevc.sessionId != 123 || std::string(hevc.rtpCodecName()) != "H265") return 27;
        int clean = 0, percent = kDefaultFecPercent;
        for (int i = 0; i < 4; ++i) percent = udpFecPercent(percent, 70, clean);
        if (percent != 40) return 28;
        for (int i = 0; i < 8; ++i) percent = udpFecPercent(percent, 30, clean);
        if (percent != 30) return 28;
        for (int i = 0; i < 19; ++i) percent = udpFecPercent(percent, 0, clean);
        if (percent != 10) return 29;
        if (udpFecPercent(percent, 0, clean) != 5) return 30;
        uint16_t k = 0, m = 0;
        size_t shardSize = 0;
        if (!computeVideoFecLayout(20, 5, k, m, shardSize) || k != 1 || m != 1) return 31;
    }
    // Parity completes a frame while its data shards are still in flight: late is not lost.
    {
        using namespace screensh_udpfec;
        constexpr uint16_t k = 4, m = 4;
        const std::vector<std::vector<uint8_t>> data(k, std::vector<uint8_t>(100, 7));
        std::vector<const uint8_t*> ptrs;
        for (const auto& shard : data) ptrs.push_back(shard.data());
        std::vector<std::vector<uint8_t>> parity;
        if (!rsEncode(ptrs, parity, 100, m)) return 35;
        VideoFrameReassembler::CompletedFrame out;
        bool needIdr = false;
        const auto push = [&](VideoFrameReassembler& rx, uint32_t frameId, int index, int64_t nowMs) {
            const auto idx = static_cast<uint16_t>(index);
            const screensh_udpfec::PacketHeader h{kMagic, 1, kPktVideoShard, 0, idx, k, m, frameId, k * 100u, 0};
            const auto& shard = idx < k ? data[idx] : parity[idx - k];
            return rx.pushShard(h, shard.data(), shard.size(), nowMs, out, needIdr);
        };
        // Lossless network, sender interleaving: 0 4 1 5 completes the frame, 2 and 3 follow.
        VideoFrameReassembler lossless;
        for (uint32_t id = 1; id <= 20; ++id) {
            const int64_t t = 1000 + id * 16;
            bool ready = false;
            for (const int idx : {0, 4, 1, 5}) ready = push(lossless, id, idx, t);
            if (!ready) return 36; // Delivery must not wait for the loss verdict.
            for (const int idx : {2, 6, 3, 7}) push(lossless, id, idx, t + 1);
        }
        lossless.expire(3000);
        if (lossless.stats().rawPacketsLost || lossless.stats().rawPacketsExpected != 20 * k) return 37;
        // Reordering: shard 2 of frame 1 lands after frame 2 is done; a duplicate must not hide the loss of 3.
        VideoFrameReassembler reordered;
        for (const int idx : {0, 4, 1, 5}) push(reordered, 1, idx, 1000);
        for (const int idx : {0, 1, 2, 3}) push(reordered, 2, idx, 1016);
        push(reordered, 1, 2, 1030);
        push(reordered, 1, 2, 1031);
        if (reordered.stats().rawPacketsLost) return 38;
        reordered.expire(1200);
        push(reordered, 1, 3, 1201); // Too late: the verdict stands.
        reordered.expire(3000);
        if (reordered.stats().rawPacketsLost != 1 || reordered.stats().rawPacketsExpected != 2 * k) return 39;

        // A large frame can take longer than the default deadline at a weak peer's pace.
        VideoFrameReassembler paced;
        const std::array<uint8_t, 1000> shard{};
        screensh_udpfec::PacketHeader h{kMagic, 1, kPktVideoShard, kFlagKeyFrame | kFlagPaced, 0, 24, 0, 1, 24000, 0};
        for (uint16_t i = 0; i < h.dataShards; ++i) {
            h.shardIdx = i;
            const bool ready = paced.pushShard(h, shard.data(), shard.size(), 1000 + i * 14, out, needIdr);
            if (needIdr || ready != (i + 1 == h.dataShards)) return 44;
        }
        h.frameId++;
        h.shardIdx = 0;
        paced.pushShard(h, shard.data(), shard.size(), 1500, out, needIdr);
        if (!paced.expire(1621)) return 45;
    }
    // Congestion control against a simulated bottleneck: 200 ms queue, 30 ms base RTT, smoothed RTT samples.
    {
        using namespace screensh_udpfec;
        struct Link {
            UdpCongestionControl control;
            double capacityKbps = 0, queueKbit = 0, rttMs = 30;
            double delivered = 0, dropped = 0;
            int64_t nowMs = 1000;
            int noise = 7;
            // The encoder wants demandKbps on the wire; the controller may hold it below that.
            void run(int ms, double demandKbps, int lossPermille = 0, int jitterMs = 0) {
                delivered = dropped = 0;
                for (int t = 0; t < ms; t += 200, nowMs += 200) {
                    const int cap = control.capKbps();
                    const double sent = cap ? std::min<double>(demandKbps, cap) : demandKbps;
                    queueKbit += sent * 0.2;
                    const double out = capacityKbps ? std::min(queueKbit, capacityKbps * 0.2) : queueKbit;
                    queueKbit -= out;
                    const double room = capacityKbps * 0.2;
                    const double over = capacityKbps ? std::max(0.0, queueKbit - room) : 0;
                    queueKbit -= over;
                    const double queueMs = capacityKbps ? queueKbit / capacityKbps * 1000 : 0;
                    rttMs += (30 + queueMs + (noise = noise * 31 % 101) * jitterMs / 100.0 - rttMs) / 4;
                    VideoFeedback feedback{};
                    feedback.hasSamples = 1;
                    feedback.lossPermille = static_cast<uint16_t>(std::min(1000.0, over / (sent * 0.2) * 1000 + lossPermille));
                    feedback.framesDropped = over > 0 ? 3 : 0;
                    feedback.rttMs = static_cast<uint16_t>(rttMs);
                    control.update(nowMs, feedback, static_cast<int>(sent), 3500);
                    delivered += out; dropped += over;
                }
                delivered *= 1000.0 / ms;
            }
        };
        for (const double capacity : {1400.0, 2450.0, 3850.0}) {
            Link link;
            link.run(4000, 4800);
            if (link.control.capKbps()) return 40; // Clear network: no limit.
            link.capacityKbps = capacity;
            link.run(2000, 4800); // Time to notice and drain.
            link.run(20000, 4800);
            if (link.dropped > 0) return 41;
            if (link.delivered < capacity * 0.8) return 42;
            // A pair of probes at the restricted rate cannot lift the limit.
            link.control.reportProbe(link.nowMs, static_cast<int>(capacity), 3500);
            link.control.reportProbe(link.nowMs + 500, static_cast<int>(capacity), 3500);
            if (!link.control.capKbps()) return 43;
            link.capacityKbps = 0;
            Link feedbackOnly = link;
            feedbackOnly.run(8000, 4800);
            if (feedbackOnly.control.capKbps()) return 43;
            for (int i = 0; i < 5 && link.control.capKbps(); ++i) {
                link.run(600, 4800);
                link.control.reportProbe(link.nowMs, 6000, 3500);
            }
            if (link.control.capKbps()) return 43; // Bandwidth is back: limit lifted.
        }
        // Random loss and jitter are not congestion.
        Link lossy;
        lossy.run(10000, 4800, 80);
        lossy.run(10000, 4800, 0, 120);
        lossy.run(10000, 4800, 80, 60);
        if (lossy.control.capKbps()) return 44;
        // An idle picture says nothing about the link, so the limit must not grow meanwhile.
        Link idle;
        idle.capacityKbps = 1400;
        idle.run(6000, 4800);
        const int held = idle.control.capKbps();
        idle.run(20000, 200);
        if (!held || idle.control.capKbps() > held) return 45;
    }
    {
        screensh_udpfec::AudioJitterFecQueue aq;
        const uint8_t data[3]{1, 2, 3};
        for (const uint32_t seq : {4u, 8u, 12u, 16u, 20u}) aq.pushData(seq, data, sizeof(data), 1);
        const uint8_t stale[3]{99, 0, 0};
        aq.pushData(4, stale, sizeof(stale), 2);
        aq.pushFec(4, 4, stale, sizeof(stale), 2);
        bool replayed = false;
        aq.drain(2, [&](const uint8_t* packet, size_t) { replayed |= packet[0] == stale[0]; }, [] {});
        if (replayed) return 34;
    }
    {
        // 4. NativeD3d11Presenter creation / tearing capability check / close
        NativeD3d11Presenter presenter;
        if (presenter.init(nullptr, 320, 180)) {
            (void)presenter.isTearingSupported();
            if (presenter.presentedCount() != 0) return 36;
            presenter.close();
        }
    }
    {
        // 5. 5ms (240 samples @ 48kHz) Opus + 4+2 RS-FEC decode + 18ms timeout PLC
        constexpr int kSamples5ms = static_cast<int>(screensh_udpfec::kAudioFrameSamples);
        int encErr = 0, decErr = 0;
        OpusEncoder* enc = opus_encoder_create(48000, 2, OPUS_APPLICATION_RESTRICTED_LOWDELAY, &encErr);
        OpusDecoder* dec = opus_decoder_create(48000, 2, &decErr);
        if (!enc || encErr != OPUS_OK || !dec || decErr != OPUS_OK) {
            if (enc) opus_encoder_destroy(enc);
            if (dec) opus_decoder_destroy(dec);
            return 37;
        }
        std::vector<std::vector<uint8_t>> opusPkts(4);
        std::vector<std::vector<uint8_t>> shards(4);
        std::vector<const uint8_t*> ptrs(4);
        size_t maxShardLen = 0;
        for (int i = 0; i < 4; ++i) {
            int16_t pcm[kSamples5ms * 2]{};
            for (int s = 0; s < kSamples5ms; ++s) {
                const int16_t val = static_cast<int16_t>(((i * kSamples5ms + s) * 197) % 8000);
                pcm[s * 2] = val;
                pcm[s * 2 + 1] = static_cast<int16_t>(-val);
            }
            uint8_t encoded[512]{};
            const int n = opus_encode(enc, pcm, kSamples5ms, encoded, sizeof(encoded));
            if (n <= 0) { opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 38; }
            opusPkts[i].assign(encoded, encoded + n);
            shards[i].resize(2 + static_cast<size_t>(n));
            shards[i][0] = static_cast<uint8_t>(n & 0xFF);
            shards[i][1] = static_cast<uint8_t>((n >> 8) & 0xFF);
            std::memcpy(shards[i].data() + 2, encoded, static_cast<size_t>(n));
            maxShardLen = std::max(maxShardLen, shards[i].size());
        }
        for (int i = 0; i < 4; ++i) {
            shards[i].resize(maxShardLen, 0);
            ptrs[i] = shards[i].data();
        }
        std::vector<std::vector<uint8_t>> parity;
        if (!screensh_udpfec::rsEncode(ptrs, parity, maxShardLen, 2)) {
            opus_encoder_destroy(enc);
            opus_decoder_destroy(dec);
            return 39;
        }
        screensh_udpfec::AudioJitterFecQueue aq;
        std::vector<int> decodedSamples;
        std::vector<uint64_t> decodedTs;
        int plcCount = 0;
        auto onPkt = [&](const uint8_t* p, size_t len, uint64_t tsUs) {
            int16_t outPcm[960 * 2]{};
            const int frames = opus_decode(dec, p, static_cast<opus_int32>(len), outPcm, 480, 0);
            decodedSamples.push_back(frames);
            decodedTs.push_back(tsUs);
        };
        auto onPlc = [&](uint64_t) {
            int16_t outPcm[960 * 2]{};
            const int frames = opus_decode(dec, nullptr, 0, outPcm, kSamples5ms, 0);
            if (frames == kSamples5ms) ++plcCount;
        };
        aq.pushData(0, opusPkts[0].data(), opusPkts[0].size(), 5, 100000);
        aq.pushData(2, opusPkts[2].data(), opusPkts[2].size(), 15, 110000);
        aq.pushData(3, opusPkts[3].data(), opusPkts[3].size(), 20, 115000);
        aq.drainWithTimestamp(20, onPkt, onPlc);
        if (decodedSamples.size() != 1 || decodedSamples[0] != kSamples5ms) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 40;
        }
        aq.pushFec(0, 4, parity[0].data(), parity[0].size(), 22);
        aq.drainWithTimestamp(22, onPkt, onPlc);
        if (decodedSamples != std::vector<int>{kSamples5ms, kSamples5ms, kSamples5ms, kSamples5ms} ||
            decodedTs != std::vector<uint64_t>{100000, 105000, 110000, 115000}) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 41;
        }
        // Verify 18ms FEC wait timeout (kAudioFecWaitTimeoutMs)
        aq.pushData(5, opusPkts[0].data(), opusPkts[0].size(), 30, 125000);
        aq.drainWithTimestamp(30, onPkt, onPlc);
        aq.drainWithTimestamp(30 + screensh_udpfec::kAudioFecWaitTimeoutMs - 1, onPkt, onPlc);
        if (plcCount != 0) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 42;
        }
        aq.drainWithTimestamp(30 + screensh_udpfec::kAudioFecWaitTimeoutMs, onPkt, onPlc);
        if (plcCount != 1 || decodedSamples.size() != 5 || decodedSamples.back() != kSamples5ms) {
            opus_encoder_destroy(enc); opus_decoder_destroy(dec); return 43;
        }
        opus_encoder_destroy(enc);
        opus_decoder_destroy(dec);
    }
    // 5. AudioRingBuffer startup drop, prime(30ms) + fade-in, >80ms crossfade trim(35ms), underrun fade-out & gain ramp
    {
        AudioRingBuffer ring;
        std::vector<float> input(3840 * 2, 0.5f), out(3841 * 2);
        for (int i = 0; i < 5; ++i) {
            ring.push(input.data(), ring.targetFrames(), 1000);
            ring.pop(out.data(), 3841, 1000);
        }
        ring.push(input.data(), 3840, 1001);
        for (int i = 0; i <= 2900; ++i) {
            if (ring.pop(out.data(), 480, 1001 + i * 10) != 480) return 101;
            ring.push(input.data(), 480, 1001 + i * 10);
            if (i >= 1100 && (i - 1100) % 200 == 0 &&
                ring.queuedFrames() != ring.targetFrames()) return 102;
        }
        if (ring.queuedFrames() != 1440 || ring.underruns() != 5 || ring.discardedFrames()) return 103;
    }
    {
        AudioRingBuffer ring;
        ring.setStartupDropUntilMs(1000);
        std::vector<float> pkt(480 * 2, 0.8f);
        ring.push(pkt.data(), 480, 900);
        if (ring.queuedFrames() != 0) return 44;

        // Prime 30ms (1440 frames)
        ring.push(pkt.data(), 480, 1000);
        ring.push(pkt.data(), 480, 1010);
        std::vector<float> out(1440 * 2, 0.0f);
        if (ring.pop(out.data(), 480) != 0) return 45; // still priming (< 1440)
        ring.push(pkt.data(), 480, 1020);
        if (ring.queuedFrames() != 1440) return 46;
        if (ring.pop(out.data(), 480) != 480) return 47;
        // Fade-in: frame 0 near 0, frame 96+ near 0.8
        if (out[0] >= 0.05f || std::abs(out[96 * 2] - 0.8f) > 0.02f) return 48;

        // >80ms (3840 frames) trim to 35ms (1680 frames) with 2ms crossfade
        ring.reset(0);
        std::vector<float> oldWave(3840 * 2, 0.2f);
        std::vector<float> newWave(1920 * 2, 0.8f);
        ring.push(oldWave.data(), 3840, 100);
        ring.push(newWave.data(), 1920, 105);
        if (ring.queuedFrames() != AudioRingBuffer::kTrimKeepFrames) return 49;
        std::vector<float> cfOut(1680 * 2, 0.0f);
        if (ring.pop(cfOut.data(), 1680) != 1680) return 50;
        // Steady playback without fade-in, then test >80ms crossfade
        ring.reset(0);
        std::vector<float> primePkt(1440 * 2, 0.5f);
        ring.push(primePkt.data(), 1440, 200);
        if (ring.pop(cfOut.data(), 1440) != 1440) return 51;
        std::vector<float> old2(2400 * 2, -0.6f);
        std::vector<float> new2(1680 * 2, 0.6f);
        ring.push(old2.data(), 2400, 210);
        ring.push(new2.data(), 1680, 215); // total 4080 > 3840 -> trims to 1680, crossfading old2 (-0.6f) -> new2 (0.6f)
        if (ring.queuedFrames() != AudioRingBuffer::kTrimKeepFrames) return 52;
        if (ring.pop(cfOut.data(), 1680) != 1680) return 53;
        if (cfOut[0] >= -0.4f || cfOut[95 * 2] <= 0.4f || std::abs(cfOut[120 * 2] - 0.6f) > 0.01f) return 54;

        // Gain ramp to 0.0f and underrun fade-out
        ring.push(new2.data(), 480, 220);
        ring.setGain(0.0f);
        std::vector<float> gainOut(480 * 2, 0.0f);
        if (ring.pop(gainOut.data(), 480) != 480) return 55;
        if (std::abs(gainOut[200 * 2]) > 0.001f) return 56;
    }
    return 0;
}

int main(int argc, char** argv) {
    if (argc == 2 && !std::strcmp(argv[1], "--self-test")) {
        if (!avcodec_find_decoder(AV_CODEC_ID_H264) || !avcodec_find_decoder(AV_CODEC_ID_AV1) ||
            !avcodec_find_decoder(AV_CODEC_ID_HEVC)) return 3;
        return runUdpFecSelfTest();
    }
    bool loopback = false, gpu = false, nativeWindow = false, nativeAudio = false;
    std::string gpuId;
    for (int i = 1; i < argc; ++i) {
        if (!std::strcmp(argv[i], "--loopback")) loopback = true;
        else if (!std::strcmp(argv[i], "--share-gpu")) gpu = true;
        else if (!std::strcmp(argv[i], "--native-window")) nativeWindow = true;
        else if (!std::strcmp(argv[i], "--native-audio")) nativeAudio = true;
        else if (!std::strcmp(argv[i], "--gpu-id") && i + 1 < argc) gpuId = argv[++i];
        else return 2;
    }
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    av_log_set_level(AV_LOG_ERROR);
    WinsockInitializer winsock;
    if (winsock.error()) return 3;
    uint32_t size = 0;
    if (std::fread(&size, sizeof(size), 1, stdin) != 1 || !size || size > kMaxSdp) return 2;
    std::string sdp(size, '\0');
    if (std::fread(sdp.data(), size, 1, stdin) != 1) return 2;

    normalizeHevcRtpmap(sdp);
    const VideoCodecType upstreamVideoCodec = detectVideoCodec(sdp);
    const bool hasAudio = sdp.find("m=audio ") != std::string::npos;

    OutputPipe output;
    const auto udpFecInfo = screensh_udpfec::parseSdpUdpFec(sdp);
    if (udpFecInfo.enabled && !udpFecInfo.endpoints.empty()) {
        return runUdpFecReceiver(udpFecInfo, output, loopback, gpu, gpuId, nativeWindow, nativeAudio);
    }
    SdpParseError parseError;
    auto offer = CreateSessionDescription(SdpType::kOffer, sdp, &parseError);
    if (!offer) {
        output.message(kError, parseError.description);
        return 2;
    }

    auto network = Thread::CreateWithSocketServer(), worker = Thread::Create(), signaling = Thread::Create();
    if (!network->Start() || !worker->Start() || !signaling->Start()) return 3;

    Receiver* receiverPtr = nullptr;
    RelayBridge relay(
        [&]() { signaling->PostTask([&]() { if (receiverPtr) receiverPtr->keyframe(); }); },
        [&](uint32_t seq, std::string msg) {
            signaling->PostTask([&, seq, msg = std::move(msg)]() {
                if (receiverPtr) receiverPtr->failRelay(seq, msg);
            });
        });

    DecodeSession session{output, relay, gpu, gpuId, nativeWindow, {}, {}};
    Receiver receiver(output, session, relay, signaling.get(), loopback, hasAudio);
    receiverPtr = &receiver;

    class ReceiverFieldTrials final : public FieldTrialsView {
    public:
        std::string Lookup(absl::string_view key) const override {
            if (key == "WebRTC-Video-Pacing") return "factor:2.5,max_delay:20ms";
            if (key == "WebRTC-Pacer-KeyframeFlushing") return "Enabled";
            if (key == "WebRTC-Pacer-FastRetransmissions") return "Enabled";
            if (key == "WebRTC-FlexFEC-03-Advertised") return "Enabled";
            if (key == "WebRTC-FlexFEC-03") return "Enabled";
            return {};
        }
        std::unique_ptr<FieldTrialsView> CreateCopy() const override {
            return std::make_unique<ReceiverFieldTrials>();
        }
    };

    PeerConnectionFactoryDependencies deps;
    deps.env = CreateEnvironment(std::make_unique<ReceiverFieldTrials>());
    deps.network_thread = network.get();
    deps.worker_thread = worker.get();
    deps.signaling_thread = signaling.get();
    // Drive NetEQ on WebRTC's 10 ms playout clock. The track sink forwards the
    // PCM to Electron, so the headless device discards the local speaker mix.
    deps.adm = TestAudioDeviceModule::Create(*deps.env, nullptr,
        TestAudioDeviceModule::CreateDiscardRenderer(48000, 2));
    deps.audio_encoder_factory = CreateAudioEncoderFactory<StereoOpusEncoder>();
    deps.audio_decoder_factory = CreateAudioDecoderFactory<StereoOpusDecoder>();
    deps.video_decoder_factory = std::make_unique<DecoderFactory>(session);
    deps.video_encoder_factory = std::make_unique<RelayVideoEncoderFactory>(relay, upstreamVideoCodec);
    EnableMedia(deps);
    auto factory = CreateModularPeerConnectionFactory(std::move(deps));
    if (!factory) return 3;
    PeerConnectionFactoryInterface::Options options;
    options.network_ignore_mask = loopback ? ~ADAPTER_TYPE_LOOPBACK : 0;
    factory->SetOptions(options);

    const bool started = signaling->BlockingCall([&] {
        PeerConnectionInterface::RTCConfiguration config;
        config.bundle_policy = PeerConnectionInterface::kBundlePolicyMaxBundle;
        config.tcp_candidate_policy = PeerConnectionInterface::kTcpCandidatePolicyDisabled;
        config.audio_jitter_buffer_fast_accelerate = true;
        config.audio_jitter_buffer_max_packets = 12;
        auto result = factory->CreatePeerConnectionOrError(config, PeerConnectionDependencies(&receiver));
        if (!result.ok()) {
            output.message(kError, result.error().message());
            return false;
        }
        receiver.pc = result.MoveValue();
        receiver.pc->SetRemoteDescription(std::move(offer), make_ref_counted<SetOffer>(receiver, output));
        return true;
    });
    if (!started) return 3;

    PacketHeader command{};
    while (std::fread(&command, sizeof(command), 1, stdin) == 1) {
        if (command.size == 1) {
            signaling->PostTask([&receiver] { receiver.keyframe(); });
        } else if (command.size == 2) {
            signaling->PostTask([&receiver] { receiver.stats(); });
        } else if (command.size == 3) {
            const uint32_t seq = command.generation;
            signaling->PostTask([&receiver, factory = factory.get(), seq] {
                receiver.startRelay(seq, factory);
            });
        } else if (command.size == 4) {
            const uint32_t seq = command.generation;
            const int64_t len = command.timestamp;
            if (len <= 0 || len > static_cast<int64_t>(kMaxSdp)) break;
            std::string answerSdp(static_cast<size_t>(len), '\0');
            if (std::fread(answerSdp.data(), answerSdp.size(), 1, stdin) != 1) break;
            signaling->PostTask([&receiver, seq, answerSdp = std::move(answerSdp)] {
                receiver.answerRelay(seq, answerSdp);
            });
        } else if (command.size == 5) {
            const uint32_t seq = command.generation;
            signaling->PostTask([&receiver, seq] { receiver.stopRelay(seq); });
        } else if (command.size == 0) {
            std::lock_guard lock(session.mutex);
            const auto handle = static_cast<uint64_t>(command.timestamp);
            if (!handle) session.shareGpu = false;
            for (auto* decoder : session.decoders) decoder->releaseTexture(handle);
        }
    }
    signaling->BlockingCall([&receiver] { receiver.stop(); });
    receiverPtr = nullptr;
    factory = nullptr;
    return 0;
}
