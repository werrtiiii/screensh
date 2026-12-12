#pragma once
// libwebrtc VideoDecoder backed by the FFmpeg Decoder.
#include "prelude.hpp"
#include "output-pipe.hpp"
#include "relay-bridge.hpp"

namespace screensh_direct {

class NativeDecoder;

inline bool presentFrameNative(NativeD3d11Presenter& presenter,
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

} // namespace screensh_direct
