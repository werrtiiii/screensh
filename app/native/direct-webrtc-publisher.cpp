#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <mswsock.h>
#include <qos2.h>
#include <mmsystem.h>
#include <tlhelp32.h>
#include <d3d11.h>
#include <d3d11_1.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <dxgi1_6.h>
#include <dwmapi.h>
#include <fcntl.h>
#include <io.h>
#include <mmdeviceapi.h>
#include <mmreg.h>
#include <ks.h>
#include <ksmedia.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#pragma comment(lib, "mmdevapi.lib")
#include <roapi.h>
#include <wrl/client.h>
#include <wrl/event.h>
#include <wrl/wrappers/corewrappers.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/buffer.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_d3d11va.h>
#include <libavutil/imgutils.h>
#include <libavutil/opt.h>
}

#include "direct-udp-fec.hpp"
#include "hdr-tone-map.hpp"
#include "third_party/opus/src/include/opus.h"

#include "api/audio_codecs/audio_decoder_factory_template.h"
#include "api/audio_codecs/audio_encoder_factory_template.h"
#include "api/audio_codecs/opus/audio_decoder_opus.h"
#include "api/audio_codecs/opus/audio_encoder_opus.h"
#include "api/audio_options.h"
#include "api/field_trials_view.h"
#include "api/create_modular_peer_connection_factory.h"
#include "api/enable_media.h"
#include "api/environment/environment_factory.h"
#include "api/make_ref_counted.h"
#include "api/peer_connection_interface.h"
#include "api/video/encoded_image.h"
#include "api/video/video_frame_buffer.h"
#include "api/video_codecs/sdp_video_format.h"
#include "api/video_codecs/video_decoder.h"
#include "api/video_codecs/video_decoder_factory.h"
#include "api/video_codecs/video_encoder.h"
#include "api/video_codecs/video_encoder_factory.h"
#include "common_video/h265/h265_common.h"
#include "media/base/adapted_video_track_source.h"
#include "modules/audio_device/include/test_audio_device.h"
#include "modules/video_coding/include/video_codec_interface.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "rtc_base/network_constants.h"
#include "rtc_base/thread.h"
#include "rtc_base/time_utils.h"
#include "rtc_base/win32_socket_init.h"

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000
#endif
#ifndef UDP_SEND_MSG_SIZE
#define UDP_SEND_MSG_SIZE 2
#endif
#ifndef WSAID_WSASENDMSG
#define WSAID_WSASENDMSG {0xa441e712,0x754f,0x43ca,{0x84,0xa7,0x0d,0xee,0x44,0xcf,0x60,0x6d}}
typedef INT (PASCAL *LPFN_WSASENDMSG)(SOCKET, LPWSAMSG, DWORD, LPDWORD, LPWSAOVERLAPPED, LPWSAOVERLAPPED_COMPLETION_ROUTINE);
#endif
#ifndef QOS_NON_ADAPTIVE_FLOW
#define QOS_NON_ADAPTIVE_FLOW 0x00000002
#endif

namespace {
using namespace webrtc;
using Microsoft::WRL::ComPtr;
namespace WGC = ABI::Windows::Graphics::Capture;
namespace WGD = ABI::Windows::Graphics::DirectX;
namespace WGD3D = ABI::Windows::Graphics::DirectX::Direct3D11;

constexpr uint32_t kMaxControlBytes = 256 * 1024;
constexpr int kPreviewSlots = 3;

// --- Minimal JSON helpers ---
std::string jsonEscape(std::string_view s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\r': out += "\\r"; break;
            case '\n': out += "\\n"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 32) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else out.push_back(static_cast<char>(c));
        }
    }
    return out;
}

std::optional<std::string> jsonGetString(const std::string& json, const std::string& key) {
    const std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    while (pos != std::string::npos) {
        size_t i = pos + needle.size();
        while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
            if (i < json.size() && json[i] == '"') {
                ++i;
                std::string value;
                while (i < json.size() && json[i] != '"') {
                    if (json[i] == '\\' && i + 1 < json.size()) {
                        ++i;
                        switch (json[i]) {
                            case 'n': value.push_back('\n'); break;
                            case 'r': value.push_back('\r'); break;
                            case 't': value.push_back('\t'); break;
                            case '"': value.push_back('"'); break;
                            case '\\': value.push_back('\\'); break;
                            default: value.push_back(json[i]); break;
                        }
                    } else {
                        value.push_back(json[i]);
                    }
                    ++i;
                }
                return value;
            }
            return std::nullopt;
        }
        pos = json.find(needle, pos + 1);
    }
    return std::nullopt;
}

std::optional<int64_t> jsonGetInt(const std::string& json, const std::string& key) {
    const std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    while (pos != std::string::npos) {
        size_t i = pos + needle.size();
        while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
            if (i < json.size() && (json[i] == '-' || (json[i] >= '0' && json[i] <= '9'))) {
                return std::strtoll(json.c_str() + i, nullptr, 10);
            }
            return std::nullopt;
        }
        pos = json.find(needle, pos + 1);
    }
    return std::nullopt;
}

bool jsonGetBool(const std::string& json, const std::string& key, bool fallback = false) {
    const std::string needle = "\"" + key + "\"";
    size_t pos = json.find(needle);
    while (pos != std::string::npos) {
        size_t i = pos + needle.size();
        while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
        if (i < json.size() && json[i] == ':') {
            ++i;
            while (i < json.size() && (json[i] == ' ' || json[i] == '\t')) ++i;
            if (json.compare(i, 4, "true") == 0) return true;
            if (json.compare(i, 5, "false") == 0) return false;
            return fallback;
        }
        pos = json.find(needle, pos + 1);
    }
    return fallback;
}

class ControlOut {
public:
    void send(const std::string& json) {
        std::lock_guard lock(mutex_);
        const uint32_t len = static_cast<uint32_t>(json.size());
        std::fwrite(&len, sizeof(len), 1, stdout);
        if (len) std::fwrite(json.data(), len, 1, stdout);
        std::fflush(stdout);
    }
private:
    std::mutex mutex_;
};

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

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring out(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n);
    return out;
}

std::string wideToUtf8(const std::wstring& s) {
    if (s.empty()) return {};
    const int n = WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0, nullptr, nullptr);
    std::string out(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n, nullptr, nullptr);
    return out;
}

std::string unescapeObsPart(const std::string& s) {
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '#' && i + 2 < s.size()) {
            // escapeObsPart encodes '#' as "#22" (matching OBS source_id convention).
            if (s[i + 1] == '2' && s[i + 2] == '2') {
                out.push_back('#');
                i += 2;
                continue;
            }
            char hex[3] = {s[i + 1], s[i + 2], 0};
            char* end = nullptr;
            long val = std::strtol(hex, &end, 16);
            if (end == hex + 2 && val > 0 && val < 128) {
                out.push_back(static_cast<char>(val));
                i += 2;
                continue;
            }
        }
        out.push_back(s[i]);
    }
    return out;
}

// --- Stereo Opus Encoder wrapper for libwebrtc ---
struct StereoOpusEncoder {
    using Config = AudioEncoderOpus::Config;
    static std::optional<Config> SdpToConfig(const SdpAudioFormat& format) {
        auto config = AudioEncoderOpus::SdpToConfig(format);
        if (config) {
            config->num_channels = 2;
            config->fec_enabled = true;
            config->dtx_enabled = false;
            config->application = AudioEncoderOpus::Config::ApplicationMode::kAudio;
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

// --- Passthrough Video Buffer & Encoder for libwebrtc fan-out ---
class EncodedPassthroughBuffer : public VideoFrameBuffer {
public:
    EncodedPassthroughBuffer(scoped_refptr<EncodedImageBuffer> payload,
                             VideoFrameType frameType,
                             uint32_t width,
                             uint32_t height)
        : payload_(std::move(payload)),
          frameType_(frameType),
          width_(width ? width : 1280),
          height_(height ? height : 720) {}

    Type type() const override { return Type::kNative; }
    int width() const override { return static_cast<int>(width_); }
    int height() const override { return static_cast<int>(height_); }
    scoped_refptr<I420BufferInterface> ToI420() override { return nullptr; }

    const scoped_refptr<EncodedImageBuffer>& payload() const { return payload_; }
    VideoFrameType frameType() const { return frameType_; }
    uint32_t encodedWidth() const { return width_; }
    uint32_t encodedHeight() const { return height_; }

private:
    scoped_refptr<EncodedImageBuffer> payload_;
    VideoFrameType frameType_;
    uint32_t width_;
    uint32_t height_;
};

class PublisherVideoTrackSource : public AdaptedVideoTrackSource {
public:
    PublisherVideoTrackSource() : AdaptedVideoTrackSource(1) {}
    void push(const VideoFrame& frame) { OnFrame(frame); }
    bool is_screencast() const override { return true; }
    std::optional<bool> needs_denoising() const override { return std::nullopt; }
    SourceState state() const override { return kLive; }
    bool remote() const override { return false; }
};

class KeyframeHub {
public:
    void request() {
        const int64_t now = TimeMillis();
        int64_t prev = lastMs_.load(std::memory_order_relaxed);
        if (now - prev < 150) return;
        if (lastMs_.compare_exchange_strong(prev, now)) {
            pending_.store(true, std::memory_order_release);
        }
    }
    void requestImmediate() {
        pending_.store(true, std::memory_order_release);
    }
    bool consume() {
        return pending_.exchange(false, std::memory_order_acq_rel);
    }
private:
    std::atomic<bool> pending_{true};
    std::atomic<int64_t> lastMs_{0};
};

class BweBitrateHub {
public:
    BweBitrateHub(int initialKbps, std::function<void(int)> apply)
        : userTargetKbps_(initialKbps), effectiveKbps_(initialKbps), apply_(std::move(apply)) {}

    uint32_t registerPeer() {
        std::lock_guard lock(mutex_);
        return ++nextId_;
    }

    void unregisterPeer(uint32_t /*id*/) {}

    void setUserTarget(int kbps) {
        std::lock_guard lock(mutex_);
        userTargetKbps_ = std::clamp(kbps, 300, 50000);
        effectiveKbps_ = targetLocked();
        apply_(effectiveKbps_);
    }

    // Apply redundancy and the video share of the wire budget together. Each
    // encoder rate change costs a keyframe or an encoder restart.
    void setNetworkLimits(int fecPercent, int videoKbps) {
        std::lock_guard lock(mutex_);
        fecPercent_ = std::clamp(fecPercent, 20, 80);
        if (!videoKbps || !congestionKbps_ || videoKbps * 100 >= congestionKbps_ * 110 ||
            videoKbps * 100 <= congestionKbps_ * 92) {
            congestionKbps_ = videoKbps;
        }
        applyIfChangedLocked();
    }

    int userTarget() {
        std::lock_guard lock(mutex_);
        return userTargetKbps_;
    }

    void updateActualSentKbps(int /*kbps*/) {}

    // Match Sunshine/Moonlight: ignore bandwidth-estimator downshifts; only trade video
    // bitrate for higher FEC within the constant total bandwidth budget on packet loss.
    void reportBwe(uint32_t /*id*/, int /*kbps*/) {}

private:
    int targetLocked() const {
        const int target = screensh_udpfec::udpConstantBudgetVideoKbps(userTargetKbps_, fecPercent_);
        return congestionKbps_ ? std::clamp(congestionKbps_, 300, std::max(300, target)) : target;
    }
    void applyIfChangedLocked() {
        const int next = targetLocked();
        if (next == effectiveKbps_) return;
        effectiveKbps_ = next;
        apply_(next);
    }

    std::mutex mutex_;
    int userTargetKbps_;
    int congestionKbps_ = 0;
    int fecPercent_ = screensh_udpfec::kDefaultFecPercent;
    int effectiveKbps_;
    uint32_t nextId_{0};
    std::function<void(int)> apply_;
};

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

// --- Stereo PCM Ring Buffer + Independent WASAPI Loopback Thread ---
class AudioRing {
public:
    static constexpr size_t kTargetSamples = 48000 * 2 * 20 / 1000; // 20ms pre-buffer
    static constexpr size_t kMaxSamples = 48000 * 2 * 120 / 1000;   // 120ms cap

    void push(const int16_t* data, size_t count) {
        std::lock_guard lock(mutex_);
        buf_.insert(buf_.end(), data, data + count);
        if (buf_.size() > kMaxSamples) {
            // Trim back to target buffer on stereo sample-pair boundaries to prevent channel swap.
            size_t drop = (buf_.size() - kTargetSamples) & ~size_t(1);
            if (drop >= buf_.size()) buf_.clear();
            else buf_.erase(buf_.begin(), buf_.begin() + drop);
        }
    }

    void pop(int16_t* out, size_t count) {
        std::lock_guard lock(mutex_);
        if (!primed_) {
            if (buf_.size() < kTargetSamples) {
                std::memset(out, 0, count * sizeof(int16_t));
                return;
            }
            primed_ = true;
            underrunStreak_ = 0;
        }
        if (buf_.size() < count) {
            const size_t avail = buf_.size() & ~size_t(1);
            if (avail > 0) {
                std::copy(buf_.begin(), buf_.begin() + avail, out);
                buf_.erase(buf_.begin(), buf_.begin() + avail);
                const size_t frames = avail / 2;
                const size_t tailFrames = std::min<size_t>(frames, 32);
                const size_t fadeStart = frames - tailFrames;
                for (size_t f = 0; f < tailFrames; ++f) {
                    const float gain = static_cast<float>(tailFrames - 1 - f) / static_cast<float>(tailFrames);
                    out[(fadeStart + f) * 2] = static_cast<int16_t>(out[(fadeStart + f) * 2] * gain);
                    out[(fadeStart + f) * 2 + 1] = static_cast<int16_t>(out[(fadeStart + f) * 2 + 1] * gain);
                }
            }
            if (avail < count) {
                std::memset(out + avail, 0, (count - avail) * sizeof(int16_t));
            }
            if (++underrunStreak_ >= 4) {
                primed_ = false;
            }
            return;
        }
        underrunStreak_ = 0;
        std::copy(buf_.begin(), buf_.begin() + count, out);
        buf_.erase(buf_.begin(), buf_.begin() + count);
    }

    void clear() {
        std::lock_guard lock(mutex_);
        buf_.clear();
        primed_ = false;
        underrunStreak_ = 0;
    }

private:
    std::mutex mutex_;
    std::deque<int16_t> buf_;
    bool primed_ = false;
    int underrunStreak_ = 0;
};

class WasapiAudioCapturer : public TestAudioDeviceModule::Capturer {
public:
    explicit WasapiAudioCapturer(std::shared_ptr<AudioRing> ring) : ring_(std::move(ring)) {}
    int SamplingFrequency() const override { return 48000; }
    int NumChannels() const override { return 2; }
    bool Capture(BufferT<int16_t>* buffer) override {
        const size_t samples = 480 * 2;
        buffer->SetSize(samples);
        ring_->pop(buffer->data(), samples);
        return true;
    }
private:
    std::shared_ptr<AudioRing> ring_;
};

class ProcessLoopbackCompletion final : public IActivateAudioInterfaceCompletionHandler {
public:
    ProcessLoopbackCompletion() : event_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
    ~ProcessLoopbackCompletion() { if (event_) CloseHandle(event_); }

    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG v = --refs_;
        if (!v) delete this;
        return v;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == __uuidof(IActivateAudioInterfaceCompletionHandler) ||
            riid == IID_IAgileObject) {
            *ppv = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* op) override {
        HRESULT hr = E_FAIL;
        ComPtr<IUnknown> unk;
        if (SUCCEEDED(op->GetActivateResult(&hr, &unk)) && SUCCEEDED(hr) && unk) {
            unk.As(&client_);
        }
        result_ = hr;
        SetEvent(event_);
        return S_OK;
    }
    bool wait(ComPtr<IAudioClient>& out, DWORD ms = 3000) {
        if (WaitForSingleObject(event_, ms) != WAIT_OBJECT_0) return false;
        out = client_;
        return SUCCEEDED(result_) && out != nullptr;
    }

private:
    std::atomic<ULONG> refs_{1};
    HANDLE event_ = nullptr;
    HRESULT result_ = E_FAIL;
    ComPtr<IAudioClient> client_;
};

class WasapiCaptureThread {
public:
    WasapiCaptureThread(std::shared_ptr<AudioRing> ring, DWORD targetPid,
                        std::function<void(const float*, size_t)> onPcmFloat = {})
        : ring_(std::move(ring)), targetPid_(targetPid), onPcmFloat_(std::move(onPcmFloat)) {}
    ~WasapiCaptureThread() { stop(); }

    bool start() {
        running_ = true;
        std::mutex m;
        std::condition_variable cv;
        bool ready = false, ok = false;
        thread_ = std::thread([&] {
            const bool initOk = run(m, cv, ready, ok);
            if (!ready) {
                std::lock_guard lock(m);
                ok = initOk;
                ready = true;
                cv.notify_one();
            }
        });
        std::unique_lock lock(m);
        cv.wait(lock, [&] { return ready; });
        if (!ok) stop();
        return ok;
    }

    void stop() {
        running_ = false;
        if (thread_.joinable()) thread_.join();
    }

private:
    bool run(std::mutex& m, std::condition_variable& cv, bool& ready, bool& ok) {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);

        using AvSetMmThreadCharacteristicsWFn = HANDLE(WINAPI*)(LPCWSTR, LPDWORD);
        using AvRevertMmThreadCharacteristicsFn = BOOL(WINAPI*)(HANDLE);
        struct AvrtGuard {
            HMODULE mod = nullptr;
            AvRevertMmThreadCharacteristicsFn revert = nullptr;
            HANDLE handle = nullptr;
            ~AvrtGuard() {
                if (handle && revert) revert(handle);
                if (mod) FreeLibrary(mod);
            }
        } avrt;
        avrt.mod = LoadLibraryW(L"avrt.dll");
        if (avrt.mod) {
            auto pAvSet = reinterpret_cast<AvSetMmThreadCharacteristicsWFn>(
                GetProcAddress(avrt.mod, "AvSetMmThreadCharacteristicsW"));
            avrt.revert = reinterpret_cast<AvRevertMmThreadCharacteristicsFn>(
                GetProcAddress(avrt.mod, "AvRevertMmThreadCharacteristics"));
            if (pAvSet) {
                DWORD taskIdx = 0;
                avrt.handle = pAvSet(L"Pro Audio", &taskIdx);
            }
        }

        WAVEFORMATEXTENSIBLE wfexFloat{};
        wfexFloat.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
        wfexFloat.Format.nChannels = 2;
        wfexFloat.Format.nSamplesPerSec = 48000;
        wfexFloat.Format.wBitsPerSample = 32;
        wfexFloat.Format.nBlockAlign = 8;
        wfexFloat.Format.nAvgBytesPerSec = 48000 * 8;
        wfexFloat.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
        wfexFloat.Samples.wValidBitsPerSample = 32;
        wfexFloat.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
        wfexFloat.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

        WAVEFORMATEX wfx{};
        wfx.wFormatTag = WAVE_FORMAT_PCM;
        wfx.nChannels = 2;
        wfx.nSamplesPerSec = 48000;
        wfx.wBitsPerSample = 16;
        wfx.nBlockAlign = 4;
        wfx.nAvgBytesPerSec = 48000 * 4;
        DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;

        bool notifiedReady = false;
        std::vector<int16_t> silenceI16;
        std::vector<float> silenceF32;
        std::vector<int16_t> convI16;
        std::vector<float> convF32;

        while (running_) {
            ComPtr<IAudioClient> client;
            ComPtr<IMMDeviceEnumerator> enumerator;
            std::wstring activeDeviceId;

            if (targetPid_) {
                AUDIOCLIENT_ACTIVATION_PARAMS params{};
                params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
                params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
                params.ProcessLoopbackParams.TargetProcessId = targetPid_;
                PROPVARIANT pv{};
                pv.vt = VT_BLOB;
                pv.blob.cbSize = sizeof(params);
                pv.blob.pBlobData = reinterpret_cast<BYTE*>(&params);
                auto* completion = new ProcessLoopbackCompletion();
                ComPtr<IActivateAudioInterfaceAsyncOperation> op;
                HRESULT hr = ActivateAudioInterfaceAsync(
                    VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &pv, completion, &op);
                bool activated = SUCCEEDED(hr) && completion->wait(client);
                completion->Release();
                if (!activated) {
                    if (!notifiedReady) { CoUninitialize(); return false; }
                    Sleep(200);
                    continue;
                }
            } else {
                ComPtr<IMMDevice> device;
                if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator))) ||
                    FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)) ||
                    FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client.GetAddressOf())))) {
                    if (!notifiedReady) { CoUninitialize(); return false; }
                    Sleep(200);
                    continue;
                }
                LPWSTR rawId = nullptr;
                if (SUCCEEDED(device->GetId(&rawId)) && rawId) {
                    activeDeviceId = rawId;
                    CoTaskMemFree(rawId);
                }
            }

            HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            ComPtr<IAudioCaptureClient> capture;
            bool useFloat = false;
            HRESULT hrInit = E_FAIL;
            if (client) {
                wfexFloat.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
                WAVEFORMATEX* mixFmt = nullptr;
                if (SUCCEEDED(client->GetMixFormat(&mixFmt)) && mixFmt) {
                    if (mixFmt->nChannels == 2 &&
                        mixFmt->wFormatTag == WAVE_FORMAT_EXTENSIBLE &&
                        mixFmt->cbSize >= 22) {
                        const auto* mixExt = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(mixFmt);
                        wfexFloat.dwChannelMask = mixExt->dwChannelMask;
                    }
                    CoTaskMemFree(mixFmt);
                }
                hrInit = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0,
                    reinterpret_cast<WAVEFORMATEX*>(&wfexFloat), nullptr);
                if (SUCCEEDED(hrInit)) {
                    useFloat = true;
                } else {
                    hrInit = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 100000, 0, &wfx, nullptr);
                    if (FAILED(hrInit)) {
                        hrInit = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &wfx, nullptr);
                    }
                }
            }
            if (!event ||
                FAILED(hrInit) ||
                FAILED(client->SetEventHandle(event)) ||
                FAILED(client->GetService(IID_PPV_ARGS(&capture))) ||
                FAILED(client->Start())) {
                if (event) CloseHandle(event);
                if (!notifiedReady) { CoUninitialize(); return false; }
                Sleep(200);
                continue;
            }

            if (!notifiedReady) {
                std::lock_guard lock(m);
                ok = true;
                ready = true;
                notifiedReady = true;
                cv.notify_one();
            }

            int64_t lastEndpointCheckMs = TimeMillis();
            int64_t lastAudioEmitUs = TimeMicros();
            bool inSilenceKeepalive = false;
            bool needDiscontinuityFade = false;
            while (running_) {
                WaitForSingleObject(event, 15);
                bool deviceLost = false;
                bool emittedPacket = false;
                UINT32 packetFrames = 0;
                for (;;) {
                    if (!running_) break;
                    HRESULT hrNext = capture->GetNextPacketSize(&packetFrames);
                    if (FAILED(hrNext)) { deviceLost = true; break; }
                    if (packetFrames == 0) break;
                    BYTE* data = nullptr;
                    UINT32 frames = 0;
                    DWORD bufFlags = 0;
                    HRESULT hrBuf = capture->GetBuffer(&data, &frames, &bufFlags, nullptr, nullptr);
                    if (FAILED(hrBuf)) { deviceLost = true; break; }
                    if (bufFlags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) {
                        needDiscontinuityFade = true;
                    }
                    const size_t samples = static_cast<size_t>(frames) * 2;
                    if (bufFlags & AUDCLNT_BUFFERFLAGS_SILENT) {
                        if (silenceI16.size() < samples) silenceI16.assign(samples, 0);
                        ring_->push(silenceI16.data(), samples);
                        if (onPcmFloat_) {
                            if (silenceF32.size() < samples) silenceF32.assign(samples, 0.0f);
                            onPcmFloat_(silenceF32.data(), samples);
                        }
                        lastAudioEmitUs = TimeMicros();
                        inSilenceKeepalive = false;
                        emittedPacket = true;
                    } else if (data) {
                        if (useFloat) {
                            const auto* fpcm = reinterpret_cast<const float*>(data);
                            if (needDiscontinuityFade) {
                                if (convF32.size() < samples) convF32.resize(samples);
                                std::memcpy(convF32.data(), fpcm, samples * sizeof(float));
                                const size_t fadeFrames = std::min<size_t>(frames, 96);
                                for (size_t f = 0; f < fadeFrames; ++f) {
                                    const float gain = static_cast<float>(f + 1) / 96.0f;
                                    convF32[f * 2] *= gain;
                                    convF32[f * 2 + 1] *= gain;
                                }
                                needDiscontinuityFade = false;
                                fpcm = convF32.data();
                            }
                            if (onPcmFloat_) onPcmFloat_(fpcm, samples);
                            if (convI16.size() < samples) convI16.resize(samples);
                            for (size_t i = 0; i < samples; ++i) {
                                const float clamped = std::clamp(fpcm[i], -1.0f, 1.0f);
                                convI16[i] = static_cast<int16_t>(clamped * 32767.0f);
                            }
                            ring_->push(convI16.data(), samples);
                        } else {
                            const auto* pcm = reinterpret_cast<const int16_t*>(data);
                            if (needDiscontinuityFade) {
                                if (convI16.size() < samples) convI16.resize(samples);
                                if (convF32.size() < samples) convF32.resize(samples);
                                const size_t fadeFrames = std::min<size_t>(frames, 96);
                                for (size_t i = 0; i < samples; ++i) {
                                    float v = static_cast<float>(pcm[i]) / 32768.0f;
                                    const size_t frameIdx = i / 2;
                                    if (frameIdx < fadeFrames) {
                                        v *= static_cast<float>(frameIdx + 1) / 96.0f;
                                    }
                                    convF32[i] = v;
                                    convI16[i] = static_cast<int16_t>(std::clamp(v, -1.0f, 1.0f) * 32767.0f);
                                }
                                needDiscontinuityFade = false;
                                ring_->push(convI16.data(), samples);
                                if (onPcmFloat_) onPcmFloat_(convF32.data(), samples);
                            } else {
                                ring_->push(pcm, samples);
                                if (onPcmFloat_) {
                                    if (convF32.size() < samples) convF32.resize(samples);
                                    for (size_t i = 0; i < samples; ++i) {
                                        convF32[i] = static_cast<float>(pcm[i]) / 32768.0f;
                                    }
                                    onPcmFloat_(convF32.data(), samples);
                                }
                            }
                        }
                        lastAudioEmitUs = TimeMicros();
                        inSilenceKeepalive = false;
                        emittedPacket = true;
                    }
                    capture->ReleaseBuffer(frames);
                }
                if (deviceLost) break;
                if (!emittedPacket) {
                    const int64_t nowUs = TimeMicros();
                    const int64_t silenceThresholdUs = inSilenceKeepalive ? 5000 : 40000;
                    if (nowUs - lastAudioEmitUs >= silenceThresholdUs) {
                        inSilenceKeepalive = true;
                        constexpr size_t kContinuousSamples = 240 * 2; // 5ms stereo @ 48kHz
                        if (silenceI16.size() < kContinuousSamples) silenceI16.assign(kContinuousSamples, 0);
                        ring_->push(silenceI16.data(), kContinuousSamples);
                        if (onPcmFloat_) {
                            if (silenceF32.size() < kContinuousSamples) silenceF32.assign(kContinuousSamples, 0.0f);
                            onPcmFloat_(silenceF32.data(), kContinuousSamples);
                        }
                        lastAudioEmitUs = (nowUs - lastAudioEmitUs > 20000) ? nowUs : (lastAudioEmitUs + 5000);
                    }
                }
                if (!targetPid_ && enumerator) {
                    const int64_t nowMs = TimeMillis();
                    if (nowMs - lastEndpointCheckMs >= 500) {
                        lastEndpointCheckMs = nowMs;
                        ComPtr<IMMDevice> curDev;
                        if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &curDev))) {
                            LPWSTR curId = nullptr;
                            if (SUCCEEDED(curDev->GetId(&curId)) && curId) {
                                const bool changed = (activeDeviceId != curId);
                                CoTaskMemFree(curId);
                                if (changed) break;
                            }
                        }
                    }
                }
            }
            client->Stop();
            CloseHandle(event);
            if (running_) Sleep(200);
        }
        CoUninitialize();
        return notifiedReady;
    }

    std::shared_ptr<AudioRing> ring_;
    DWORD targetPid_;
    std::function<void(const float*, size_t)> onPcmFloat_;
    std::atomic<bool> running_{false};
    std::thread thread_;
};

// --- Local Scene Preview Named Pipe (40-byte protocol matching local-scene-preview.cjs) ---
class PreviewPipe {
public:
    PreviewPipe(std::string pipeName, std::string token, std::string targetGpuId = {})
        : pipeName_(std::move(pipeName)), token_(std::move(token)), targetGpuId_(std::move(targetGpuId)) {}
    ~PreviewPipe() { close(); }

    void publish(ID3D11Device* device, ID3D11DeviceContext* ctx, ID3D11Texture2D* src, uint32_t w, uint32_t h, int64_t tsUs) {
        if (pipeName_.empty() || !device || !ctx || !src) return;
        if (pipe_ == INVALID_HANDLE_VALUE) {
            const int64_t now = TimeMillis();
            if (now - lastConnectAttempt_ < 250) return;
            lastConnectAttempt_ = now;
            std::wstring wpipe = utf8ToWide(pipeName_);
            HANDLE hPipe = CreateFileW(wpipe.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
            if (hPipe == INVALID_HANDLE_VALUE) return;
            DWORD mode = PIPE_NOWAIT;
            SetNamedPipeHandleState(hPipe, &mode, nullptr, nullptr);
            DWORD written = 0;
            if (!token_.empty() && (!WriteFile(hPipe, token_.data(), static_cast<DWORD>(token_.size()), &written, nullptr) ||
                written != token_.size())) {
                CloseHandle(hPipe);
                return;
            }
            pipe_ = hPipe;
        }
        // Drain 1-byte release ACKs
        uint8_t ack[16];
        DWORD avail = 0;
        if (PeekNamedPipe(pipe_, nullptr, 0, nullptr, &avail, nullptr) && avail > 0) {
            DWORD readBytes = 0;
            if (ReadFile(pipe_, ack, std::min<DWORD>(avail, sizeof(ack)), &readBytes, nullptr)) {
                for (DWORD i = 0; i < readBytes; ++i) {
                    if (ack[i] < slots_.size()) slots_[ack[i]].inFlight = false;
                }
            }
        }
        ensureTargetDevice(device);
        ID3D11Device* outDev = crossGpu_ ? targetDev_.Get() : device;
        ID3D11DeviceContext* outCtx = crossGpu_ ? targetCtx_.Get() : ctx;

        if (slots_.empty() || width_ != w || height_ != h) {
            if (!slots_.empty() && std::any_of(slots_.begin(), slots_.end(), [](const Slot& s) { return s.inFlight; }))
                return;
            clearSlots();
            staging_.Reset();
            D3D11_TEXTURE2D_DESC desc{};
            desc.Width = w;
            desc.Height = h;
            desc.MipLevels = 1;
            desc.ArraySize = 1;
            desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            desc.SampleDesc.Count = 1;
            desc.Usage = D3D11_USAGE_DEFAULT;
            desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
            desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
            for (int i = 0; i < kPreviewSlots; ++i) {
                Slot s;
                ComPtr<IDXGIResource1> res;
                if (FAILED(outDev->CreateTexture2D(&desc, nullptr, &s.tex)) ||
                    FAILED(s.tex.As(&res)) ||
                    FAILED(res->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, &s.handle))) {
                    clearSlots();
                    return;
                }
                slots_.push_back(std::move(s));
            }
            if (crossGpu_) {
                D3D11_TEXTURE2D_DESC sdesc = desc;
                sdesc.Usage = D3D11_USAGE_STAGING;
                sdesc.BindFlags = 0;
                sdesc.MiscFlags = 0;
                sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                if (FAILED(device->CreateTexture2D(&sdesc, nullptr, &staging_))) {
                    clearSlots();
                    return;
                }
            }
            width_ = w;
            height_ = h;
        }
        int chosen = -1;
        for (int i = 0; i < static_cast<int>(slots_.size()); ++i) {
            int idx = (nextSlot_ + i) % static_cast<int>(slots_.size());
            if (!slots_[idx].inFlight) { chosen = idx; break; }
        }
        if (chosen < 0) return;
        nextSlot_ = (chosen + 1) % static_cast<int>(slots_.size());
        auto& slot = slots_[chosen];
        ComPtr<IDXGIKeyedMutex> km;
        if (FAILED(slot.tex.As(&km)) || km->AcquireSync(0, 0) != S_OK) return;
        if (!crossGpu_) {
            outCtx->CopySubresourceRegion(slot.tex.Get(), 0, 0, 0, 0, src, 0, nullptr);
            outCtx->Flush();
        } else {
            D3D11_BOX box{0, 0, 0, w, h, 1};
            ctx->CopySubresourceRegion(staging_.Get(), 0, 0, 0, 0, src, 0, &box);
            D3D11_MAPPED_SUBRESOURCE mapped{};
            if (SUCCEEDED(ctx->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
                outCtx->UpdateSubresource(slot.tex.Get(), 0, nullptr, mapped.pData, mapped.RowPitch, 0);
                ctx->Unmap(staging_.Get(), 0);
                outCtx->Flush();
            }
        }
        km->ReleaseSync(0);

        #pragma pack(push, 1)
        struct Wire {
            uint64_t handle;
            uint64_t timestampUs;
            uint32_t pid;
            uint32_t width;
            uint32_t height;
            uint32_t slot;
            uint32_t format; // 1 = bgra
            uint32_t reserved;
        } msg{};
        #pragma pack(pop)
        static_assert(sizeof(Wire) == 40);
        msg.handle = reinterpret_cast<uint64_t>(slot.handle);
        msg.timestampUs = static_cast<uint64_t>(tsUs);
        msg.pid = GetCurrentProcessId();
        msg.width = w;
        msg.height = h;
        msg.slot = static_cast<uint32_t>(chosen);
        msg.format = 1;
        DWORD written = 0;
        if (!WriteFile(pipe_, &msg, sizeof(msg), &written, nullptr) || written != sizeof(msg)) {
            CloseHandle(pipe_);
            pipe_ = INVALID_HANDLE_VALUE;
            for (auto& s : slots_) s.inFlight = false;
            return;
        }
        slot.inFlight = true;
    }

    void close() {
        if (pipe_ != INVALID_HANDLE_VALUE) { CloseHandle(pipe_); pipe_ = INVALID_HANDLE_VALUE; }
        clearSlots();
        staging_.Reset();
        targetCtx_.Reset();
        targetDev_.Reset();
    }

private:
    struct Slot {
        ComPtr<ID3D11Texture2D> tex;
        HANDLE handle = nullptr;
        bool inFlight = false;
    };
    void ensureTargetDevice(ID3D11Device* captureDev) {
        if (targetChecked_) return;
        targetChecked_ = true;
        auto sep = targetGpuId_.find(':');
        if (sep == std::string::npos) return;
        const UINT wantVendor = static_cast<UINT>(std::strtoul(targetGpuId_.substr(0, sep).c_str(), nullptr, 16));
        const UINT wantDevice = static_cast<UINT>(std::strtoul(targetGpuId_.substr(sep + 1).c_str(), nullptr, 16));
        if (!wantVendor || !wantDevice) return;
        ComPtr<IDXGIDevice> dxgiDev;
        ComPtr<IDXGIAdapter> curAdapter;
        if (SUCCEEDED(captureDev->QueryInterface(IID_PPV_ARGS(&dxgiDev))) &&
            SUCCEEDED(dxgiDev->GetAdapter(&curAdapter))) {
            DXGI_ADAPTER_DESC desc{};
            if (SUCCEEDED(curAdapter->GetDesc(&desc)) &&
                desc.VendorId == wantVendor && desc.DeviceId == wantDevice) {
                return; // Already on Electron's rendering GPU: stay zero-copy!
            }
        }
        ComPtr<IDXGIFactory1> factory;
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return;
        for (UINT i = 0;; ++i) {
            ComPtr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapters1(i, &adapter) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_ADAPTER_DESC1 desc{};
            if (SUCCEEDED(adapter->GetDesc1(&desc)) &&
                desc.VendorId == wantVendor && desc.DeviceId == wantDevice) {
                D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
                if (SUCCEEDED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 2, D3D11_SDK_VERSION,
                        &targetDev_, nullptr, &targetCtx_))) {
                    crossGpu_ = true;
                }
                break;
            }
        }
    }
    void clearSlots() {
        for (auto& s : slots_) {
            if (s.handle) CloseHandle(s.handle);
        }
        slots_.clear();
    }
    std::string pipeName_, token_, targetGpuId_;
    HANDLE pipe_ = INVALID_HANDLE_VALUE;
    int64_t lastConnectAttempt_ = 0;
    std::vector<Slot> slots_;
    uint32_t width_ = 0, height_ = 0;
    int nextSlot_ = 0;
    bool targetChecked_ = false, crossGpu_ = false;
    ComPtr<ID3D11Device> targetDev_;
    ComPtr<ID3D11DeviceContext> targetCtx_;
    ComPtr<ID3D11Texture2D> staging_;
};

// --- HDR Detection & Windows SDR White Level ---
struct MonitorHdrInfo {
    bool isHdr = false;
    float sdrWhiteScale = 1.0f;
    bool sdrWhiteKnown = false; // false when sdrWhiteScale is only the fallback below
};

MonitorHdrInfo queryMonitorHdrInfo(HMONITOR monitor) {
    MonitorHdrInfo result;
    if (!monitor) return result;
    MONITORINFOEXW mi{};
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(monitor, &mi)) return result;

    ComPtr<IDXGIFactory1> factory;
    if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) && factory) {
        for (UINT ai = 0; ; ++ai) {
            ComPtr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapters1(ai, &adapter) == DXGI_ERROR_NOT_FOUND) break;
            for (UINT oi = 0; ; ++oi) {
                ComPtr<IDXGIOutput> out;
                if (adapter->EnumOutputs(oi, &out) == DXGI_ERROR_NOT_FOUND) break;
                ComPtr<IDXGIOutput6> out6;
                if (SUCCEEDED(out.As(&out6))) {
                    DXGI_OUTPUT_DESC1 desc1{};
                    if (SUCCEEDED(out6->GetDesc1(&desc1)) &&
                        (desc1.Monitor == monitor || wcscmp(desc1.DeviceName, mi.szDevice) == 0)) {
                        result.isHdr = (desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020);
                        break;
                    }
                }
            }
            if (result.isHdr) break;
        }
    }
    if (!result.isHdr) return result;

    result.sdrWhiteScale = 3.0f; // Fallback 240 nits (240 / 80) if DisplayConfig query fails
    UINT32 numPaths = 0, numModes = 0;
    if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &numPaths, &numModes) != ERROR_SUCCESS || !numPaths) {
        return result;
    }
    std::vector<DISPLAYCONFIG_PATH_INFO> paths(numPaths);
    std::vector<DISPLAYCONFIG_MODE_INFO> modes(numModes);
    if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &numPaths, paths.data(), &numModes, modes.data(), nullptr) != ERROR_SUCCESS) {
        return result;
    }
    for (UINT32 i = 0; i < numPaths; ++i) {
        DISPLAYCONFIG_SOURCE_DEVICE_NAME srcName{};
        srcName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        srcName.header.size = sizeof(srcName);
        srcName.header.adapterId = paths[i].sourceInfo.adapterId;
        srcName.header.id = paths[i].sourceInfo.id;
        if (DisplayConfigGetDeviceInfo(&srcName.header) != ERROR_SUCCESS) continue;
        if (wcscmp(srcName.viewGdiDeviceName, mi.szDevice) != 0) continue;

        DISPLAYCONFIG_SDR_WHITE_LEVEL whiteLevel{};
        whiteLevel.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL;
        whiteLevel.header.size = sizeof(whiteLevel);
        whiteLevel.header.adapterId = paths[i].targetInfo.adapterId;
        whiteLevel.header.id = paths[i].targetInfo.id;
        if (DisplayConfigGetDeviceInfo(&whiteLevel.header) == ERROR_SUCCESS && whiteLevel.SDRWhiteLevel > 0) {
            result.sdrWhiteScale = std::clamp(static_cast<float>(whiteLevel.SDRWhiteLevel) / 1000.0f, 1.0f, 10.0f);
            result.sdrWhiteKnown = true;
        }
        break;
    }
    return result;
}

// --- Reference white of an external OBS HDR share ---
// OBS keeps captured HDR desktops at their absolute luminance, so SDR content sits at the white
// level of whichever display OBS captures. The client tells us which display that is; we follow
// its Windows setting and stamp the level into the bitstream (see hdr-tone-map.hpp).
class ObsReferenceWhite {
public:
    ~ObsReferenceWhite() { stop(); }

    // monitorId: OBS "monitor_id" (display device interface path). obsSdrWhite: the level OBS
    // gives to SDR content, which applies when the captured display is not in HDR mode.
    void setSource(std::string monitorId, int obsSdrWhite) {
        {
            std::lock_guard lock(mu_);
            monitorId_ = std::move(monitorId);
            obsSdrWhite_ = screensh_hdr::isValidReferenceWhite(static_cast<float>(obsSdrWhite))
                ? static_cast<float>(obsSdrWhite) : 0.0f;
            changed_ = true;
        }
        if (!thread_.joinable()) thread_ = std::thread([this] { run(); });
        else cv_.notify_one();
    }

    void stop() {
        {
            std::lock_guard lock(mu_);
            stopping_ = true;
        }
        cv_.notify_one();
        if (thread_.joinable()) thread_.join();
    }

    // Returns the access unit to send: the original, or buffer_ with the level added. It goes
    // out with every key frame, right after a change, and once a second to heal lost frames.
    std::pair<const uint8_t*, size_t> stamp(VideoCodecType codec, const uint8_t* data, size_t size, bool isKey, int64_t nowMs) {
        const float nits = nits_.load(std::memory_order_relaxed);
        if (nits < 0.0f || (!isKey && nits == stampedNits_ && nowMs - stampedAtMs_ < 1000)) return {data, size};
        const auto kind = codec == kVideoCodecH265 ? screensh_hdr::Codec::hevc
            : codec == kVideoCodecAV1 ? screensh_hdr::Codec::av1 : screensh_hdr::Codec::none;
        if (!screensh_hdr::insertReferenceWhite(kind, data, size, nits, buffer_)) return {data, size};
        stampedNits_ = nits;
        stampedAtMs_ = nowMs;
        return {buffer_.data(), buffer_.size()};
    }

private:
    static float query(const std::string& monitorId, float obsSdrWhite) {
        if (monitorId.empty()) return obsSdrWhite;
        struct Search { std::wstring id; HMONITOR monitor = nullptr; } search{utf8ToWide(monitorId)};
        EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR monitor, HDC, LPRECT, LPARAM param) -> BOOL {
            auto& search = *reinterpret_cast<Search*>(param);
            MONITORINFOEXW info{};
            info.cbSize = sizeof(info);
            if (!GetMonitorInfoW(monitor, &info)) return TRUE;
            DISPLAY_DEVICEW device{};
            device.cb = sizeof(device);
            for (DWORD i = 0; EnumDisplayDevicesW(info.szDevice, i, &device, EDD_GET_DEVICE_INTERFACE_NAME); ++i) {
                if (_wcsicmp(device.DeviceID, search.id.c_str()) != 0) continue;
                search.monitor = monitor;
                return FALSE;
            }
            return TRUE;
        }, reinterpret_cast<LPARAM>(&search));
        if (!search.monitor) return 0.0f;
        const MonitorHdrInfo info = queryMonitorHdrInfo(search.monitor);
        if (!info.isHdr) return obsSdrWhite;
        return info.sdrWhiteKnown ? info.sdrWhiteScale * 80.0f : 0.0f;
    }

    void run() {
        std::unique_lock lock(mu_);
        while (!stopping_) {
            changed_ = false;
            const std::string monitorId = monitorId_;
            const float obsSdrWhite = obsSdrWhite_;
            lock.unlock();
            const float nits = query(monitorId, obsSdrWhite);
            if (nits_.exchange(nits, std::memory_order_relaxed) != nits)
                std::fprintf(stderr, "[NativePub] obs_reference_white=%.1f\n", nits);
            lock.lock();
            // The Windows SDR brightness slider may move while sharing.
            cv_.wait_for(lock, std::chrono::seconds(1), [&] { return stopping_ || changed_; });
        }
    }

    std::mutex mu_;
    std::condition_variable cv_;
    std::thread thread_;
    std::string monitorId_;
    float obsSdrWhite_ = 0.0f;
    bool changed_ = false, stopping_ = false;
    std::atomic<float> nits_{-1.0f}; // -1: nothing to announce, 0: unknown
    // Only the decode thread touches these.
    std::vector<uint8_t> buffer_;
    float stampedNits_ = -1.0f;
    int64_t stampedAtMs_ = 0;
};

// --- Capture interface ---
enum class CaptureStatus { ok, timeout, hdrFallback, error };

class CaptureSource {
public:
    virtual ~CaptureSource() = default;
    virtual CaptureStatus acquire(ComPtr<ID3D11Texture2D>& outTex, uint32_t& outW, uint32_t& outH, int timeoutMs) = 0;
    virtual void releaseFrame() {}
    virtual void setHdrMode(bool /*useHdr*/, float /*sdrWhiteScale*/) {}
    virtual const char* backendName() const = 0;
};

// --- DXGI Desktop Duplication Capture ---
class DxgiCapture : public CaptureSource {
public:
    DxgiCapture(ComPtr<ID3D11Device> device, ComPtr<ID3D11DeviceContext> ctx, ComPtr<IDXGIOutput1> output)
        : device_(std::move(device)), ctx_(std::move(ctx)), output_(std::move(output)) {}

    bool init(bool& isHdr) {
        isHdr = false;
        ComPtr<IDXGIOutput6> out6;
        if (SUCCEEDED(output_.As(&out6))) {
            DXGI_OUTPUT_DESC1 desc1{};
            if (SUCCEEDED(out6->GetDesc1(&desc1)) &&
                desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020) {
                isHdr = true;
            }
        }
        isHdr_ = isHdr;
        const HRESULT hr = createDuplication();
        if (FAILED(hr)) std::fprintf(stderr, "[NativePub] DuplicateOutput hr=0x%08lX\n", static_cast<unsigned long>(hr));
        return SUCCEEDED(hr);
    }

    void setHdrMode(bool useHdr, float sdrWhiteScale) override {
        sdrWhiteScale_ = std::clamp(sdrWhiteScale, 1.0f, 10.0f);
        if (useHdr != isHdr_) {
            isHdr_ = useHdr;
            dupl_.Reset();
            acquired_ = false;
        }
    }

    CaptureStatus acquire(ComPtr<ID3D11Texture2D>& outTex, uint32_t& outW, uint32_t& outH, int timeoutMs) override {
        if (!dupl_) {
            if (FAILED(createDuplication())) return CaptureStatus::error;
        }
        DXGI_OUTDUPL_FRAME_INFO info{};
        ComPtr<IDXGIResource> res;
        HRESULT hr = dupl_->AcquireNextFrame(static_cast<UINT>(timeoutMs), &info, &res);
        if (hr == DXGI_ERROR_WAIT_TIMEOUT) return CaptureStatus::timeout;
        if (hr == DXGI_ERROR_ACCESS_LOST) {
            dupl_.Reset();
            return CaptureStatus::timeout;
        }
        if (FAILED(hr) || !res) return CaptureStatus::error;
        acquired_ = true;
        ComPtr<ID3D11Texture2D> tex;
        if (FAILED(res.As(&tex))) { releaseFrame(); return CaptureStatus::error; }
        D3D11_TEXTURE2D_DESC desc{};
        tex->GetDesc(&desc);
        if (info.LastMouseUpdateTime.QuadPart != 0) {
            pointerVisible_ = (info.PointerPosition.Visible != FALSE);
            pointerPos_ = info.PointerPosition.Position;
        }
        if (info.PointerShapeBufferSize > 0) {
            pointerShapeBuf_.resize(info.PointerShapeBufferSize);
            UINT reqSize = 0;
            if (SUCCEEDED(dupl_->GetFramePointerShape(info.PointerShapeBufferSize,
                    pointerShapeBuf_.data(), &reqSize, &pointerShapeInfo_))) {
                hasPointerShape_ = true;
                cursorShapeDirty_ = true;
            }
        }
        outTex = std::move(tex);
        outW = desc.Width;
        outH = desc.Height;
        if (pointerVisible_ && hasPointerShape_ &&
            (desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)) {
            composePointer(outTex, desc);
        }
        return CaptureStatus::ok;
    }

    void releaseFrame() override {
        if (acquired_ && dupl_) dupl_->ReleaseFrame();
        acquired_ = false;
    }

    const char* backendName() const override { return "dxgi"; }

private:
    bool ensureCursorPipeline() {
        if (cursorPipelineReady_) return true;
        static constexpr const char* kCursorVs = R"(
struct VSOut { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
VSOut main(uint id : SV_VertexID) {
    VSOut o;
    float2 uv = float2((id << 1) & 2, id & 2);
    o.uv = uv;
    o.pos = float4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
    return o;
})";
        static constexpr const char* kCursorPs = R"(
cbuffer CursorParams : register(b0) {
    float cursorScale;
    float isLinear;
    float2 pad;
};
Texture2D cursorTex : register(t0);
SamplerState samp : register(s0);
float3 srgbToLinear(float3 c) {
    float3 lo = c / 12.92;
    float3 hi = pow(max((c + 0.055) / 1.055, 0.0), 2.4);
    return lerp(lo, hi, step(0.04045, c));
}
float4 main(float4 pos : SV_Position, float2 uv : TEXCOORD0) : SV_Target {
    float4 c = cursorTex.Sample(samp, uv);
    if (isLinear > 0.5) {
        c.rgb = srgbToLinear(saturate(c.rgb)) * cursorScale;
    }
    return c;
})";
        ComPtr<ID3DBlob> vsBlob, psBlob;
        if (FAILED(D3DCompile(kCursorVs, std::strlen(kCursorVs), nullptr, nullptr, nullptr,
                              "main", "vs_4_0", 0, 0, &vsBlob, nullptr))) return false;
        if (FAILED(D3DCompile(kCursorPs, std::strlen(kCursorPs), nullptr, nullptr, nullptr,
                              "main", "ps_4_0", 0, 0, &psBlob, nullptr))) return false;
        if (FAILED(device_->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &cursorVs_))) return false;
        if (FAILED(device_->CreatePixelShader(psBlob->GetBufferPointer(), psBlob->GetBufferSize(), nullptr, &cursorPs_))) return false;

        D3D11_BUFFER_DESC cbDesc{};
        cbDesc.ByteWidth = 16;
        cbDesc.Usage = D3D11_USAGE_DEFAULT;
        cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        if (FAILED(device_->CreateBuffer(&cbDesc, nullptr, &cursorCb_))) return false;

        D3D11_SAMPLER_DESC sampDesc{};
        sampDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
        sampDesc.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampDesc.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampDesc.MaxLOD = D3D11_FLOAT32_MAX;
        if (FAILED(device_->CreateSamplerState(&sampDesc, &cursorSampler_))) return false;

        D3D11_BLEND_DESC alphaDesc{};
        alphaDesc.RenderTarget[0].BlendEnable = TRUE;
        alphaDesc.RenderTarget[0].SrcBlend = D3D11_BLEND_SRC_ALPHA;
        alphaDesc.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
        alphaDesc.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
        alphaDesc.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
        alphaDesc.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
        alphaDesc.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        alphaDesc.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        if (FAILED(device_->CreateBlendState(&alphaDesc, &blendAlpha_))) return false;

        D3D11_BLEND_DESC invertDesc{};
        invertDesc.RenderTarget[0].BlendEnable = TRUE;
        invertDesc.RenderTarget[0].SrcBlend = D3D11_BLEND_INV_DEST_COLOR;
        invertDesc.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_COLOR;
        invertDesc.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
        invertDesc.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ZERO;
        invertDesc.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_ONE;
        invertDesc.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        invertDesc.RenderTarget[0].RenderTargetWriteMask =
            D3D11_COLOR_WRITE_ENABLE_RED | D3D11_COLOR_WRITE_ENABLE_GREEN | D3D11_COLOR_WRITE_ENABLE_BLUE;
        if (FAILED(device_->CreateBlendState(&invertDesc, &blendInvert_))) return false;

        D3D11_RASTERIZER_DESC rastDesc{};
        rastDesc.FillMode = D3D11_FILL_SOLID;
        rastDesc.CullMode = D3D11_CULL_NONE;
        rastDesc.ScissorEnable = TRUE;
        rastDesc.DepthClipEnable = TRUE;
        if (FAILED(device_->CreateRasterizerState(&rastDesc, &cursorRast_))) return false;

        cursorPipelineReady_ = true;
        return true;
    }

    bool updateCursorTextures(UINT ptrW, UINT ptrH) {
        if (!cursorShapeDirty_) return true;
        cursorShapeDirty_ = false;
        const size_t pxCount = static_cast<size_t>(ptrW) * ptrH;
        std::vector<uint32_t> alphaBuf(pxCount, 0);
        std::vector<uint32_t> invertBuf(pxCount, 0);
        bool hasAlpha = false;
        bool hasInvert = false;
        const UINT pitch = pointerShapeInfo_.Pitch;

        for (UINT sy = 0; sy < ptrH; ++sy) {
            for (UINT sx = 0; sx < ptrW; ++sx) {
                const size_t outIdx = static_cast<size_t>(sy) * ptrW + sx;
                if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
                    const size_t idx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx) * 4;
                    if (idx + 4 > pointerShapeBuf_.size()) continue;
                    uint32_t sp = 0;
                    std::memcpy(&sp, pointerShapeBuf_.data() + idx, 4);
                    if ((sp >> 24) != 0) {
                        alphaBuf[outIdx] = sp;
                        hasAlpha = true;
                    }
                } else if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
                    const size_t idx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx) * 4;
                    if (idx + 4 > pointerShapeBuf_.size()) continue;
                    uint32_t sp = 0;
                    std::memcpy(&sp, pointerShapeBuf_.data() + idx, 4);
                    if ((sp >> 24) != 0) {
                        invertBuf[outIdx] = sp | 0xFF000000u;
                        hasInvert = true;
                    } else {
                        alphaBuf[outIdx] = sp | 0xFF000000u;
                        hasAlpha = true;
                    }
                } else if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
                    const size_t andIdx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx / 8);
                    const size_t xorIdx = static_cast<size_t>(sy + ptrH) * pitch + static_cast<size_t>(sx / 8);
                    if (xorIdx >= pointerShapeBuf_.size()) continue;
                    const uint8_t bit = static_cast<uint8_t>(0x80 >> (sx & 7));
                    const bool andBit = (pointerShapeBuf_[andIdx] & bit) != 0;
                    const bool xorBit = (pointerShapeBuf_[xorIdx] & bit) != 0;
                    if (andBit && !xorBit) continue;
                    if (andBit && xorBit) {
                        invertBuf[outIdx] = 0xFFFFFFFFu;
                        hasInvert = true;
                    } else if (!andBit && xorBit) {
                        alphaBuf[outIdx] = 0xFFFFFFFFu;
                        hasAlpha = true;
                    } else {
                        alphaBuf[outIdx] = 0xFF000000u;
                        hasAlpha = true;
                    }
                }
            }
        }

        cursorHasAlpha_ = hasAlpha;
        cursorHasInvert_ = hasInvert;
        if (!hasAlpha && !hasInvert) return true;

        auto ensureTex = [&](ComPtr<ID3D11Texture2D>& tex, ComPtr<ID3D11ShaderResourceView>& srv,
                             const std::vector<uint32_t>& data, bool needed) -> bool {
            if (!needed) return true;
            if (!tex || cursorTexW_ != ptrW || cursorTexH_ != ptrH) {
                tex.Reset();
                srv.Reset();
                D3D11_TEXTURE2D_DESC tdesc{};
                tdesc.Width = ptrW;
                tdesc.Height = ptrH;
                tdesc.MipLevels = 1;
                tdesc.ArraySize = 1;
                tdesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                tdesc.SampleDesc.Count = 1;
                tdesc.Usage = D3D11_USAGE_DEFAULT;
                tdesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                if (FAILED(device_->CreateTexture2D(&tdesc, nullptr, &tex))) return false;
                if (FAILED(device_->CreateShaderResourceView(tex.Get(), nullptr, &srv))) return false;
            }
            ctx_->UpdateSubresource(tex.Get(), 0, nullptr, data.data(), ptrW * 4, 0);
            return true;
        };

        if (!ensureTex(cursorAlphaTex_, cursorAlphaSrv_, alphaBuf, hasAlpha)) return false;
        if (!ensureTex(cursorInvertTex_, cursorInvertSrv_, invertBuf, hasInvert)) return false;
        cursorTexW_ = ptrW;
        cursorTexH_ = ptrH;
        return true;
    }

    void composePointer(ComPtr<ID3D11Texture2D>& frameTex, const D3D11_TEXTURE2D_DESC& desc) {
        const LONG ptrW = static_cast<LONG>(pointerShapeInfo_.Width);
        const LONG ptrH = pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME
            ? static_cast<LONG>(pointerShapeInfo_.Height / 2)
            : static_cast<LONG>(pointerShapeInfo_.Height);
        if (ptrW <= 0 || ptrH <= 0) return;
        const LONG x0 = std::max<LONG>(0, pointerPos_.x);
        const LONG y0 = std::max<LONG>(0, pointerPos_.y);
        const LONG x1 = std::min<LONG>(static_cast<LONG>(desc.Width), pointerPos_.x + ptrW);
        const LONG y1 = std::min<LONG>(static_cast<LONG>(desc.Height), pointerPos_.y + ptrH);
        if (x1 <= x0 || y1 <= y0) return;

        if (!ensureCursorPipeline()) return;
        if (!updateCursorTextures(static_cast<UINT>(ptrW), static_cast<UINT>(ptrH))) return;
        if (!cursorHasAlpha_ && !cursorHasInvert_) return;

        if (!composedTex_ || composedW_ != desc.Width || composedH_ != desc.Height || composedFormat_ != desc.Format) {
            D3D11_TEXTURE2D_DESC cdesc = desc;
            cdesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            cdesc.MiscFlags = 0;
            cdesc.Usage = D3D11_USAGE_DEFAULT;
            cdesc.CPUAccessFlags = 0;
            composedTex_.Reset();
            composedRtv_.Reset();
            if (FAILED(device_->CreateTexture2D(&cdesc, nullptr, &composedTex_))) return;
            if (FAILED(device_->CreateRenderTargetView(composedTex_.Get(), nullptr, &composedRtv_))) {
                composedTex_.Reset();
                return;
            }
            composedW_ = desc.Width;
            composedH_ = desc.Height;
            composedFormat_ = desc.Format;
        }

        struct CursorParams {
            float cursorScale;
            float isLinear;
            float pad0;
            float pad1;
        };
        const bool isFp16 = (desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT);
        const CursorParams cparams{isFp16 ? sdrWhiteScale_ : 1.0f, isFp16 ? 1.0f : 0.0f, 0.0f, 0.0f};
        ctx_->UpdateSubresource(cursorCb_.Get(), 0, nullptr, &cparams, 0, 0);

        ctx_->CopyResource(composedTex_.Get(), frameTex.Get());

        ID3D11RenderTargetView* rtv = composedRtv_.Get();
        ctx_->OMSetRenderTargets(1, &rtv, nullptr);
        D3D11_VIEWPORT vp{
            static_cast<float>(pointerPos_.x), static_cast<float>(pointerPos_.y),
            static_cast<float>(ptrW), static_cast<float>(ptrH), 0.0f, 1.0f
        };
        ctx_->RSSetViewports(1, &vp);
        D3D11_RECT scissor{x0, y0, x1, y1};
        ctx_->RSSetScissorRects(1, &scissor);
        ctx_->RSSetState(cursorRast_.Get());
        ctx_->IASetInputLayout(nullptr);
        ctx_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx_->VSSetShader(cursorVs_.Get(), nullptr, 0);
        ctx_->PSSetShader(cursorPs_.Get(), nullptr, 0);
        ID3D11Buffer* ccb = cursorCb_.Get();
        ctx_->PSSetConstantBuffers(0, 1, &ccb);
        ID3D11SamplerState* samp = cursorSampler_.Get();
        ctx_->PSSetSamplers(0, 1, &samp);

        if (cursorHasAlpha_ && cursorAlphaSrv_) {
            ID3D11ShaderResourceView* srv = cursorAlphaSrv_.Get();
            ctx_->PSSetShaderResources(0, 1, &srv);
            ctx_->OMSetBlendState(blendAlpha_.Get(), nullptr, 0xFFFFFFFFu);
            ctx_->Draw(3, 0);
        }
        if (cursorHasInvert_ && cursorInvertSrv_) {
            ID3D11ShaderResourceView* srv = cursorInvertSrv_.Get();
            ctx_->PSSetShaderResources(0, 1, &srv);
            ctx_->OMSetBlendState(blendInvert_.Get(), nullptr, 0x00FFFFFFu);
            ctx_->Draw(3, 0);
        }

        ID3D11ShaderResourceView* nullSrv = nullptr;
        ID3D11RenderTargetView* nullRtv = nullptr;
        ctx_->PSSetShaderResources(0, 1, &nullSrv);
        ctx_->OMSetRenderTargets(1, &nullRtv, nullptr);
        ctx_->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFFu);
        ctx_->RSSetState(nullptr);
        frameTex = composedTex_;
    }

    HRESULT createDuplication() {
        if (isHdr_) {
            ComPtr<IDXGIOutput5> out5;
            if (SUCCEEDED(output_.As(&out5)) && out5) {
                const DXGI_FORMAT formats[] = {
                    DXGI_FORMAT_R16G16B16A16_FLOAT,
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                };
                if (SUCCEEDED(out5->DuplicateOutput1(device_.Get(), 0, 2, formats, &dupl_))) {
                    return S_OK;
                }
            }
        }
        return output_->DuplicateOutput(device_.Get(), &dupl_);
    }

    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> ctx_;
    ComPtr<IDXGIOutput1> output_;
    ComPtr<IDXGIOutputDuplication> dupl_;
    bool isHdr_ = false;
    float sdrWhiteScale_ = 1.0f;
    bool acquired_ = false;
    std::vector<uint8_t> pointerShapeBuf_;
    DXGI_OUTDUPL_POINTER_SHAPE_INFO pointerShapeInfo_{};
    POINT pointerPos_{};
    bool pointerVisible_ = false;
    bool hasPointerShape_ = false;
    bool cursorShapeDirty_ = false;
    bool cursorPipelineReady_ = false;
    bool cursorHasAlpha_ = false;
    bool cursorHasInvert_ = false;
    ComPtr<ID3D11Texture2D> composedTex_;
    ComPtr<ID3D11RenderTargetView> composedRtv_;
    ComPtr<ID3D11VertexShader> cursorVs_;
    ComPtr<ID3D11PixelShader> cursorPs_;
    ComPtr<ID3D11Buffer> cursorCb_;
    ComPtr<ID3D11SamplerState> cursorSampler_;
    ComPtr<ID3D11BlendState> blendAlpha_;
    ComPtr<ID3D11BlendState> blendInvert_;
    ComPtr<ID3D11RasterizerState> cursorRast_;
    ComPtr<ID3D11Texture2D> cursorAlphaTex_;
    ComPtr<ID3D11ShaderResourceView> cursorAlphaSrv_;
    ComPtr<ID3D11Texture2D> cursorInvertTex_;
    ComPtr<ID3D11ShaderResourceView> cursorInvertSrv_;
    UINT composedW_ = 0, composedH_ = 0;
    DXGI_FORMAT composedFormat_ = DXGI_FORMAT_UNKNOWN;
    UINT cursorTexW_ = 0, cursorTexH_ = 0;
};

// --- Windows.Graphics.Capture (Window & Monitor fallback) ---
class WgcCapture : public CaptureSource {
public:
    WgcCapture(ComPtr<ID3D11Device> device, ComPtr<ID3D11DeviceContext> ctx)
        : device_(std::move(device)), ctx_(std::move(ctx)) {
        frameEvent_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    }
    ~WgcCapture() override {
        if (session_) {
            ComPtr<ABI::Windows::Foundation::IClosable> closable;
            if (SUCCEEDED(session_.As(&closable))) closable->Close();
        }
        if (pool_) {
            if (token_.value) pool_->remove_FrameArrived(token_);
            ComPtr<ABI::Windows::Foundation::IClosable> closable;
            if (SUCCEEDED(pool_.As(&closable))) closable->Close();
        }
        if (frameEvent_) CloseHandle(frameEvent_);
    }

    bool init(HWND hwnd, HMONITOR monitor, bool useHdrFp16 = false) {
        useHdrFp16_ = useHdrFp16;
        RoInitialize(RO_INIT_MULTITHREADED);
        ComPtr<IDXGIDevice> dxgiDevice;
        HRESULT hr = device_.As(&dxgiDevice);
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] dxgiDevice hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        ComPtr<IInspectable> inspectable;
        hr = CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.Get(), &inspectable);
        if (FAILED(hr) || FAILED(inspectable.As(&d3dDevice_))) { std::fprintf(stderr, "[WGC] d3dDevice hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        HSTRING hClass = nullptr;
        const wchar_t* className = RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem;
        if (FAILED(WindowsCreateString(className, static_cast<UINT32>(wcslen(className)), &hClass))) return false;
        ComPtr<IGraphicsCaptureItemInterop> interop;
        hr = RoGetActivationFactory(hClass, IID_PPV_ARGS(&interop));
        WindowsDeleteString(hClass);
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] interop hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        if (hwnd) hr = interop->CreateForWindow(hwnd, IID_PPV_ARGS(&item_));
        else hr = interop->CreateForMonitor(monitor, IID_PPV_ARGS(&item_));
        if (FAILED(hr) || !item_) {
            std::fprintf(stderr, "[WGC] CreateFor* hr=0x%08lX hwnd=%p mon=%p\n",
                static_cast<unsigned long>(hr), static_cast<void*>(hwnd), static_cast<void*>(monitor));
            return false;
        }

        if (FAILED(item_->get_Size(&size_)) || size_.Width <= 0 || size_.Height <= 0) {
            if (hwnd && IsIconic(hwnd)) {
                WINDOWPLACEMENT wp{sizeof(wp)};
                if (GetWindowPlacement(hwnd, &wp)) {
                    size_.Width = std::max<INT32>(16, wp.rcNormalPosition.right - wp.rcNormalPosition.left);
                    size_.Height = std::max<INT32>(16, wp.rcNormalPosition.bottom - wp.rcNormalPosition.top);
                }
            }
            if (size_.Width <= 0 || size_.Height <= 0) {
                std::fprintf(stderr, "[WGC] size %dx%d\n", size_.Width, size_.Height);
                return false;
            }
        }

        HSTRING hPoolClass = nullptr;
        const wchar_t* poolName = RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool;
        if (FAILED(WindowsCreateString(poolName, static_cast<UINT32>(wcslen(poolName)), &hPoolClass))) return false;
        ComPtr<WGC::IDirect3D11CaptureFramePoolStatics2> poolStatics;
        hr = RoGetActivationFactory(hPoolClass, IID_PPV_ARGS(&poolStatics));
        WindowsDeleteString(hPoolClass);
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] poolStatics hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        hr = poolStatics->CreateFreeThreaded(
            d3dDevice_.Get(),
            pixelFormat(),
            3,
            size_,
            &pool_);
        if ((FAILED(hr) || !pool_) && useHdrFp16_) {
            useHdrFp16_ = false;
            hr = poolStatics->CreateFreeThreaded(
                d3dDevice_.Get(),
                pixelFormat(),
                3,
                size_,
                &pool_);
        }
        if (FAILED(hr) || !pool_) { std::fprintf(stderr, "[WGC] CreateFreeThreaded hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        class WgcFrameHandler final
            : public ABI::Windows::Foundation::ITypedEventHandler<WGC::Direct3D11CaptureFramePool*, IInspectable*> {
        public:
            explicit WgcFrameHandler(HANDLE ev) : ev_(ev) {}
            ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
            ULONG STDMETHODCALLTYPE Release() override {
                const ULONG v = --refs_;
                if (!v) delete this;
                return v;
            }
            HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
                if (!ppv) return E_POINTER;
                if (riid == IID_IUnknown ||
                    riid == __uuidof(ABI::Windows::Foundation::ITypedEventHandler<WGC::Direct3D11CaptureFramePool*, IInspectable*>) ||
                    riid == IID_IAgileObject) {
                    *ppv = static_cast<ABI::Windows::Foundation::ITypedEventHandler<WGC::Direct3D11CaptureFramePool*, IInspectable*>*>(this);
                    AddRef();
                    return S_OK;
                }
                *ppv = nullptr;
                return E_NOINTERFACE;
            }
            HRESULT STDMETHODCALLTYPE Invoke(WGC::IDirect3D11CaptureFramePool*, IInspectable*) override {
                SetEvent(ev_);
                return S_OK;
            }
        private:
            std::atomic<ULONG> refs_{1};
            HANDLE ev_;
        };
        auto* handler = new WgcFrameHandler(frameEvent_);
        hr = pool_->add_FrameArrived(handler, &token_);
        handler->Release();
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] add_FrameArrived hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        hr = pool_->CreateCaptureSession(item_.Get(), &session_);
        if (FAILED(hr) || !session_) { std::fprintf(stderr, "[WGC] CreateCaptureSession hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        {
            static std::once_flag borderAccessFlag;
            std::call_once(borderAccessFlag, [] {
                HSTRING hAccessClass = nullptr;
                const wchar_t* accessName = RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureAccess;
                if (SUCCEEDED(WindowsCreateString(accessName, static_cast<UINT32>(wcslen(accessName)), &hAccessClass))) {
                    ComPtr<WGC::IGraphicsCaptureAccessStatics> accessStatics;
                    if (SUCCEEDED(RoGetActivationFactory(hAccessClass, IID_PPV_ARGS(&accessStatics))) && accessStatics) {
                        ComPtr<ABI::Windows::Foundation::IAsyncOperation<ABI::Windows::Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus>> op;
                        if (SUCCEEDED(accessStatics->RequestAccessAsync(WGC::GraphicsCaptureAccessKind_Borderless, &op)) && op) {
                            ComPtr<IAsyncInfo> info;
                            if (SUCCEEDED(op.As(&info)) && info) {
                                AsyncStatus st = AsyncStatus::Started;
                                for (int i = 0; i < 50 && SUCCEEDED(info->get_Status(&st)) && st == AsyncStatus::Started; ++i) {
                                    Sleep(2);
                                }
                            }
                        }
                    }
                    WindowsDeleteString(hAccessClass);
                }
            });
            ComPtr<WGC::IGraphicsCaptureSession3> session3;
            if (SUCCEEDED(session_.As(&session3)) && session3) {
                session3->put_IsBorderRequired(FALSE);
            }
            // Match Sunshine's MinUpdateInterval(4ms) via IGraphicsCaptureSession5 (Win11 24H2+ / SDK-independent).
            struct __declspec(uuid("67C0EA62-1F85-5061-925A-239BE0AC09CB")) IGraphicsCaptureSession5Compat : IInspectable {
                virtual HRESULT STDMETHODCALLTYPE get_MinUpdateInterval(ABI::Windows::Foundation::TimeSpan* value) = 0;
                virtual HRESULT STDMETHODCALLTYPE put_MinUpdateInterval(ABI::Windows::Foundation::TimeSpan value) = 0;
            };
            ComPtr<IGraphicsCaptureSession5Compat> session5;
            if (SUCCEEDED(session_.As(&session5)) && session5) {
                ABI::Windows::Foundation::TimeSpan ts{40000}; // 4ms in 100ns units (250Hz cap)
                session5->put_MinUpdateInterval(ts);
            }
        }
        hr = session_->StartCapture();
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] StartCapture hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        return true;
    }

    void setHdrMode(bool useHdr, float) override {
        if (useHdr == useHdrFp16_ || !pool_ || !d3dDevice_ || size_.Width <= 0 || size_.Height <= 0) return;
        const auto nextFmt = useHdr
            ? WGD::DirectXPixelFormat_R16G16B16A16Float
            : WGD::DirectXPixelFormat_B8G8R8A8UIntNormalized;
        if (SUCCEEDED(pool_->Recreate(d3dDevice_.Get(), nextFmt, 3, size_))) {
            useHdrFp16_ = useHdr;
        }
    }

    CaptureStatus acquire(ComPtr<ID3D11Texture2D>& outTex, uint32_t& outW, uint32_t& outH, int timeoutMs) override {
        ComPtr<WGC::IDirect3D11CaptureFrame> frame;
        HRESULT hr = pool_->TryGetNextFrame(&frame);
        if (FAILED(hr) || !frame) {
            if (WaitForSingleObject(frameEvent_, static_cast<DWORD>(timeoutMs)) != WAIT_OBJECT_0)
                return CaptureStatus::timeout;
            hr = pool_->TryGetNextFrame(&frame);
            if (FAILED(hr) || !frame) return CaptureStatus::timeout;
        }
        // Drain to latest frame for lowest latency
        for (;;) {
            ComPtr<WGC::IDirect3D11CaptureFrame> newer;
            if (FAILED(pool_->TryGetNextFrame(&newer)) || !newer) break;
            frame = std::move(newer);
        }
        ABI::Windows::Graphics::SizeInt32 contentSize{};
        if (SUCCEEDED(frame->get_ContentSize(&contentSize)) &&
            contentSize.Width > 0 && contentSize.Height > 0 &&
            (contentSize.Width != size_.Width || contentSize.Height != size_.Height)) {
            size_ = contentSize;
            pool_->Recreate(d3dDevice_.Get(), pixelFormat(), 3, size_);
        }
        ComPtr<WGD3D::IDirect3DSurface> surface;
        ComPtr<Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
        ComPtr<ID3D11Texture2D> tex;
        if (FAILED(frame->get_Surface(&surface)) || !surface ||
            FAILED(surface.As(&access)) ||
            FAILED(access->GetInterface(IID_PPV_ARGS(&tex))) || !tex) {
            return CaptureStatus::error;
        }
        D3D11_TEXTURE2D_DESC desc{};
        tex->GetDesc(&desc);
        currentFrame_ = std::move(frame);
        outTex = std::move(tex);
        outW = std::min<uint32_t>(desc.Width, static_cast<uint32_t>(size_.Width));
        outH = std::min<uint32_t>(desc.Height, static_cast<uint32_t>(size_.Height));
        return CaptureStatus::ok;
    }

    void releaseFrame() override {
        currentFrame_.Reset();
    }

    const char* backendName() const override { return "wgc"; }

private:
    WGD::DirectXPixelFormat pixelFormat() const {
        return useHdrFp16_
            ? WGD::DirectXPixelFormat_R16G16B16A16Float
            : WGD::DirectXPixelFormat_B8G8R8A8UIntNormalized;
    }

    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> ctx_;
    ComPtr<WGD3D::IDirect3DDevice> d3dDevice_;
    ComPtr<WGC::IGraphicsCaptureItem> item_;
    ComPtr<WGC::IDirect3D11CaptureFramePool> pool_;
    ComPtr<WGC::IGraphicsCaptureSession> session_;
    ComPtr<WGC::IDirect3D11CaptureFrame> currentFrame_;
    ABI::Windows::Graphics::SizeInt32 size_{};
    EventRegistrationToken token_{};
    HANDLE frameEvent_ = nullptr;
    bool useHdrFp16_ = false;
};

// --- GPU HDR -> SDR Tone Mapping (FP16 scRGB / 10-bit PQ BT.2020 -> BGRA8 sRGB) ---
class HdrToneMapper {
public:
    ID3D11Texture2D* convert(ID3D11Device* dev, ID3D11DeviceContext* ctx, ID3D11Texture2D* srcTex,
                             DXGI_FORMAT srcFormat, uint32_t w, uint32_t h, float sdrWhiteScale) {
        if (!dev || !ctx || !srcTex || !w || !h) return nullptr;
        if (srcFormat != DXGI_FORMAT_R16G16B16A16_FLOAT && srcFormat != DXGI_FORMAT_R10G10B10A2_UNORM) {
            return nullptr;
        }
        if (!ensurePipeline(dev)) return nullptr;

        D3D11_TEXTURE2D_DESC srcDesc{};
        srcTex->GetDesc(&srcDesc);
        const UINT texW = std::min<UINT>(w, srcDesc.Width);
        const UINT texH = std::min<UINT>(h, srcDesc.Height);
        if (!texW || !texH) return nullptr;

        if (!outTex_ || outW_ != texW || outH_ != texH) {
            outTex_.Reset();
            outRtv_.Reset();
            D3D11_TEXTURE2D_DESC odesc{};
            odesc.Width = texW;
            odesc.Height = texH;
            odesc.MipLevels = 1;
            odesc.ArraySize = 1;
            odesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            odesc.SampleDesc.Count = 1;
            odesc.Usage = D3D11_USAGE_DEFAULT;
            odesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            if (FAILED(dev->CreateTexture2D(&odesc, nullptr, &outTex_))) return nullptr;
            if (FAILED(dev->CreateRenderTargetView(outTex_.Get(), nullptr, &outRtv_))) {
                outTex_.Reset();
                return nullptr;
            }
            outW_ = texW;
            outH_ = texH;
        }

        ComPtr<ID3D11ShaderResourceView> srv;
        D3D11_SHADER_RESOURCE_VIEW_DESC srvDesc{};
        srvDesc.Format = srcDesc.Format;
        srvDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        srvDesc.Texture2D.MipLevels = 1;
        if (FAILED(dev->CreateShaderResourceView(srcTex, &srvDesc, &srv))) return nullptr;

        struct ToneMapParams {
            float sdrWhiteScale;
            uint32_t inputMode;
            float knee;
            float pad;
        };
        const ToneMapParams params{
            std::clamp(sdrWhiteScale, 1.0f, 10.0f),
            srcFormat == DXGI_FORMAT_R10G10B10A2_UNORM ? 1u : 0u,
            0.80f,
            0.0f
        };
        ctx->UpdateSubresource(cb_.Get(), 0, nullptr, &params, 0, 0);

        ID3D11RenderTargetView* rtv = outRtv_.Get();
        ctx->OMSetRenderTargets(1, &rtv, nullptr);
        D3D11_VIEWPORT vp{0.0f, 0.0f, static_cast<float>(texW), static_cast<float>(texH), 0.0f, 1.0f};
        ctx->RSSetViewports(1, &vp);
        ctx->RSSetState(rast_.Get());
        ctx->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFFu);
        ctx->IASetInputLayout(nullptr);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->VSSetShader(vs_.Get(), nullptr, 0);
        ctx->PSSetShader(ps_.Get(), nullptr, 0);
        ID3D11Buffer* cb = cb_.Get();
        ctx->PSSetConstantBuffers(0, 1, &cb);
        ID3D11ShaderResourceView* srvPtr = srv.Get();
        ctx->PSSetShaderResources(0, 1, &srvPtr);
        ctx->Draw(3, 0);

        ID3D11ShaderResourceView* nullSrv = nullptr;
        ID3D11RenderTargetView* nullRtv = nullptr;
        ctx->PSSetShaderResources(0, 1, &nullSrv);
        ctx->OMSetRenderTargets(1, &nullRtv, nullptr);
        ctx->RSSetState(nullptr);
        return outTex_.Get();
    }

private:
    bool ensurePipeline(ID3D11Device* dev) {
        if (ready_) return true;
        if (initAttempted_) return false;
        initAttempted_ = true;

        static constexpr const char* kVs = R"(
float4 main(uint id : SV_VertexID) : SV_Position {
    float2 uv = float2((id << 1) & 2, id & 2);
    return float4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
})";
        static constexpr const char* kPs = R"(
cbuffer Params : register(b0) {
    float sdrWhiteScale;
    uint inputMode;
    float knee;
    float pad;
};
Texture2D<float4> srcTex : register(t0);

float3 pqToNits(float3 v) {
    float m1 = 0.1593017578125;
    float m2 = 78.84375;
    float c1 = 0.8359375;
    float c2 = 18.8515625;
    float c3 = 18.6875;
    float3 p = pow(max(v, 0.0), 1.0 / m2);
    float3 num = max(p - c1, 0.0);
    float3 den = max(c2 - c3 * p, 1e-6);
    return pow(num / den, 1.0 / m1) * 10000.0;
}

float3 bt2020To709(float3 c) {
    return float3(
         1.6604910 * c.r - 0.5876411 * c.g - 0.0728499 * c.b,
        -0.1245505 * c.r + 1.1328999 * c.g - 0.0083494 * c.b,
        -0.0181508 * c.r - 0.1005789 * c.g + 1.1187297 * c.b
    );
}

float3 linearToSrgb(float3 c) {
    c = saturate(c);
    float3 lo = c * 12.92;
    float3 hi = 1.055 * pow(max(c, 0.0), 1.0 / 2.4) - 0.055;
    return lerp(lo, hi, step(0.0031308, c));
}

float4 main(float4 pos : SV_Position) : SV_Target {
    float4 texel = srcTex.Load(int3(int2(pos.xy), 0));
    float3 linearRgb;
    if (inputMode == 1) {
        float3 nits2020 = pqToNits(saturate(texel.rgb));
        float3 nits709 = max(bt2020To709(nits2020), 0.0);
        linearRgb = nits709 / (max(sdrWhiteScale, 1.0) * 80.0);
    } else {
        linearRgb = max(texel.rgb, 0.0) / max(sdrWhiteScale, 1.0);
    }
    float m = max(linearRgb.r, max(linearRgb.g, linearRgb.b));
    if (m > knee) {
        float d = m - knee;
        float s = 1.0 - knee;
        float mapped = knee + s * (d / (d + s));
        linearRgb *= (mapped / m);
    }
    return float4(linearToSrgb(linearRgb), 1.0);
})";
        ComPtr<ID3DBlob> vsBlob, psBlob;
        if (FAILED(D3DCompile(kVs, std::strlen(kVs), nullptr, nullptr, nullptr,
                              "main", "vs_4_0", 0, 0, &vsBlob, nullptr))) return false;
        if (FAILED(D3DCompile(kPs, std::strlen(kPs), nullptr, nullptr, nullptr,
                              "main", "ps_4_0", 0, 0, &psBlob, nullptr))) return false;
        if (FAILED(dev->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &vs_))) return false;
        if (FAILED(dev->CreatePixelShader(psBlob->GetBufferPointer(), psBlob->GetBufferSize(), nullptr, &ps_))) return false;

        D3D11_BUFFER_DESC cbDesc{};
        cbDesc.ByteWidth = 16;
        cbDesc.Usage = D3D11_USAGE_DEFAULT;
        cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        if (FAILED(dev->CreateBuffer(&cbDesc, nullptr, &cb_))) return false;

        D3D11_RASTERIZER_DESC rastDesc{};
        rastDesc.FillMode = D3D11_FILL_SOLID;
        rastDesc.CullMode = D3D11_CULL_NONE;
        rastDesc.DepthClipEnable = TRUE;
        if (FAILED(dev->CreateRasterizerState(&rastDesc, &rast_))) return false;

        ready_ = true;
        return true;
    }

    bool ready_ = false;
    bool initAttempted_ = false;
    ComPtr<ID3D11VertexShader> vs_;
    ComPtr<ID3D11PixelShader> ps_;
    ComPtr<ID3D11Buffer> cb_;
    ComPtr<ID3D11RasterizerState> rast_;
    ComPtr<ID3D11Texture2D> outTex_;
    ComPtr<ID3D11RenderTargetView> outRtv_;
    UINT outW_ = 0, outH_ = 0;
};

// --- GPU D3D11 VideoProcessor (BGRA -> NV12) + FFmpeg Zero-Copy HW Encoder ---
class GpuEncoder {
public:
    ~GpuEncoder() { close(); }

    bool init(ID3D11Device* device, ID3D11DeviceContext* ctx, const std::string& requestedEncoder,
              uint32_t width, uint32_t height, int fps, int bitrateKbps, bool dynamicBitrate, std::string& outError) {
        device_ = device;
        ctx_ = ctx;
        width_ = width - (width % 2);
        height_ = height - (height % 2);
        fps_ = std::max(15, fps);
        bitrateKbps_ = std::max(300, bitrateKbps);
        targetBitrateKbps_ = bitrateKbps_;
        dynamicBitrate_ = dynamicBitrate;

        if (FAILED(device_->QueryInterface(IID_PPV_ARGS(&videoDevice_))) ||
            FAILED(ctx_->QueryInterface(IID_PPV_ARGS(&videoCtx_)))) {
            outError = "D3D11 VideoDevice unavailable";
            return false;
        }

        std::vector<std::string> candidates;
        if (requestedEncoder == "nvenc") { candidates = {"h264_nvenc", "h264_mf", "libx264"}; codecType_ = kVideoCodecH264; }
        else if (requestedEncoder == "nvenc-av1") { candidates = {"av1_nvenc"}; codecType_ = kVideoCodecAV1; }
        else if (requestedEncoder == "amf") { candidates = {"h264_amf", "h264_mf", "libx264"}; codecType_ = kVideoCodecH264; }
        else if (requestedEncoder == "amf-av1") { candidates = {"av1_amf"}; codecType_ = kVideoCodecAV1; }
        else if (requestedEncoder == "qsv") { candidates = {"h264_qsv", "h264_mf", "libx264"}; codecType_ = kVideoCodecH264; }
        else if (requestedEncoder == "qsv-av1") { candidates = {"av1_qsv"}; codecType_ = kVideoCodecAV1; }
        else if (requestedEncoder == "nvenc-hevc") { candidates = {"hevc_nvenc", "hevc_mf"}; codecType_ = kVideoCodecH265; }
        else if (requestedEncoder == "amf-hevc") { candidates = {"hevc_amf", "hevc_mf"}; codecType_ = kVideoCodecH265; }
        else if (requestedEncoder == "qsv-hevc") { candidates = {"hevc_qsv", "hevc_mf"}; codecType_ = kVideoCodecH265; }
        else if (requestedEncoder == "x264") { candidates = {"libx264"}; codecType_ = kVideoCodecH264; }
        else {
            outError = "Encoder uses OBS fallback: " + requestedEncoder;
            return false;
        }

        UINT adapterVendorId = 0;
        ComPtr<IDXGIDevice> dxgiDev;
        ComPtr<IDXGIAdapter> dxgiAdapter;
        if (SUCCEEDED(device_->QueryInterface(IID_PPV_ARGS(&dxgiDev))) &&
            SUCCEEDED(dxgiDev->GetAdapter(&dxgiAdapter))) {
            DXGI_ADAPTER_DESC adesc{};
            if (SUCCEEDED(dxgiAdapter->GetDesc(&adesc))) adapterVendorId = adesc.VendorId;
        }

        std::string lastErr;
        for (const auto& name : candidates) {
            const bool isNvenc = name.find("nvenc") != std::string::npos;
            const bool isAmf = name.find("amf") != std::string::npos;
            const bool isQsv = name.find("qsv") != std::string::npos;
            const bool sameGpu = (isNvenc && adapterVendorId == 0x10DE) ||
                (isAmf && adapterVendorId == 0x1002) ||
                (isQsv && adapterVendorId == 0x8086);
            if (sameGpu && tryOpenEncoder(name, true, lastErr)) return true;
            if (isQsv) continue; // QSV opens zero-copy via AV_HWDEVICE_TYPE_QSV, otherwise fall back to *_mf
            // Cross-GPU laptops (e.g. RTX dGPU + Radeon iGPU) or zero-copy init failure: feed CPU NV12 to the HW encoder.
            if (tryOpenEncoder(name, false, lastErr)) return true;
        }
        outError = lastErr.empty() ? ("No available encoder for " + requestedEncoder) : lastErr;
        return false;
    }

    void updateBitrate(int kbps) {
        targetBitrateKbps_.store(std::clamp(kbps, 300, 50000), std::memory_order_relaxed);
    }

    bool encode(ID3D11Texture2D* srcTex, uint32_t srcW, uint32_t srcH, int64_t pts90k, bool keyframe,
                std::vector<uint8_t>& outBytes, bool& outIsKey) {
        std::lock_guard lock(mutex_);
        if (!encCtx_ || !ensureProcessor(srcW, srcH)) return false;
        const auto nowMs = TimeMillis();
        const int target = bitrateKbps();
        if (actualEncoder_.find("nvenc") != std::string::npos) {
            if (target != bitrateKbps_) {
                bitrateKbps_ = target;
                setRateControl();
            }
        } else if (std::abs(target - bitrateKbps_) * 100 >= bitrateKbps_ * 5 &&
                   nowMs - lastReopenMs_ >= 500) {
            keyframe = reopenEncoder(target, nowMs) || keyframe;
        }

        auto encodeOnce = [&](bool reqKey) -> bool {
            ID3D11Texture2D* dstTex = nullptr;
            UINT dstSub = 0;
            AVFrame* mappedD3dFrame = nullptr;
            if (!useCpuNv12_) {
                av_frame_unref(frame_);
                if (av_hwframe_get_buffer(hwFramesRef_, frame_, 0) < 0) return false;
                if (useQsvZeroCopy_) {
                    mappedD3dFrame = av_frame_alloc();
                    if (!mappedD3dFrame) return false;
                    mappedD3dFrame->format = AV_PIX_FMT_D3D11;
                    if (av_hwframe_map(mappedD3dFrame, frame_, AV_HWFRAME_MAP_WRITE | AV_HWFRAME_MAP_DIRECT) < 0) {
                        av_frame_free(&mappedD3dFrame);
                        return false;
                    }
                    dstTex = reinterpret_cast<ID3D11Texture2D*>(mappedD3dFrame->data[0]);
                    dstSub = static_cast<UINT>(reinterpret_cast<uintptr_t>(mappedD3dFrame->data[1]));
                } else {
                    dstTex = reinterpret_cast<ID3D11Texture2D*>(frame_->data[0]);
                    dstSub = static_cast<UINT>(reinterpret_cast<uintptr_t>(frame_->data[1]));
                }
            } else {
                dstTex = cpuGpuNv12_.Get();
                dstSub = 0;
            }

            D3D11_TEXTURE2D_DESC srcDesc{};
            srcTex->GetDesc(&srcDesc);

            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inDesc{};
            inDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
            inDesc.Texture2D.MipSlice = 0;
            inDesc.Texture2D.ArraySlice = 0;
            ComPtr<ID3D11VideoProcessorInputView> inView;
            if (FAILED(videoDevice_->CreateVideoProcessorInputView(srcTex, vpEnum_.Get(), &inDesc, &inView))) {
                if (mappedD3dFrame) av_frame_free(&mappedD3dFrame);
                return false;
            }

            D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outDesc{};
            outDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
            outDesc.Texture2D.MipSlice = 0;
            D3D11_TEXTURE2D_DESC dstTexDesc{};
            dstTex->GetDesc(&dstTexDesc);
            if (dstTexDesc.ArraySize > 1) {
                outDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2DARRAY;
                outDesc.Texture2DArray.MipSlice = 0;
                outDesc.Texture2DArray.FirstArraySlice = dstSub;
                outDesc.Texture2DArray.ArraySize = 1;
            }
            ComPtr<ID3D11VideoProcessorOutputView> outView;
            if (FAILED(videoDevice_->CreateVideoProcessorOutputView(dstTex, vpEnum_.Get(), &outDesc, &outView))) {
                if (mappedD3dFrame) av_frame_free(&mappedD3dFrame);
                return false;
            }

            // Fit aspect ratio cleanly into output canvas
            const double scale = std::min(static_cast<double>(width_) / srcW, static_cast<double>(height_) / srcH);
            const LONG dstW = std::max<LONG>(2, static_cast<LONG>(std::lround(srcW * scale)));
            const LONG dstH = std::max<LONG>(2, static_cast<LONG>(std::lround(srcH * scale)));
            const LONG dstX = (static_cast<LONG>(width_) - dstW) / 2;
            const LONG dstY = (static_cast<LONG>(height_) - dstH) / 2;
            RECT srcRect{0, 0, static_cast<LONG>(srcW), static_cast<LONG>(srcH)};
            RECT dstRect{dstX, dstY, dstX + dstW, dstY + dstH};
            RECT targetRect{0, 0, static_cast<LONG>(width_), static_cast<LONG>(height_)};

            videoCtx_->VideoProcessorSetStreamSourceRect(vp_.Get(), 0, TRUE, &srcRect);
            videoCtx_->VideoProcessorSetStreamDestRect(vp_.Get(), 0, TRUE, &dstRect);
            videoCtx_->VideoProcessorSetOutputTargetRect(vp_.Get(), TRUE, &targetRect);
            D3D11_VIDEO_COLOR bg{};
            bg.RGBA = {0.f, 0.f, 0.f, 1.f};
            videoCtx_->VideoProcessorSetOutputBackgroundColor(vp_.Get(), FALSE, &bg);
            const bool isHdrSrc = (srcDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT ||
                                   srcDesc.Format == DXGI_FORMAT_R10G10B10A2_UNORM);
            ComPtr<ID3D11VideoContext1> videoCtx1;
            if (isHdrSrc && SUCCEEDED(videoCtx_.As(&videoCtx1))) {
                const DXGI_COLOR_SPACE_TYPE inCs = (srcDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)
                    ? DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709
                    : DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
                videoCtx1->VideoProcessorSetStreamColorSpace1(vp_.Get(), 0, inCs);
                videoCtx1->VideoProcessorSetOutputColorSpace1(vp_.Get(), DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
            } else {
                D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs{};
                outCs.YCbCr_Matrix = 1; // BT.709
                outCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
                videoCtx_->VideoProcessorSetOutputColorSpace(vp_.Get(), &outCs);
            }

            D3D11_VIDEO_PROCESSOR_STREAM stream{};
            stream.Enable = TRUE;
            stream.pInputSurface = inView.Get();
            const HRESULT bltHr = videoCtx_->VideoProcessorBlt(vp_.Get(), outView.Get(), 0, 1, &stream);
            if (mappedD3dFrame) av_frame_free(&mappedD3dFrame);
            if (FAILED(bltHr)) return false;

            int sendRc = -1;
            if (!useCpuNv12_) {
                frame_->pts = pts90k;
                frame_->pict_type = reqKey ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
                if (reqKey) frame_->flags |= AV_FRAME_FLAG_KEY;
                else frame_->flags &= ~AV_FRAME_FLAG_KEY;
                sendRc = avcodec_send_frame(encCtx_, frame_);
            } else {
                ctx_->CopyResource(cpuStagingNv12_.Get(), cpuGpuNv12_.Get());
                D3D11_MAPPED_SUBRESOURCE mapped{};
                if (FAILED(ctx_->Map(cpuStagingNv12_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
                const uint8_t* srcY = static_cast<const uint8_t*>(mapped.pData);
                const uint8_t* srcUV = srcY + static_cast<size_t>(mapped.RowPitch) * height_;
                uint8_t* outY = cpuNv12Buf_.data();
                uint8_t* outUV = outY + static_cast<size_t>(width_) * height_;
                for (uint32_t y = 0; y < height_; ++y) {
                    std::memcpy(outY + y * width_, srcY + y * mapped.RowPitch, width_);
                }
                for (uint32_t y = 0; y < height_ / 2; ++y) {
                    std::memcpy(outUV + y * width_, srcUV + y * mapped.RowPitch, width_);
                }
                ctx_->Unmap(cpuStagingNv12_.Get(), 0);

                av_frame_unref(frame_);
                frame_->format = AV_PIX_FMT_NV12;
                frame_->width = static_cast<int>(width_);
                frame_->height = static_cast<int>(height_);
                frame_->data[0] = outY;
                frame_->data[1] = outUV;
                frame_->linesize[0] = static_cast<int>(width_);
                frame_->linesize[1] = static_cast<int>(width_);
                frame_->pts = pts90k;
                frame_->pict_type = reqKey ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
                if (reqKey) frame_->flags |= AV_FRAME_FLAG_KEY;
                else frame_->flags &= ~AV_FRAME_FLAG_KEY;
                sendRc = avcodec_send_frame(encCtx_, frame_);
            }
            if (sendRc < 0) return false;
            av_packet_unref(pkt_);
            const int rc = avcodec_receive_packet(encCtx_, pkt_);
            if (rc < 0 || !pkt_->size) return false;
            outIsKey = (pkt_->flags & AV_PKT_FLAG_KEY) != 0;
            outBytes.clear();
            if (outIsKey && actualEncoder_ == "hevc_mf" && encCtx_->extradata_size > 0) {
                unsigned parameterSets = 0;
                for (const auto& nal : H265::FindNaluIndices(pkt_->data, pkt_->size)) {
                    if (!nal.payload_size) continue;
                    const auto type = H265::ParseNaluType(pkt_->data[nal.payload_start_offset]);
                    if (type >= H265::kVps && type <= H265::kPps) parameterSets |= 1u << (type - H265::kVps);
                }
                if (parameterSets != 7) {
                    outBytes.assign(encCtx_->extradata, encCtx_->extradata + encCtx_->extradata_size);
                }
            }
            outBytes.insert(outBytes.end(), pkt_->data, pkt_->data + pkt_->size);
            return true;
        };

        if (!encodeOnce(keyframe)) return false;
        if (keyframe && !outIsKey && actualEncoder_.find("amf") != std::string::npos &&
            nowMs - lastReopenMs_ >= 500 && reopenEncoder(target, nowMs)) {
            return encodeOnce(true);
        }
        return true;
    }

    VideoCodecType codecType() const { return codecType_; }
    const std::string& actualEncoder() const { return actualEncoder_; }
    bool isZeroCopy() const { return !useCpuNv12_; }
    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    int bitrateKbps() const { return targetBitrateKbps_.load(std::memory_order_relaxed); }

    void close() {
        std::lock_guard lock(mutex_);
        releaseEncoderState();
        vp_.Reset();
        vpEnum_.Reset();
        videoCtx_.Reset();
        videoDevice_.Reset();
    }

private:
    void setRateControl(bool isSoftware = false) {
        encCtx_->bit_rate = static_cast<int64_t>(bitrateKbps_) * 1000;
        encCtx_->rc_max_rate = encCtx_->bit_rate;
        encCtx_->rc_min_rate = dynamicBitrate_ ? 0 : encCtx_->bit_rate;
        const int64_t fps = std::max(fps_, 1);
        if (dynamicBitrate_) {
            encCtx_->rc_buffer_size = static_cast<int>(std::max<int64_t>(encCtx_->bit_rate * 2 / fps, 64000));
        } else if (isSoftware || actualEncoder_ == "libx264") {
            encCtx_->rc_buffer_size = static_cast<int>(std::max<int64_t>(encCtx_->bit_rate * 3 / (2 * fps), 48000));
        } else {
            encCtx_->rc_buffer_size = static_cast<int>(std::max<int64_t>(encCtx_->bit_rate / fps, 32000));
        }
    }

    bool reopenEncoder(int kbps, int64_t nowMs) {
        lastReopenMs_ = nowMs;
        GpuEncoder replacement;
        replacement.device_ = device_;
        replacement.ctx_ = ctx_;
        replacement.width_ = width_;
        replacement.height_ = height_;
        replacement.fps_ = fps_;
        replacement.bitrateKbps_ = kbps;
        replacement.dynamicBitrate_ = dynamicBitrate_;
        replacement.codecType_ = codecType_;
        std::string error;
        if (!replacement.tryOpenEncoder(actualEncoder_, !useCpuNv12_, error)) return false;
        // Keep the active codec and its buffers until the replacement opens successfully.
        std::swap(encCtx_, replacement.encCtx_);
        std::swap(hwDeviceRef_, replacement.hwDeviceRef_);
        std::swap(hwFramesRef_, replacement.hwFramesRef_);
        std::swap(frame_, replacement.frame_);
        std::swap(pkt_, replacement.pkt_);
        std::swap(cpuGpuNv12_, replacement.cpuGpuNv12_);
        std::swap(cpuStagingNv12_, replacement.cpuStagingNv12_);
        cpuNv12Buf_.swap(replacement.cpuNv12Buf_);
        bitrateKbps_ = kbps;
        return true;
    }

    void releaseEncoderState() {
        av_packet_free(&pkt_);
        av_frame_free(&frame_);
        avcodec_free_context(&encCtx_);
        av_buffer_unref(&hwFramesRef_);
        av_buffer_unref(&hwDeviceRef_);
        cpuGpuNv12_.Reset();
        cpuStagingNv12_.Reset();
        cpuNv12Buf_.clear();
        useCpuNv12_ = false;
        useQsvZeroCopy_ = false;
    }

    bool tryOpenEncoder(const std::string& ffName, bool useD3d11ZeroCopy, std::string& outError,
                        bool enableIntraRefresh = true) {
        releaseEncoderState();
        const AVCodec* codec = avcodec_find_encoder_by_name(ffName.c_str());
        if (!codec) {
            outError = "FFmpeg encoder not found: " + ffName;
            return false;
        }
        useCpuNv12_ = !useD3d11ZeroCopy;
        useQsvZeroCopy_ = useD3d11ZeroCopy && (ffName.find("qsv") != std::string::npos);

        if (!useCpuNv12_) {
            AVBufferRef* d3dDevRef = av_hwdevice_ctx_alloc(AV_HWDEVICE_TYPE_D3D11VA);
            if (!d3dDevRef) { outError = "av_hwdevice_ctx_alloc failed"; return false; }
            auto* devCtx = reinterpret_cast<AVHWDeviceContext*>(d3dDevRef->data);
            auto* d3dDevCtx = static_cast<AVD3D11VADeviceContext*>(devCtx->hwctx);
            d3dDevCtx->device = device_;
            device_->AddRef();
            if (av_hwdevice_ctx_init(d3dDevRef) < 0) {
                av_buffer_unref(&d3dDevRef);
                outError = "av_hwdevice_ctx_init failed";
                releaseEncoderState();
                return false;
            }
            if (useQsvZeroCopy_) {
                if (av_hwdevice_ctx_create_derived(&hwDeviceRef_, AV_HWDEVICE_TYPE_QSV, d3dDevRef, 0) < 0) {
                    av_buffer_unref(&d3dDevRef);
                    outError = "av_hwdevice_ctx_create_derived(QSV) failed";
                    releaseEncoderState();
                    return false;
                }
                av_buffer_unref(&d3dDevRef);
            } else {
                hwDeviceRef_ = d3dDevRef;
            }
            hwFramesRef_ = av_hwframe_ctx_alloc(hwDeviceRef_);
            if (!hwFramesRef_) { outError = "av_hwframe_ctx_alloc failed"; releaseEncoderState(); return false; }
            auto* framesCtx = reinterpret_cast<AVHWFramesContext*>(hwFramesRef_->data);
            framesCtx->format = useQsvZeroCopy_ ? AV_PIX_FMT_QSV : AV_PIX_FMT_D3D11;
            framesCtx->sw_format = AV_PIX_FMT_NV12;
            framesCtx->width = static_cast<int>(width_);
            framesCtx->height = static_cast<int>(height_);
            framesCtx->initial_pool_size = 4;
            if (!useQsvZeroCopy_) {
                auto* d3dFrames = static_cast<AVD3D11VAFramesContext*>(framesCtx->hwctx);
                d3dFrames->BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            }
            if (av_hwframe_ctx_init(hwFramesRef_) < 0) {
                outError = "av_hwframe_ctx_init failed";
                releaseEncoderState();
                return false;
            }
        } else {
            D3D11_TEXTURE2D_DESC gdesc{};
            gdesc.Width = width_;
            gdesc.Height = height_;
            gdesc.MipLevels = 1;
            gdesc.ArraySize = 1;
            gdesc.Format = DXGI_FORMAT_NV12;
            gdesc.SampleDesc.Count = 1;
            gdesc.Usage = D3D11_USAGE_DEFAULT;
            gdesc.BindFlags = D3D11_BIND_RENDER_TARGET;
            D3D11_TEXTURE2D_DESC sdesc = gdesc;
            sdesc.Usage = D3D11_USAGE_STAGING;
            sdesc.BindFlags = 0;
            sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            if (FAILED(device_->CreateTexture2D(&gdesc, nullptr, &cpuGpuNv12_)) ||
                FAILED(device_->CreateTexture2D(&sdesc, nullptr, &cpuStagingNv12_))) {
                outError = "Failed to allocate CPU NV12 staging textures";
                releaseEncoderState();
                return false;
            }
            cpuNv12Buf_.resize(static_cast<size_t>(width_) * height_ * 3 / 2);
        }

        encCtx_ = avcodec_alloc_context3(codec);
        if (!encCtx_) { outError = "avcodec_alloc_context3 failed"; releaseEncoderState(); return false; }
        encCtx_->width = static_cast<int>(width_);
        encCtx_->height = static_cast<int>(height_);
        encCtx_->time_base = {1, 90000};
        encCtx_->framerate = {fps_, 1};
        encCtx_->pix_fmt = useCpuNv12_ ? AV_PIX_FMT_NV12 : (useQsvZeroCopy_ ? AV_PIX_FMT_QSV : AV_PIX_FMT_D3D11);
        if (!useCpuNv12_) encCtx_->hw_frames_ctx = av_buffer_ref(hwFramesRef_);
        encCtx_->color_range = AVCOL_RANGE_MPEG;
        encCtx_->colorspace = AVCOL_SPC_BT709;
        encCtx_->color_primaries = AVCOL_PRI_BT709;
        encCtx_->color_trc = AVCOL_TRC_BT709;
        setRateControl(ffName == "libx264");
        if (codecType_ == kVideoCodecH265) encCtx_->profile = AV_PROFILE_HEVC_MAIN;
        encCtx_->gop_size = INT_MAX;
        encCtx_->max_b_frames = 0;

        bool intraRefresh = false;
        if (ffName.find("nvenc") != std::string::npos) {
            av_opt_set(encCtx_->priv_data, "preset", "p1", 0);
            av_opt_set(encCtx_->priv_data, "tune", "ull", 0);
            if (dynamicBitrate_) {
                av_opt_set(encCtx_->priv_data, "rc", "vbr", 0);
                av_opt_set_int(encCtx_->priv_data, "cq", 22, 0);
            } else {
                av_opt_set(encCtx_->priv_data, "rc", "cbr", 0);
            }
            av_opt_set(encCtx_->priv_data, "multipass", "disabled", 0);
            av_opt_set_int(encCtx_->priv_data, "spatial-aq", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "zerolatency", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "rc-lookahead", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "delay", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "forced-idr", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "repeat-headers", 1, 0);
            if (codecType_ == kVideoCodecH264) av_opt_set(encCtx_->priv_data, "profile", "high", 0);
            if (codecType_ == kVideoCodecH265) av_opt_set(encCtx_->priv_data, "profile", "main", 0);
            if (!dynamicBitrate_ && enableIntraRefresh && codecType_ != kVideoCodecAV1) {
                intraRefresh = av_opt_set_int(encCtx_->priv_data, "intra-refresh", 1, 0) >= 0;
                if (intraRefresh) encCtx_->gop_size = fps_ * 2;
            }
        } else if (ffName.find("qsv") != std::string::npos) {
            av_opt_set(encCtx_->priv_data, "preset", "veryfast", 0);
            av_opt_set_int(encCtx_->priv_data, "async_depth", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "look_ahead", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "forced_idr", 1, 0);
            if (codecType_ == kVideoCodecH264) av_opt_set(encCtx_->priv_data, "profile", "high", 0);
            if (codecType_ == kVideoCodecH265) av_opt_set(encCtx_->priv_data, "profile", "main", 0);
        } else if (ffName.find("amf") != std::string::npos) {
            av_opt_set(encCtx_->priv_data, "usage", "ultralowlatency", 0);
            av_opt_set(encCtx_->priv_data, "quality", "speed", 0);
            av_opt_set(encCtx_->priv_data, "rc", dynamicBitrate_ ? "vbr_latency" : "cbr", 0);
            av_opt_set(encCtx_->priv_data, "header_insertion_mode", codecType_ == kVideoCodecAV1 ? "gop" : "idr", 0);
            av_opt_set_int(encCtx_->priv_data, "forced_idr", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "async_depth", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "latency", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "filler_data", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "skip_frame", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "frame_skipping", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "vbaq", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "enforce_hrd", 1, 0);
            if (codecType_ == kVideoCodecH265) av_opt_set(encCtx_->priv_data, "profile", "main", 0);
        } else if (ffName == "h264_mf" || ffName == "hevc_mf") {
            av_opt_set(encCtx_->priv_data, "rate_control", dynamicBitrate_ ? "vbr" : "cbr", 0);
            av_opt_set_int(encCtx_->priv_data, "scenario", 4, 0);
            av_opt_set_int(encCtx_->priv_data, "hw_encoding", 1, 0);
        } else if (ffName == "libx264") {
            const int cores = static_cast<int>(std::thread::hardware_concurrency());
            encCtx_->thread_count = std::clamp(cores > 0 ? cores / 2 : 4, 2, 8);
            av_opt_set(encCtx_->priv_data, "preset", "superfast", 0);
            av_opt_set(encCtx_->priv_data, "tune", "zerolatency", 0);
            av_opt_set(encCtx_->priv_data, "profile", "high", 0);
            if (dynamicBitrate_) av_opt_set_int(encCtx_->priv_data, "crf", 22, 0);
            av_opt_set(encCtx_->priv_data, "x264-params", "sliced-threads=1:repeat-headers=1", 0);
        }

        if (avcodec_open2(encCtx_, codec, nullptr) < 0) {
            if (intraRefresh) return tryOpenEncoder(ffName, useD3d11ZeroCopy, outError, false);
            outError = "avcodec_open2 failed for " + ffName;
            releaseEncoderState();
            return false;
        }
        frame_ = av_frame_alloc();
        pkt_ = av_packet_alloc();
        if (!frame_ || !pkt_) {
            outError = "Failed to allocate AVFrame/AVPacket";
            releaseEncoderState();
            return false;
        }
        actualEncoder_ = ffName;
        return true;
    }
    bool ensureProcessor(uint32_t srcW, uint32_t srcH) {
        if (vp_ && vpSrcW_ == srcW && vpSrcH_ == srcH) return true;
        vp_.Reset();
        vpEnum_.Reset();
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc{};
        desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        desc.InputWidth = srcW;
        desc.InputHeight = srcH;
        desc.OutputWidth = width_;
        desc.OutputHeight = height_;
        desc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
        if (FAILED(videoDevice_->CreateVideoProcessorEnumerator(&desc, &vpEnum_)) ||
            FAILED(videoDevice_->CreateVideoProcessor(vpEnum_.Get(), 0, &vp_))) return false;
        vpSrcW_ = srcW;
        vpSrcH_ = srcH;
        return true;
    }

    std::mutex mutex_;
    ID3D11Device* device_ = nullptr;
    ID3D11DeviceContext* ctx_ = nullptr;
    ComPtr<ID3D11VideoDevice> videoDevice_;
    ComPtr<ID3D11VideoContext> videoCtx_;
    ComPtr<ID3D11VideoProcessorEnumerator> vpEnum_;
    ComPtr<ID3D11VideoProcessor> vp_;
    uint32_t vpSrcW_ = 0, vpSrcH_ = 0;
    uint32_t width_ = 1280, height_ = 720;
    int fps_ = 60, bitrateKbps_ = 4000;
    bool dynamicBitrate_ = true;
    std::atomic<int> targetBitrateKbps_{4000};
    VideoCodecType codecType_ = kVideoCodecH264;
    std::string actualEncoder_;
    AVBufferRef* hwDeviceRef_ = nullptr;
    AVBufferRef* hwFramesRef_ = nullptr;
    AVCodecContext* encCtx_ = nullptr;
    AVFrame* frame_ = nullptr;
    AVPacket* pkt_ = nullptr;
    bool useCpuNv12_ = false;
    bool useQsvZeroCopy_ = false;
    ComPtr<ID3D11Texture2D> cpuGpuNv12_;
    ComPtr<ID3D11Texture2D> cpuStagingNv12_;
    std::vector<uint8_t> cpuNv12Buf_;
    int64_t lastReopenMs_ = 0;
};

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

// --- Per-viewer WebRTC PeerConnection ---
class PeerSetDesc : public SetLocalDescriptionObserverInterface,
                    public SetRemoteDescriptionObserverInterface {
public:
    PeerSetDesc(std::function<void(std::string)> onErr, std::function<void()> onOk = {})
        : onErr_(std::move(onErr)), onOk_(std::move(onOk)) {}
    void OnSetLocalDescriptionComplete(RTCError err) override {
        if (!err.ok()) onErr_(err.message());
        else if (onOk_) onOk_();
    }
    void OnSetRemoteDescriptionComplete(RTCError err) override {
        if (!err.ok()) onErr_(err.message());
        else if (onOk_) onOk_();
    }
private:
    std::function<void(std::string)> onErr_;
    std::function<void()> onOk_;
};

// --- External OBS WHIP Zero-Transcode Ingress ---
static bool detectBitstreamKeyframe(VideoCodecType codec, const uint8_t* data, size_t size) {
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

class PeerCreateOffer : public CreateSessionDescriptionObserver {
public:
    PeerCreateOffer(scoped_refptr<PeerConnectionInterface> pc, std::function<void(std::string)> onErr)
        : pc_(std::move(pc)), onErr_(std::move(onErr)) {}
    void OnSuccess(SessionDescriptionInterface* desc) override {
        std::unique_ptr<SessionDescriptionInterface> offer(desc);
        if (pc_) pc_->SetLocalDescription(std::move(offer), make_ref_counted<PeerSetDesc>(onErr_));
    }
    void OnFailure(RTCError err) override { onErr_(err.message()); }
private:
    scoped_refptr<PeerConnectionInterface> pc_;
    std::function<void(std::string)> onErr_;
};

class ViewerPeer : public PeerConnectionObserver {
public:
    ViewerPeer(std::string id, bool loopback, ControlOut& out, std::function<void(std::string, std::string)> onFail,
               uint32_t udpSessionId = 0, uint16_t udpPort = 0, bool isAv1 = false, bool hasAudio = false, bool isHevc = false,
               std::atomic<int>* activeWebrtcPeers = nullptr,
               bool ignorePli = false, std::atomic<int>* ignorePliPeers = nullptr)
        : id_(std::move(id)), loopback_(loopback), out_(out), onFail_(std::move(onFail)),
          udpSessionId_(udpSessionId), udpPort_(udpPort), isAv1_(isAv1), isHevc_(isHevc), hasAudio_(hasAudio),
          activeWebrtcPeers_(activeWebrtcPeers),
          ignorePli_(ignorePli), ignorePliPeers_(ignorePliPeers) {}
    ~ViewerPeer() override { releaseWebrtcActive(); }

    void markWebrtcActive() {
        if (!webrtcCounted_ && activeWebrtcPeers_) {
            webrtcCounted_ = true;
            activeWebrtcPeers_->fetch_add(1, std::memory_order_relaxed);
            if (ignorePli_ && ignorePliPeers_) {
                ignorePliPeers_->fetch_add(1, std::memory_order_relaxed);
            }
        }
    }
    void releaseWebrtcActive() {
        if (webrtcCounted_ && activeWebrtcPeers_) {
            webrtcCounted_ = false;
            activeWebrtcPeers_->fetch_sub(1, std::memory_order_relaxed);
            if (ignorePli_ && ignorePliPeers_) {
                ignorePliPeers_->fetch_sub(1, std::memory_order_relaxed);
            }
        }
    }

    void OnSignalingChange(PeerConnectionInterface::SignalingState) override {}
    void OnDataChannel(scoped_refptr<DataChannelInterface>) override {}
    void OnIceCandidate(const IceCandidate*) override {}

    void OnIceGatheringChange(PeerConnectionInterface::IceGatheringState state) override {
        if (closed_ || sentOffer_ || state != PeerConnectionInterface::kIceGatheringComplete) return;
        std::string offer;
        if (!pc || !pc->local_description() || !pc->local_description()->ToString(&offer)) {
            onFail_(id_, "Unable to serialize publisher offer SDP");
            return;
        }
        if (loopback_) offer = filterLoopbackSdp(std::move(offer));
        if (udpSessionId_ && udpPort_) {
            offer = screensh_udpfec::injectUdpFecIntoSdp(std::move(offer), udpSessionId_, udpPort_, isAv1_, hasAudio_, loopback_, isHevc_);
        }
        sentOffer_ = true;
        out_.send("{\"type\":\"offer\",\"peerId\":\"" + jsonEscape(id_) + "\",\"sdp\":\"" + jsonEscape(offer) + "\"}");
    }

    void OnConnectionChange(PeerConnectionInterface::PeerConnectionState state) override {
        using S = PeerConnectionInterface::PeerConnectionState;
        if (closed_ || usingUdpFec_) return;
        if (state == S::kDisconnected || state == S::kFailed || state == S::kClosed) {
            onFail_(id_, "媒体连接已中断");
        }
    }

    void switchToUdpFec() {
        usingUdpFec_ = true;
        releaseWebrtcActive();
        if (pc) {
            pc->Close();
            pc = nullptr;
        }
    }

    void stop() {
        if (closed_) return;
        closed_ = true;
        releaseWebrtcActive();
        if (pc) pc->Close();
        pc = nullptr;
    }

    scoped_refptr<PeerConnectionInterface> pc;

private:
    std::string id_;
    bool loopback_;
    ControlOut& out_;
    std::function<void(std::string, std::string)> onFail_;
    uint32_t udpSessionId_ = 0;
    uint16_t udpPort_ = 0;
    bool isAv1_ = false;
    bool isHevc_ = false;
    bool hasAudio_ = false;
    std::atomic<int>* activeWebrtcPeers_ = nullptr;
    bool ignorePli_ = false;
    std::atomic<int>* ignorePliPeers_ = nullptr;
    bool webrtcCounted_ = false;
    bool usingUdpFec_ = false;
    bool sentOffer_ = false;
    bool closed_ = false;
};

// --- Display / Window Lookup ---
bool findMonitorAdapter(const std::string& sourceId, ComPtr<IDXGIAdapter1>& outAdapter,
                        ComPtr<IDXGIOutput1>& outOutput, HMONITOR& outMon, uint32_t& outW, uint32_t& outH,
                        HMONITOR targetMonitor = nullptr) {
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;

    int targetIndex = -1;
    if (!sourceId.empty() && std::all_of(sourceId.begin(), sourceId.end(), [](unsigned char c) { return c >= '0' && c <= '9'; })) {
        targetIndex = std::atoi(sourceId.c_str());
    }
    const std::wstring wSourceId = utf8ToWide(sourceId);

    ComPtr<IDXGIAdapter1> fallbackAdapter;
    ComPtr<IDXGIOutput1> fallbackOutput;
    HMONITOR fallbackMon = nullptr;
    uint32_t fbW = 0, fbH = 0;

    int idx = 0;
    for (UINT a = 0;; ++a) {
        ComPtr<IDXGIAdapter1> adapter;
        if (factory->EnumAdapters1(a, &adapter) == DXGI_ERROR_NOT_FOUND) break;
        for (UINT o = 0;; ++o) {
            ComPtr<IDXGIOutput> output;
            if (adapter->EnumOutputs(o, &output) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_OUTPUT_DESC desc{};
            output->GetDesc(&desc);
            ComPtr<IDXGIOutput1> output1;
            if (FAILED(output.As(&output1))) continue;
            const uint32_t w = static_cast<uint32_t>(desc.DesktopCoordinates.right - desc.DesktopCoordinates.left);
            const uint32_t h = static_cast<uint32_t>(desc.DesktopCoordinates.bottom - desc.DesktopCoordinates.top);
            if (!fallbackOutput) {
                fallbackAdapter = adapter; fallbackOutput = output1; fallbackMon = desc.Monitor; fbW = w; fbH = h;
            }
            bool matched = (targetMonitor && desc.Monitor == targetMonitor) ||
                (targetIndex >= 0 && idx == targetIndex) ||
                (!wSourceId.empty() && wSourceId == desc.DeviceName);
            if (!matched && !wSourceId.empty()) {
                DISPLAY_DEVICEW dd{};
                dd.cb = sizeof(dd);
                if (EnumDisplayDevicesW(desc.DeviceName, 0, &dd, EDD_GET_DEVICE_INTERFACE_NAME)) {
                    if (wSourceId == dd.DeviceID) matched = true;
                }
            }
            if (matched) {
                outAdapter = adapter; outOutput = output1; outMon = desc.Monitor; outW = w; outH = h;
                return true;
            }
            ++idx;
        }
    }
    if (fallbackOutput) {
        outAdapter = fallbackAdapter; outOutput = fallbackOutput; outMon = fallbackMon; outW = fbW; outH = fbH;
        return true;
    }
    return false;
}

bool isCapturableWindow(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return false;
    const LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    if (style & WS_CHILD) return false;
    const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TOOLWINDOW) && !(exStyle & WS_EX_APPWINDOW)) return false;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return false;
    if (!IsIconic(hwnd)) {
        RECT r{};
        if (!GetWindowRect(hwnd, &r) || (r.right - r.left) < 16 || (r.bottom - r.top) < 16) return false;
    }
    return true;
}

DWORD resolveWindowPid(HWND hwnd) {
    wchar_t clsBuf[256]{};
    GetClassNameW(hwnd, clsBuf, 256);
    if (std::wcscmp(clsBuf, L"ApplicationFrameWindow") == 0) {
        HWND core = FindWindowExW(hwnd, nullptr, L"Windows.UI.Core.CoreWindow", nullptr);
        if (core) {
            DWORD corePid = 0;
            GetWindowThreadProcessId(core, &corePid);
            if (corePid) return corePid;
        }
    }
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    return pid;
}

std::string queryProcessExeName(DWORD pid, const std::map<DWORD, std::string>* snapshot = nullptr) {
    if (!pid) return {};
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (proc) {
        wchar_t pathBuf[MAX_PATH]{};
        DWORD sz = MAX_PATH;
        std::string exeName;
        if (QueryFullProcessImageNameW(proc, 0, pathBuf, &sz) && sz > 0) {
            std::wstring full(pathBuf, sz);
            auto slash = full.find_last_of(L"\\/");
            exeName = wideToUtf8(slash == std::wstring::npos ? full : full.substr(slash + 1));
        }
        CloseHandle(proc);
        if (!exeName.empty()) return exeName;
    }
    if (snapshot) {
        auto it = snapshot->find(pid);
        if (it != snapshot->end()) return it->second;
    } else {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap != INVALID_HANDLE_VALUE) {
            PROCESSENTRY32W pe{};
            pe.dwSize = sizeof(pe);
            if (Process32FirstW(snap, &pe)) {
                do {
                    if (pe.th32ProcessID == pid) {
                        CloseHandle(snap);
                        return wideToUtf8(pe.szExeFile);
                    }
                } while (Process32NextW(snap, &pe));
            }
            CloseHandle(snap);
        }
    }
    return "unknown.exe";
}

std::map<DWORD, std::string> snapshotProcessExeMap() {
    std::map<DWORD, std::string> out;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return out;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID && pe.szExeFile[0]) {
                out[pe.th32ProcessID] = wideToUtf8(pe.szExeFile);
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return out;
}

HWND findObsWindow(const std::string& sourceId, DWORD& outPid) {
    // OBS format: title:class:exe (with #3A escaping ':')
    std::vector<std::string> parts;
    size_t start = 0;
    for (int i = 0; i < 2; ++i) {
        size_t sep = sourceId.find(':', start);
        if (sep == std::string::npos) break;
        parts.push_back(unescapeObsPart(sourceId.substr(start, sep - start)));
        start = sep + 1;
    }
    parts.push_back(unescapeObsPart(sourceId.substr(start)));
    if (parts.size() < 3) return nullptr;

    struct Search {
        std::string title, cls, exe;
        std::map<DWORD, std::string> procMap;
        HWND exact = nullptr, byClassExe = nullptr;
    } search{parts[0], parts[1], parts[2], snapshotProcessExeMap(), nullptr, nullptr};

    EnumWindows([](HWND hwnd, LPARAM lp) -> BOOL {
        if (!isCapturableWindow(hwnd)) return TRUE;
        auto* s = reinterpret_cast<Search*>(lp);
        wchar_t clsBuf[256]{};
        GetClassNameW(hwnd, clsBuf, 256);
        if (wideToUtf8(clsBuf) != s->cls) return TRUE;

        const DWORD pid = resolveWindowPid(hwnd);
        const std::string exeName = queryProcessExeName(pid, &s->procMap);
        if (_stricmp(exeName.c_str(), s->exe.c_str()) != 0) return TRUE;
        if (!s->byClassExe) s->byClassExe = hwnd;

        wchar_t titleBuf[1024]{};
        GetWindowTextW(hwnd, titleBuf, 1024);
        if (wideToUtf8(titleBuf) == s->title) {
            s->exact = hwnd;
            return FALSE;
        }
        return TRUE;
    }, reinterpret_cast<LPARAM>(&search));

    HWND found = search.exact ? search.exact : search.byClassExe;
    if (found) outPid = resolveWindowPid(found);
    return found;
}

bool createD3D11(IDXGIAdapter1* adapter, ComPtr<ID3D11Device>& dev, ComPtr<ID3D11DeviceContext>& ctx) {
    D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
    HRESULT hr = D3D11CreateDevice(adapter, adapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE,
        nullptr, flags, levels, 2, D3D11_SDK_VERSION, &dev, nullptr, &ctx);
    if (FAILED(hr)) return false;
    ComPtr<ID3D10Multithread> mt;
    if (SUCCEEDED(dev.As(&mt))) mt->SetMultithreadProtected(TRUE);
    return true;
}

std::string escapeObsPart(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 4);
    for (char c : s) {
        if (c == ':') out += "#3A";
        else if (c == '#') out += "#22";
        else out.push_back(c);
    }
    return out;
}

int listSourcesJson() {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    std::string out = "[";
    bool first = true;
    auto push = [&](const std::string& item) {
        if (!first) out.push_back(',');
        first = false;
        out += item;
    };

    // 1. Monitors (exact OBS monitor_id via EnumDisplayDevicesW)
    struct MonCtx {
        std::function<void(const std::string&)> push;
        int index = 0;
    } monCtx{push, 0};
    EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR mon, HDC, LPRECT, LPARAM lp) -> BOOL {
        auto* ctx = reinterpret_cast<MonCtx*>(lp);
        MONITORINFOEXW mi{};
        mi.cbSize = sizeof(mi);
        if (!GetMonitorInfoW(mon, &mi)) return TRUE;
        DISPLAY_DEVICEW dd{};
        dd.cb = sizeof(dd);
        std::string monitorId;
        std::string friendlyName;
        if (EnumDisplayDevicesW(mi.szDevice, 0, &dd, EDD_GET_DEVICE_INTERFACE_NAME)) {
            monitorId = wideToUtf8(dd.DeviceID);
            friendlyName = wideToUtf8(dd.DeviceString);
        }
        if (monitorId.empty()) monitorId = wideToUtf8(mi.szDevice);
        if (friendlyName.empty()) friendlyName = "显示器 " + std::to_string(ctx->index + 1);
        const int x = mi.rcMonitor.left, y = mi.rcMonitor.top;
        const int w = mi.rcMonitor.right - mi.rcMonitor.left;
        const int h = mi.rcMonitor.bottom - mi.rcMonitor.top;
        ctx->push("{\"id\":\"" + jsonEscape(monitorId) +
            "\",\"type\":\"screen\",\"name\":\"" + jsonEscape(friendlyName) +
            "\",\"x\":" + std::to_string(x) + ",\"y\":" + std::to_string(y) +
            ",\"width\":" + std::to_string(w) + ",\"height\":" + std::to_string(h) + "}");
        ctx->index++;
        return TRUE;
    }, reinterpret_cast<LPARAM>(&monCtx));

    // 2. Visible non-cloaked top-level windows (OBS title:class:exe format + hwnd)
    const DWORD selfPid = GetCurrentProcessId();
    struct WinCtx {
        std::function<void(const std::string&)> push;
        DWORD selfPid;
        std::map<DWORD, std::string> procMap;
    } winCtx{push, selfPid, snapshotProcessExeMap()};
    EnumWindows([](HWND hwnd, LPARAM lp) -> BOOL {
        auto* ctx = reinterpret_cast<WinCtx*>(lp);
        if (!isCapturableWindow(hwnd)) return TRUE;

        wchar_t clsBuf[256]{};
        GetClassNameW(hwnd, clsBuf, 256);
        std::string cls = wideToUtf8(clsBuf);
        if (cls.empty() || cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" ||
            cls == "Shell_SecondaryTrayWnd" || cls == "Windows.UI.Core.CoreWindow" ||
            cls == "XamlExplorerHostIslandWindow" || cls == "MultitaskingViewFrame" ||
            cls == "ForegroundStaging" || cls == "MSCTFIME UI" || cls == "IME") return TRUE;

        if (cls == "ApplicationFrameWindow" && !FindWindowExW(hwnd, nullptr, L"Windows.UI.Core.CoreWindow", nullptr)) {
            return TRUE;
        }
        const DWORD pid = resolveWindowPid(hwnd);
        if (!pid || pid == ctx->selfPid) return TRUE;

        const std::string exeName = queryProcessExeName(pid, &ctx->procMap);
        wchar_t titleBuf[1024]{};
        const int titleLen = GetWindowTextW(hwnd, titleBuf, 1024);
        if (titleLen <= 0) {
            const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if (GetWindow(hwnd, GW_OWNER) != nullptr || (exStyle & (WS_EX_NOACTIVATE | WS_EX_TRANSPARENT)) != 0 ||
                _stricmp(exeName.c_str(), "explorer.exe") == 0 ||
                _stricmp(exeName.c_str(), "ApplicationFrameHost.exe") == 0) {
                return TRUE;
            }
        }

        std::string title = titleLen > 0 ? wideToUtf8(std::wstring(titleBuf, titleLen)) : "";
        std::string label = !title.empty() ? title : exeName;
        std::string obsId = escapeObsPart(title) + ":" + escapeObsPart(cls) + ":" + escapeObsPart(exeName);
        std::string displayName = "[" + exeName + "]: " + label;
        const uint64_t hwndVal = reinterpret_cast<uint64_t>(hwnd);
        ctx->push("{\"id\":\"" + jsonEscape(obsId) +
            "\",\"type\":\"window\",\"name\":\"" + jsonEscape(displayName) +
            "\",\"hwnd\":" + std::to_string(hwndVal) + "}");
        return TRUE;
    }, reinterpret_cast<LPARAM>(&winCtx));

    out.push_back(']');
    std::fwrite(out.data(), out.size(), 1, stdout);
    std::fflush(stdout);
    return 0;
}

static void syncThreadDesktop() {
    HDESK desk = OpenInputDesktop(0, FALSE, GENERIC_READ);
    if (desk) {
        SetThreadDesktop(desk);
        CloseDesktop(desk);
    }
}

static int runPublisherSelfTest() {
    const std::string orig = "C# #channel: test";
    if (unescapeObsPart(escapeObsPart(orig)) != orig) return 10;
    AudioRing ring;
    std::vector<int16_t> pcm(480 * 2 * 3, 1000);
    ring.push(pcm.data(), pcm.size());
    std::vector<int16_t> out(480 * 2);
    ring.pop(out.data(), out.size());
    ring.pop(out.data(), out.size());
    ring.pop(out.data(), out.size());
    // Push half frame (underrun) -> must fade out rather than dropping primed state immediately.
    std::vector<int16_t> half(240 * 2, 10000);
    ring.push(half.data(), half.size());
    ring.pop(out.data(), out.size());
    if (out[0] != 10000 || out[out.size() - 1] != 0) return 11;
    // Next full frame must still play immediately without re-priming 20ms.
    std::vector<int16_t> full(480 * 2, 2000);
    ring.push(full.data(), full.size());
    ring.pop(out.data(), out.size());
    if (out[0] != 2000) return 12;

    // The SDR white level must survive a round trip next to parameter sets and picture data.
    const std::vector<uint8_t> hevcUnit{0, 0, 0, 1, 0x40, 1, 9, 0, 0, 1, 0x26, 1, 0x80, 7};
    const std::vector<uint8_t> av1Unit{0x0a, 2, 5, 6, 0x32, 3, 1, 2, 3};
    for (const auto codec : {kVideoCodecH265, kVideoCodecAV1}) {
        const bool hevc = codec == kVideoCodecH265;
        const auto kind = hevc ? screensh_hdr::Codec::hevc : screensh_hdr::Codec::av1;
        const auto& unit = hevc ? hevcUnit : av1Unit;
        std::vector<uint8_t> tagged;
        float nits = -1.0f;
        if (!screensh_hdr::insertReferenceWhite(kind, unit.data(), unit.size(), 140.0f, tagged) ||
            !screensh_hdr::findReferenceWhite(kind, tagged.data(), tagged.size(), nits) || nits != 140.0f ||
            !detectBitstreamKeyframe(codec, tagged.data(), tagged.size())) return 20;
        // Out-of-range values are neither written nor accepted.
        std::vector<uint8_t> rejected;
        if (screensh_hdr::insertReferenceWhite(kind, unit.data(), unit.size(), 20.0f, rejected)) return 21;
        const uint8_t level[]{static_cast<uint8_t>(1400 >> 8), static_cast<uint8_t>(1400 & 0xff), 0x80};
        auto at = std::search(tagged.begin(), tagged.end(), std::begin(level), std::end(level));
        if (at == tagged.end()) return 22;
        at[0] = at[1] = 0xff;
        nits = -1.0f;
        if (screensh_hdr::findReferenceWhite(kind, tagged.data(), tagged.size(), nits) || nits != -1.0f) return 23;
    }

    WinsockInitializer winsock;
    if (winsock.error()) return 13;
    GpuEncoder encoder;
    encoder.updateBitrate(300);
    KeyframeHub keyHub;
    BweBitrateHub bweHub(300, [&](int kbps) { encoder.updateBitrate(kbps); });
    UdpFecServer udp(keyHub, bweHub, kVideoCodecH264, [] { return 4000; }, true, 128);
    if (!udp.start()) return 14;
    uint16_t viewerPort = 0;
    const SOCKET viewer = screensh_udpfec::openUdpSocket(viewerPort, true);
    if (viewer == INVALID_SOCKET) return 15;
    const uint32_t sid = udp.registerPeer("self-test");
    udp.activatePeer("self-test", {{"127.0.0.1", viewerPort}});

    // Push 4 x 5ms (240 samples) stereo audio frames -> verify 4+2 RS-FEC block emission
    const std::vector<int16_t> audio5ms(screensh_udpfec::kAudioFrameSamples * 2, 1234);
    for (int i = 0; i < 4; ++i) {
        udp.pushAudioPcm(audio5ms.data(), audio5ms.size());
    }

    // Send an RFI packet from viewer -> publisher and verify rxLoop parses it
    sockaddr_in pubAddr{};
    if (!screensh_udpfec::makeSockAddr("127.0.0.1", udp.port(), pubAddr)) return 17;
    const auto rfiBuf = screensh_udpfec::serializeRefInvalidate(
        sid, 10, 12, static_cast<uint64_t>(TimeMicros()));
    sendto(viewer, reinterpret_cast<const char*>(rfiBuf.data()), static_cast<int>(rfiBuf.size()), 0,
           reinterpret_cast<const sockaddr*>(&pubAddr), sizeof(pubAddr));

    const std::vector<uint8_t> bytes(200000, 0x45);
    udp.sendVideoFrame(bytes.data(), bytes.size(), static_cast<uint64_t>(TimeMicros()), true);
    bool gotVideo = false;
    bool gotAudioData = false;
    bool gotAudioFec = false;
    const int64_t deadline = TimeMillis() + 2000;
    while (TimeMillis() < deadline && (!gotVideo || !gotAudioData || !gotAudioFec || udp.rfiCount() == 0)) {
        fd_set readSet;
        FD_ZERO(&readSet);
        FD_SET(viewer, &readSet);
        timeval timeout{0, 20000};
        if (select(0, &readSet, nullptr, nullptr, &timeout) <= 0) continue;
        char packet[1500];
        if (recv(viewer, packet, sizeof(packet), 0) < static_cast<int>(sizeof(screensh_udpfec::PacketHeader))) continue;
        screensh_udpfec::PacketHeader header{};
        std::memcpy(&header, packet, sizeof(header));
        if (header.magic != screensh_udpfec::kMagic || header.sessionId != sid) continue;
        if (header.type == screensh_udpfec::kPktVideoShard && (header.flags & screensh_udpfec::kFlagKeyFrame)) {
            gotVideo = true;
        } else if (header.type == screensh_udpfec::kPktAudioData) {
            gotAudioData = true;
        } else if (header.type == screensh_udpfec::kPktAudioFec) {
            gotAudioFec = true;
        }
    }
    const bool rfiOk = (udp.rfiCount() >= 1 && udp.lastRfiFirst() == 10 && udp.lastRfiLast() == 12);
    udp.stop();
    closesocket(viewer);
    if (!gotVideo) return 16;
    if (!gotAudioData || !gotAudioFec) return 18;
    if (!rfiOk) return 19;
    return 0;
}

} // namespace

int main(int argc, char** argv) {
    if (argc == 2 && std::strcmp(argv[1], "--list-sources") == 0) {
        return listSourcesJson();
    }
    if (argc == 2 && std::strcmp(argv[1], "--self-test") == 0) {
        return runPublisherSelfTest();
    }
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    av_log_set_level(AV_LOG_ERROR);
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    WinsockInitializer winsock;
    if (winsock.error()) return 3;

    ControlOut out;
    auto readMessage = [&]() -> std::optional<std::string> {
        uint32_t len = 0;
        if (std::fread(&len, sizeof(len), 1, stdin) != 1 || !len || len > kMaxControlBytes) return std::nullopt;
        std::string msg(len, '\0');
        if (std::fread(msg.data(), len, 1, stdin) != 1) return std::nullopt;
        return msg;
    };

    auto startMsg = readMessage();
    if (!startMsg || jsonGetString(*startMsg, "type") != "start") return 2;

    const std::string sourceType = jsonGetString(*startMsg, "sourceType").value_or("screen");
    const std::string sourceId = jsonGetString(*startMsg, "sourceId").value_or("");
    const int64_t sourceHwndNum = jsonGetInt(*startMsg, "sourceHwnd").value_or(0);
    const std::string captureMethod = jsonGetString(*startMsg, "captureMethod").value_or("auto");
    const std::string videoEncoder = jsonGetString(*startMsg, "videoEncoder").value_or("nvenc");
    const int reqW = static_cast<int>(jsonGetInt(*startMsg, "width").value_or(0));
    const int reqH = static_cast<int>(jsonGetInt(*startMsg, "height").value_or(0));
    const int fps = static_cast<int>(std::clamp<int64_t>(jsonGetInt(*startMsg, "frameRate").value_or(60), 15, 240));
    const int bitrate = static_cast<int>(std::clamp<int64_t>(jsonGetInt(*startMsg, "bitrate").value_or(4000), 300, 50000));
    const bool dynamicBitrate = jsonGetBool(*startMsg, "dynamicBitrate", true);
    const bool shareAudio = jsonGetBool(*startMsg, "shareAudio", false);
    const int audioBitrate = static_cast<int>(std::clamp<int64_t>(jsonGetInt(*startMsg, "audioBitrate").value_or(128), 32, 320));
    const std::string previewPipeName = jsonGetString(*startMsg, "previewPipe").value_or("");
    const std::string previewToken = jsonGetString(*startMsg, "previewToken").value_or("");
    const std::string previewGpu = jsonGetString(*startMsg, "previewGpu").value_or("");

    auto sendFallback = [&](const std::string& reason) {
        out.send("{\"type\":\"fallback\",\"reason\":\"" + jsonEscape(reason) + "\"}");
    };

    const bool obsMode = (sourceType == "obs");
    const bool effectiveShareAudio = obsMode ? true : shareAudio;

    // 1. Resolve capture target & D3D11 device (skipped for external OBS WHIP mode)
    ComPtr<IDXGIAdapter1> adapter;
    ComPtr<IDXGIOutput1> output;
    HMONITOR monitor = nullptr;
    HWND targetHwnd = nullptr;
    DWORD targetPid = 0;
    uint32_t srcW = 1920, srcH = 1080;

    ComPtr<ID3D11Device> d3dDevice;
    ComPtr<ID3D11DeviceContext> d3dCtx;
    std::unique_ptr<CaptureSource> capture;
    GpuEncoder encoder;

    if (!obsMode) {
        if (sourceType == "window") {
            if (sourceHwndNum > 0) {
                HWND candidate = reinterpret_cast<HWND>(static_cast<uintptr_t>(sourceHwndNum));
                if (isCapturableWindow(candidate)) {
                    targetHwnd = candidate;
                    targetPid = resolveWindowPid(targetHwnd);
                }
            }
            if (!targetHwnd) targetHwnd = findObsWindow(sourceId, targetPid);
            if (!targetHwnd) { sendFallback("无法定位目标窗口"); return 0; }
            RECT r{};
            if (IsIconic(targetHwnd)) {
                WINDOWPLACEMENT wp{sizeof(wp)};
                if (GetWindowPlacement(targetHwnd, &wp)) r = wp.rcNormalPosition;
            } else if (DwmGetWindowAttribute(targetHwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)) != S_OK) {
                GetWindowRect(targetHwnd, &r);
            }
            srcW = static_cast<uint32_t>(std::max<LONG>(2, r.right - r.left));
            srcH = static_cast<uint32_t>(std::max<LONG>(2, r.bottom - r.top));
            monitor = MonitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST);
            ComPtr<IDXGIOutput1> tmpOut;
            HMONITOR tmpMon = nullptr;
            uint32_t mw = 0, mh = 0;
            findMonitorAdapter("", adapter, tmpOut, tmpMon, mw, mh, monitor);
        } else if (sourceType == "screen") {
            if (!findMonitorAdapter(sourceId, adapter, output, monitor, srcW, srcH)) {
                sendFallback("无法定位显示器");
                return 0;
            }
        } else {
            sendFallback("不支持的采集源类型");
            return 0;
        }

        if (!createD3D11(adapter.Get(), d3dDevice, d3dCtx)) {
            sendFallback("无法创建 D3D11 设备");
            return 0;
        }

        HMONITOR activeMon = (sourceType == "window" && targetHwnd)
            ? MonitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST)
            : monitor;
        MonitorHdrInfo hdrInfo = queryMonitorHdrInfo(activeMon);
        if (sourceType == "screen" && captureMethod == "dxgi") {
            auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
            bool isHdr = false;
            if (dxgi->init(isHdr)) {
                dxgi->setHdrMode(hdrInfo.isHdr || isHdr, hdrInfo.sdrWhiteScale);
                hdrInfo.isHdr = hdrInfo.isHdr || isHdr;
                capture = std::move(dxgi);
            }
        }
        if (!capture) {
            auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
            if (wgc->init(sourceType == "window" ? targetHwnd : nullptr, sourceType == "screen" ? monitor : nullptr, hdrInfo.isHdr)) {
                capture = std::move(wgc);
            } else if (sourceType == "screen" && output) {
                auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
                bool isHdr = false;
                if (dxgi->init(isHdr)) {
                    dxgi->setHdrMode(hdrInfo.isHdr || isHdr, hdrInfo.sdrWhiteScale);
                    hdrInfo.isHdr = hdrInfo.isHdr || isHdr;
                    capture = std::move(dxgi);
                }
            } else if (!(sourceType == "window" && targetHwnd && IsIconic(targetHwnd))) {
                sendFallback("原生画面采集初始化失败");
                return 0;
            }
        }
        std::fprintf(stderr, "[NativePub] capture=%s hdr=%d sdrWhiteScale=%.2f\n",
            capture ? capture->backendName() : "none", hdrInfo.isHdr ? 1 : 0, hdrInfo.sdrWhiteScale);

        uint32_t encW = std::max<uint32_t>(2, srcW & ~1u);
        uint32_t encH = std::max<uint32_t>(2, srcH & ~1u);
        if (reqW > 0 && reqH > 0 && srcW > 0 && srcH > 0) {
            // Fit source aspect ratio inside reqW x reqH without baking black bars into the stream.
            const double scale = std::min(1.0, std::min(static_cast<double>(reqW) / srcW, static_cast<double>(reqH) / srcH));
            encW = std::max<uint32_t>(2, static_cast<uint32_t>(std::lround(srcW * scale)) & ~1u);
            encH = std::max<uint32_t>(2, static_cast<uint32_t>(std::lround(srcH * scale)) & ~1u);
        }

        std::string encErr;
        if (!encoder.init(d3dDevice.Get(), d3dCtx.Get(), videoEncoder, encW, encH, fps, bitrate, dynamicBitrate, encErr)) {
            sendFallback(encErr);
            return 0;
        }
    }

    KeyframeHub keyHub;
    BweBitrateHub bweHub(obsMode ? bitrate : encoder.bitrateKbps(),
                         [&](int kbps) { if (!obsMode) encoder.updateBitrate(kbps); });
    UdpFecServer udpServer(keyHub, bweHub,
        obsMode ? kVideoCodecH264 : encoder.codecType(),
        [&]() { return obsMode ? bitrate : encoder.bitrateKbps(); },
        effectiveShareAudio, audioBitrate);
    if (obsMode) udpServer.setObsMode(true);
    udpServer.start();

    // 2. Create audio ring for shared audio (WASAPI capture in native mode, on-demand Opus decode in OBS mode)
    std::shared_ptr<AudioRing> audioRing;
    std::unique_ptr<WasapiCaptureThread> wasapi;
    if (effectiveShareAudio) {
        audioRing = std::make_shared<AudioRing>();
    }
    if (!obsMode && shareAudio) {
        wasapi = std::make_unique<WasapiCaptureThread>(audioRing, sourceType == "window" ? targetPid : 0,
            [&](const float* pcm, size_t samples) { udpServer.pushAudioPcmFloat(pcm, samples); });
        if (!wasapi->start()) {
            sendFallback("原生共享音频初始化失败");
            return 0;
        }
    }

    // 3. Create libwebrtc PeerConnectionFactory
    auto network = Thread::CreateWithSocketServer(), worker = Thread::Create(), signaling = Thread::Create();
    if (!network->Start() || !worker->Start() || !signaling->Start()) return 3;

    std::atomic<bool> running{true};
    std::atomic<uint64_t> capturedFrames{0};
    std::atomic<uint64_t> encodedFrames{0};
    std::atomic<uint32_t> obsWidth{static_cast<uint32_t>(reqW > 0 ? reqW : 1920)};
    std::atomic<uint32_t> obsHeight{static_cast<uint32_t>(reqH > 0 ? reqH : 1080)};
    std::atomic<int> activeWebrtcPeers{0};
    std::atomic<uint64_t> webrtcInitEpoch{0};
    ObsReferenceWhite obsReferenceWhite;
    auto videoSource = make_ref_counted<PublisherVideoTrackSource>();

    class LowLatencyFieldTrials final : public FieldTrialsView {
    public:
        std::string Lookup(absl::string_view key) const override {
            if (key == "WebRTC-Video-Pacing") return "factor:2.5,max_delay:20ms";
            if (key == "WebRTC-Pacer-KeyframeFlushing") return "Enabled";
            if (key == "WebRTC-Pacer-FastRetransmissions") return "Enabled";
            if (key == "WebRTC-FrameDropper") return "Disabled";
            if (key == "WebRTC-FlexFEC-03-Advertised") return "Enabled";
            if (key == "WebRTC-FlexFEC-03") return "Enabled";
            return {};
        }
        std::unique_ptr<FieldTrialsView> CreateCopy() const override {
            return std::make_unique<LowLatencyFieldTrials>();
        }
    };

    PeerConnectionFactoryDependencies deps;
    // Avoid libwebrtc's default 1.1x strict screenshare pacing (which stretches multi-packet frames to 60ms+ at 30fps/low bitrate).
    deps.env = CreateEnvironment(std::make_unique<LowLatencyFieldTrials>());
    deps.network_thread = network.get();
    deps.worker_thread = worker.get();
    deps.signaling_thread = signaling.get();
    deps.adm = TestAudioDeviceModule::Create(*deps.env,
        audioRing ? std::make_unique<WasapiAudioCapturer>(audioRing) : nullptr,
        obsMode ? TestAudioDeviceModule::CreateDiscardRenderer(48000, 2) : nullptr);
    deps.audio_encoder_factory = CreateAudioEncoderFactory<StereoOpusEncoder>();
    deps.audio_decoder_factory = CreateAudioDecoderFactory<AudioDecoderOpus>();
    std::atomic<int> ignorePliPeers{0};
    deps.video_encoder_factory = std::make_unique<PublisherVideoEncoderFactory>(
        keyHub, bweHub,
        [&]() { return obsMode ? udpServer.codecType() : encoder.codecType(); },
        ignorePliPeers, &webrtcInitEpoch);
    if (obsMode) {
        deps.video_decoder_factory = std::make_unique<PassthroughVideoDecoderFactory>(
            keyHub, udpServer, encodedFrames, obsWidth, obsHeight,
            videoSource, activeWebrtcPeers, webrtcInitEpoch, obsReferenceWhite);
    }
    EnableMedia(deps);

    auto factory = CreateModularPeerConnectionFactory(std::move(deps));
    if (!factory) { sendFallback("libwebrtc 工厂初始化失败"); return 0; }
    PeerConnectionFactoryInterface::Options options;
    options.network_ignore_mask = 0;
    factory->SetOptions(options);

    scoped_refptr<VideoTrackInterface> videoTrack;
    scoped_refptr<AudioTrackInterface> audioTrack;
    signaling->BlockingCall([&] {
        videoTrack = factory->CreateVideoTrack(videoSource, "screensh-video");
        if (effectiveShareAudio) {
            AudioOptions aopts;
            aopts.echo_cancellation = false;
            aopts.auto_gain_control = false;
            aopts.noise_suppression = false;
            aopts.highpass_filter = false;
            aopts.stereo_swapping = false;
            auto audioSource = factory->CreateAudioSource(aopts);
            audioTrack = factory->CreateAudioTrack("screensh-audio", audioSource.get());
        }
    });

    std::unique_ptr<ObsWhipIngress> whipIngress;

    if (obsMode) {
        whipIngress = std::make_unique<ObsWhipIngress>(
            factory.get(), signaling.get(), udpServer, out, reqW, reqH, bitrate, obsWidth, obsHeight,
            audioRing, activeWebrtcPeers);
        std::string whipUrl;
        if (!whipIngress->start(whipUrl)) {
            sendFallback("无法启动本地 WHIP 接收服务");
            return 0;
        }
        out.send("{\"type\":\"whipReady\",\"whipUrl\":\"" + jsonEscape(whipUrl) + "\"}");
    } else {
        out.send("{\"type\":\"ready\",\"width\":" + std::to_string(encoder.width()) +
            ",\"height\":" + std::to_string(encoder.height()) +
            ",\"bitrate\":" + std::to_string(encoder.bitrateKbps()) +
            ",\"actualEncoder\":\"" + jsonEscape(encoder.actualEncoder()) +
            "\",\"captureBackend\":\"" + jsonEscape(capture ? capture->backendName() : "wgc") + "\"}");
    }

    struct HighResTimerScope {
        HighResTimerScope() { timeBeginPeriod(1); }
        ~HighResTimerScope() { timeEndPeriod(1); }
    } highResTimer;

    // 4. Decoupled capture thread + GPU encode/fan-out thread (3-slot triple-buffered mailbox)
    PreviewPipe previewPipe(previewPipeName, previewToken, previewGpu);

    constexpr uint32_t kBlackW = 320, kBlackH = 180;
    ComPtr<ID3D11Texture2D> blackTex;
    if (!obsMode && d3dDevice) {
        std::vector<uint32_t> blackPixels(kBlackW * kBlackH, 0xFF000000u);
        D3D11_TEXTURE2D_DESC bdesc{};
        bdesc.Width = kBlackW;
        bdesc.Height = kBlackH;
        bdesc.MipLevels = 1;
        bdesc.ArraySize = 1;
        bdesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        bdesc.SampleDesc.Count = 1;
        bdesc.Usage = D3D11_USAGE_DEFAULT;
        bdesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
        D3D11_SUBRESOURCE_DATA binit{};
        binit.pSysMem = blackPixels.data();
        binit.SysMemPitch = kBlackW * 4;
        d3dDevice->CreateTexture2D(&bdesc, &binit, &blackTex);
    }

    struct FrameSlot {
        ComPtr<ID3D11Texture2D> tex;
        uint32_t texW = 0, texH = 0;
        uint32_t w = 0, h = 0;
        DXGI_FORMAT format = DXGI_FORMAT_UNKNOWN;
        int64_t capturedAtUs = 0;
    };
    struct FrameMailbox {
        std::mutex mu;
        std::condition_variable cv;
        FrameSlot slots[3];
        int latestIdx = -1;
        int readingIdx = -1;
        uint64_t seq = 0;
        bool black = false;
        bool needImmediateBlack = false;

        void publish(ID3D11Device* dev, ID3D11DeviceContext* ctx, ID3D11Texture2D* src, uint32_t w, uint32_t h) {
            D3D11_TEXTURE2D_DESC desc{};
            src->GetDesc(&desc);
            int writeIdx = -1;
            {
                std::lock_guard lock(mu);
                for (int i = 0; i < 3; ++i) {
                    if (i != latestIdx && i != readingIdx) { writeIdx = i; break; }
                }
            }
            if (writeIdx < 0) return;
            auto& slot = slots[writeIdx];
            if (!slot.tex || slot.texW != desc.Width || slot.texH != desc.Height || slot.format != desc.Format) {
                D3D11_TEXTURE2D_DESC cdesc = desc;
                cdesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
                cdesc.MiscFlags = 0;
                cdesc.Usage = D3D11_USAGE_DEFAULT;
                cdesc.CPUAccessFlags = 0;
                slot.tex.Reset();
                if (FAILED(dev->CreateTexture2D(&cdesc, nullptr, &slot.tex))) return;
                slot.texW = desc.Width;
                slot.texH = desc.Height;
                slot.format = desc.Format;
            }
            ctx->CopyResource(slot.tex.Get(), src);
            {
                std::lock_guard lock(mu);
                slot.w = w;
                slot.h = h;
                slot.capturedAtUs = TimeMicros();
                latestIdx = writeIdx;
                black = false;
                ++seq;
            }
            cv.notify_one();
        }

        void setBlack(bool immediate) {
            {
                std::lock_guard lock(mu);
                black = true;
                if (immediate) needImmediateBlack = true;
                ++seq;
            }
            cv.notify_one();
        }

        void notifyAll() { cv.notify_all(); }
    } mailbox;

    const auto isWindowUnavailable = [](HWND hwnd) -> bool {
        if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
        DWORD cloaked = 0;
        if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return true;
        return false;
    };

    const int acquireWaitMs = std::clamp(1000 / fps, 4, 16);

    auto queryOutputFrameIntervalUs = [&](IDXGIOutput* out) -> double {
        double intervalUs = 1000000.0 / static_cast<double>(fps);
        if (!out) return intervalUs;
        DXGI_OUTPUT_DESC outDesc{};
        if (FAILED(out->GetDesc(&outDesc))) return intervalUs;
        const UINT modeW = static_cast<UINT>(outDesc.DesktopCoordinates.right - outDesc.DesktopCoordinates.left);
        const UINT modeH = static_cast<UINT>(outDesc.DesktopCoordinates.bottom - outDesc.DesktopCoordinates.top);
        UINT numModes = 0;
        if (SUCCEEDED(out->GetDisplayModeList(DXGI_FORMAT_B8G8R8A8_UNORM, 0, &numModes, nullptr)) && numModes > 0) {
            std::vector<DXGI_MODE_DESC> modes(numModes);
            if (SUCCEEDED(out->GetDisplayModeList(DXGI_FORMAT_B8G8R8A8_UNORM, 0, &numModes, modes.data()))) {
                double bestDiff = 1e9;
                for (UINT i = 0; i < numModes; ++i) {
                    if (modes[i].Width == modeW && modes[i].Height == modeH &&
                        modes[i].RefreshRate.Numerator > 0 && modes[i].RefreshRate.Denominator > 0) {
                        const double hz = static_cast<double>(modes[i].RefreshRate.Numerator) /
                            static_cast<double>(modes[i].RefreshRate.Denominator);
                        const double diff = std::abs(hz - static_cast<double>(fps));
                        if (diff < bestDiff && diff <= 1.5) {
                            bestDiff = diff;
                            intervalUs = 1000000.0 * static_cast<double>(modes[i].RefreshRate.Denominator) /
                                static_cast<double>(modes[i].RefreshRate.Numerator);
                        }
                    }
                }
                if (bestDiff <= 1.5) return intervalUs;
            }
        }
        DEVMODEW dm{};
        dm.dmSize = sizeof(dm);
        if (EnumDisplaySettingsW(outDesc.DeviceName, ENUM_CURRENT_SETTINGS, &dm) && dm.dmDisplayFrequency > 1) {
            const double hz = static_cast<double>(dm.dmDisplayFrequency);
            if (std::abs(hz - static_cast<double>(fps)) <= 1.5) {
                intervalUs = 1000000.0 / hz;
            }
        }
        return intervalUs;
    };
    const double frameIntervalUs = queryOutputFrameIntervalUs(output.Get());

    std::atomic<float> sdrWhiteScale{1.0f};
    std::thread captureThread;
    if (!obsMode) {
        HMONITOR initMon = (sourceType == "window" && targetHwnd)
            ? MonitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST)
            : monitor;
        MonitorHdrInfo initHdr = queryMonitorHdrInfo(initMon);
        sdrWhiteScale.store(initHdr.sdrWhiteScale, std::memory_order_relaxed);
        captureThread = std::thread([&, initHdr] {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED);
        ComPtr<IDXGIFactory1> dxgiFactory;
        CreateDXGIFactory1(IID_PPV_ARGS(&dxgiFactory));
        int64_t lastTopologyCheckUs = TimeMicros();
        bool lastHdrActive = initHdr.isHdr;
        float lastSdrScale = initHdr.sdrWhiteScale;
        bool windowHidden = (sourceType == "window") && isWindowUnavailable(targetHwnd);
        if (windowHidden) mailbox.setBlack(true);
        int64_t restoredAtUs = 0;
        bool gotFrameSinceRestore = true;
        int64_t lastRebindCheckUs = 0;
        int64_t lastDxgiPublishUs = 0;
        int screenErrCount = 0;
        const int64_t capMinIntervalUs = static_cast<int64_t>(frameIntervalUs * 0.75);

        while (running) {
            const int64_t loopNowUs = TimeMicros();
            if ((loopNowUs - lastTopologyCheckUs) >= 1000000) {
                lastTopologyCheckUs = loopNowUs;
                if (sourceType == "screen" && dxgiFactory && !dxgiFactory->IsCurrent()) {
                    dxgiFactory.Reset();
                    CreateDXGIFactory1(IID_PPV_ARGS(&dxgiFactory));
                    ComPtr<IDXGIAdapter1> newAdapter;
                    ComPtr<IDXGIOutput1> newOutput;
                    HMONITOR newMon = nullptr;
                    uint32_t nw = 0, nh = 0;
                    if (findMonitorAdapter(sourceId, newAdapter, newOutput, newMon, nw, nh)) {
                        output = newOutput;
                        monitor = newMon;
                    }
                    if (capture && std::strcmp(capture->backendName(), "dxgi") == 0 && output) {
                        capture.reset();
                        auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
                        bool isHdr = false;
                        if (dxgi->init(isHdr)) {
                            dxgi->setHdrMode(lastHdrActive || isHdr, lastSdrScale);
                            capture = std::move(dxgi);
                            keyHub.requestImmediate();
                        }
                    }
                }
                HMONITOR curMon = (sourceType == "window" && targetHwnd)
                    ? MonitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST)
                    : monitor;
                const MonitorHdrInfo curHdr = queryMonitorHdrInfo(curMon);
                sdrWhiteScale.store(curHdr.sdrWhiteScale, std::memory_order_relaxed);
                if (curHdr.isHdr != lastHdrActive || std::abs(curHdr.sdrWhiteScale - lastSdrScale) > 0.01f) {
                    lastHdrActive = curHdr.isHdr;
                    lastSdrScale = curHdr.sdrWhiteScale;
                    if (capture) capture->setHdrMode(lastHdrActive, lastSdrScale);
                    std::fprintf(stderr, "[NativePub] hdr_update hdr=%d sdrWhiteScale=%.2f\n",
                        lastHdrActive ? 1 : 0, lastSdrScale);
                }
            }
            if (sourceType == "window") {
                const bool nowHidden = isWindowUnavailable(targetHwnd);
                if (nowHidden) {
                    if (!windowHidden) {
                        windowHidden = true;
                        mailbox.setBlack(true);
                    }
                    if (capture) {
                        ComPtr<ID3D11Texture2D> staleTex;
                        uint32_t staleW = 0, staleH = 0;
                        if (capture->acquire(staleTex, staleW, staleH, 0) == CaptureStatus::ok) {
                            capture->releaseFrame();
                        }
                    }
                    const int64_t nowUs = TimeMicros();
                    if ((!targetHwnd || !IsWindow(targetHwnd)) && (nowUs - lastRebindCheckUs) >= 400000) {
                        lastRebindCheckUs = nowUs;
                        DWORD newPid = 0;
                        HWND reopened = findObsWindow(sourceId, newPid);
                        if (reopened && !isWindowUnavailable(reopened)) {
                            targetHwnd = reopened;
                            capture.reset();
                            auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                            if (wgc->init(targetHwnd, nullptr, lastHdrActive)) capture = std::move(wgc);
                            if (shareAudio && audioRing && newPid && newPid != targetPid) {
                                targetPid = newPid;
                                if (wasapi) wasapi->stop();
                                wasapi = std::make_unique<WasapiCaptureThread>(audioRing, targetPid,
                                    [&](const float* pcm, size_t samples) { udpServer.pushAudioPcmFloat(pcm, samples); });
                                wasapi->start();
                            }
                            continue;
                        }
                    }
                    Sleep(16);
                    continue;
                }
                if (windowHidden) {
                    windowHidden = false;
                    restoredAtUs = TimeMicros();
                    gotFrameSinceRestore = false;
                    keyHub.requestImmediate();
                }
            }

            ComPtr<ID3D11Texture2D> tex;
            uint32_t fw = 0, fh = 0;
            const auto status = capture ? capture->acquire(tex, fw, fh, acquireWaitMs) : CaptureStatus::error;
            if (status == CaptureStatus::hdrFallback) {
                capture.reset();
                auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                if (wgc->init(sourceType == "window" ? targetHwnd : nullptr, sourceType == "screen" ? monitor : nullptr, lastHdrActive)) {
                    capture = std::move(wgc);
                    keyHub.requestImmediate();
                    continue;
                }
                sendFallback("检测到 HDR 画面且 WGC 切换失败，自动回退 OBS");
                running = false;
                mailbox.notifyAll();
                break;
            }
            if (sourceType == "window") {
                if (status == CaptureStatus::ok && tex) {
                    gotFrameSinceRestore = true;
                } else if (status == CaptureStatus::error || (!gotFrameSinceRestore && (TimeMicros() - restoredAtUs) >= 250000)) {
                    restoredAtUs = TimeMicros();
                    capture.reset();
                    auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                    if (wgc->init(targetHwnd, nullptr, lastHdrActive)) {
                        capture = std::move(wgc);
                        keyHub.requestImmediate();
                    }
                    continue;
                }
            } else if (status == CaptureStatus::error) {
                ++screenErrCount;
                Sleep(std::min(200, 30 * screenErrCount));
                capture.reset();
                syncThreadDesktop();
                if (d3dDevice && FAILED(d3dDevice->GetDeviceRemovedReason())) {
                    sendFallback("显卡设备重置，自动回退 OBS");
                    running = false;
                    mailbox.notifyAll();
                    break;
                }
                ComPtr<IDXGIAdapter1> newAdapter;
                ComPtr<IDXGIOutput1> newOutput;
                HMONITOR newMon = nullptr;
                uint32_t nw = 0, nh = 0;
                if (findMonitorAdapter(sourceId, newAdapter, newOutput, newMon, nw, nh)) {
                    output = newOutput;
                    monitor = newMon;
                }
                if (screenErrCount <= 3 && captureMethod == "dxgi" && output) {
                    auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
                    bool isHdr = false;
                    if (dxgi->init(isHdr)) {
                        dxgi->setHdrMode(lastHdrActive || isHdr, lastSdrScale);
                        capture = std::move(dxgi);
                        keyHub.requestImmediate();
                        continue;
                    }
                }
                if (monitor) {
                    auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                    if (wgc->init(nullptr, monitor, lastHdrActive)) {
                        capture = std::move(wgc);
                        keyHub.requestImmediate();
                        continue;
                    }
                }
                continue;
            }
            if (status == CaptureStatus::ok && tex) {
                screenErrCount = 0;
                capturedFrames.fetch_add(1, std::memory_order_relaxed);
                const bool isDxgi = capture && std::strcmp(capture->backendName(), "dxgi") == 0;
                const int64_t nowCapUs = TimeMicros();
                if (!isDxgi || (nowCapUs - lastDxgiPublishUs) >= capMinIntervalUs) {
                    lastDxgiPublishUs = nowCapUs;
                    mailbox.publish(d3dDevice.Get(), d3dCtx.Get(), tex.Get(), fw, fh);
                }
                capture->releaseFrame();
            }
        }
        SetThreadExecutionState(ES_CONTINUOUS);
        });
    }

    std::thread encodeThread;
    if (!obsMode) {
        encodeThread = std::thread([&] {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        const double minIntervalUs = frameIntervalUs;
        constexpr int64_t kIdleHeartbeatUs = 200000; // 5 fps keepalive for minimized/static sources
        int64_t lastEncodeUs = 0;
        double nextTargetUs = 0.0;
        int64_t rateWindowStartUs = TimeMicros();
        uint64_t rateWindowBytes = 0;
        uint64_t diagLastCap = 0, diagLastEnc = 0;
        int64_t diagLastUs = TimeMicros();
        int64_t diagEncUsSum = 0;
        uint32_t diagEncCnt = 0;
        int64_t diagProcMinUs = INT64_MAX;
        int64_t diagProcMaxUs = 0;
        int64_t diagProcUsSum = 0;
        uint32_t diagProcCnt = 0;
        uint64_t lastEncodedSeq = 0;
        std::vector<uint8_t> encodedBytes;
        HdrToneMapper hdrToneMapper;

        while (running) {
            if (udpServer.congestionBacklog()) {
                Sleep(2);
                continue;
            }
            ComPtr<ID3D11Texture2D> srcTex;
            uint32_t sw = 0, sh = 0;
            int64_t frameCapturedAtUs = 0;
            bool isNew = false;
            bool isBlack = false;
            bool immediateBlack = false;
            bool requestedKey = false;
            bool paceWait = false;
            int acquiredIdx = -1;
            {
                std::unique_lock lock(mailbox.mu);
                mailbox.cv.wait_for(lock, std::chrono::milliseconds(acquireWaitMs), [&] {
                    return !running || mailbox.seq != lastEncodedSeq || mailbox.needImmediateBlack;
                });
                if (!running) break;
                const int64_t nowCheckUs = TimeMicros();
                isBlack = mailbox.black;
                immediateBlack = mailbox.needImmediateBlack;
                requestedKey = keyHub.consume();
                if (isBlack) {
                    const bool needKeyNow = immediateBlack || requestedKey || (nowCheckUs - lastEncodeUs) >= kIdleHeartbeatUs;
                    if (needKeyNow && blackTex) {
                        mailbox.needImmediateBlack = false;
                        lastEncodedSeq = mailbox.seq;
                        srcTex = blackTex;
                        sw = kBlackW;
                        sh = kBlackH;
                    }
                } else if (mailbox.latestIdx >= 0) {
                    isNew = (mailbox.seq != lastEncodedSeq);
                    const bool elapsedOk = (static_cast<double>(nowCheckUs) + minIntervalUs * 0.25) >= nextTargetUs;
                    const bool heartbeatDue = !isNew && (nowCheckUs - lastEncodeUs) >= kIdleHeartbeatUs;
                    if ((isNew && elapsedOk) || heartbeatDue || requestedKey) {
                        acquiredIdx = mailbox.latestIdx;
                        mailbox.readingIdx = acquiredIdx;
                        lastEncodedSeq = mailbox.seq;
                        srcTex = mailbox.slots[acquiredIdx].tex;
                        sw = mailbox.slots[acquiredIdx].w;
                        sh = mailbox.slots[acquiredIdx].h;
                        frameCapturedAtUs = mailbox.slots[acquiredIdx].capturedAtUs;
                    } else if (isNew && !elapsedOk) {
                        paceWait = true;
                    }
                }
            }
            if (!srcTex || !sw || !sh) {
                if (paceWait) Sleep(1);
                continue;
            }

            const int64_t nowUs = TimeMicros();
            const bool needKey = requestedKey || immediateBlack;
            if (!isBlack && acquiredIdx >= 0) {
                const DXGI_FORMAT srcFmt = mailbox.slots[acquiredIdx].format;
                if (srcFmt == DXGI_FORMAT_R16G16B16A16_FLOAT || srcFmt == DXGI_FORMAT_R10G10B10A2_UNORM) {
                    if (ID3D11Texture2D* mapped = hdrToneMapper.convert(
                            d3dDevice.Get(), d3dCtx.Get(), srcTex.Get(), srcFmt, sw, sh,
                            sdrWhiteScale.load(std::memory_order_relaxed))) {
                        srcTex = mapped;
                    }
                }
            }
            previewPipe.publish(d3dDevice.Get(), d3dCtx.Get(), srcTex.Get(), sw, sh, nowUs);
            bool isKey = false;
            const int64_t pts90k = (nowUs * 9) / 100;
            const int64_t encStartUs = TimeMicros();
            const bool ok = encoder.encode(srcTex.Get(), sw, sh, pts90k, needKey, encodedBytes, isKey);
            const int64_t encDoneUs = TimeMicros();
            diagEncUsSum += (encDoneUs - encStartUs);
            diagEncCnt++;
            const int64_t procUs = frameCapturedAtUs > 0 ? (encDoneUs - frameCapturedAtUs) : (encDoneUs - encStartUs);
            if (procUs < diagProcMinUs) diagProcMinUs = procUs;
            if (procUs > diagProcMaxUs) diagProcMaxUs = procUs;
            diagProcUsSum += procUs;
            diagProcCnt++;
            if (acquiredIdx >= 0) {
                std::lock_guard lock(mailbox.mu);
                mailbox.readingIdx = -1;
            }
            if (!ok || encodedBytes.empty()) continue;

            lastEncodeUs = nowUs;
            if (isNew && !isBlack) {
                const double nowD = static_cast<double>(nowUs);
                nextTargetUs = (nextTargetUs <= 0.0 || nowD - nextTargetUs > minIntervalUs)
                    ? (nowD + minIntervalUs)
                    : (nextTargetUs + minIntervalUs);
            }
            if (!isBlack) {
                rateWindowBytes += encodedBytes.size();
                const int64_t windowElapsedUs = nowUs - rateWindowStartUs;
                if (windowElapsedUs >= 500000) {
                    const int sentKbps = static_cast<int>((rateWindowBytes * 8000ULL) / static_cast<uint64_t>(windowElapsedUs));
                    bweHub.updateActualSentKbps(sentKbps);
                    rateWindowStartUs = nowUs;
                    rateWindowBytes = 0;
                }
            }
            encodedFrames.fetch_add(1, std::memory_order_relaxed);
            if (nowUs - diagLastUs >= 1000000) {
                const double dt = (nowUs - diagLastUs) / 1000000.0;
                const uint64_t curCap = capturedFrames.load(std::memory_order_relaxed);
                const uint64_t curEnc = encodedFrames.load(std::memory_order_relaxed);
                const double capFps = (curCap - diagLastCap) / dt;
                const double encFps = (curEnc - diagLastEnc) / dt;
                const double avgEncMs = diagEncCnt ? (diagEncUsSum / 1000.0 / diagEncCnt) : 0.0;
                const double procMinMs = diagProcCnt ? (diagProcMinUs / 1000.0) : 0.0;
                const double procMaxMs = diagProcCnt ? (diagProcMaxUs / 1000.0) : 0.0;
                const double procAvgMs = diagProcCnt ? (diagProcUsSum / 1000.0 / diagProcCnt) : 0.0;
                char dbuf[256];
                std::snprintf(dbuf, sizeof(dbuf), "%s %.0f->%.0f/%dfps %.1fms %s proc=%.2f/%.2f/%.2f",
                    capture ? capture->backendName() : "none", capFps,
                    encFps, fps, avgEncMs, encoder.actualEncoder().c_str(),
                    procMinMs, procMaxMs, procAvgMs);
                udpServer.setSenderDiag(dbuf);
                diagLastCap = curCap; diagLastEnc = curEnc; diagLastUs = nowUs;
                diagEncUsSum = 0; diagEncCnt = 0;
                diagProcMinUs = INT64_MAX; diagProcMaxUs = 0; diagProcUsSum = 0; diagProcCnt = 0;
            }
            udpServer.sendVideoFrame(encodedBytes.data(), encodedBytes.size(), static_cast<uint64_t>(nowUs), isKey);
            if (activeWebrtcPeers.load(std::memory_order_relaxed) > 0) {
                auto payload = EncodedImageBuffer::Create(encodedBytes.data(), encodedBytes.size());
                auto buf = make_ref_counted<EncodedPassthroughBuffer>(
                    std::move(payload),
                    isKey ? VideoFrameType::kVideoFrameKey : VideoFrameType::kVideoFrameDelta,
                    encoder.width(), encoder.height());
                auto frame = VideoFrame::Builder()
                    .set_video_frame_buffer(std::move(buf))
                    .set_timestamp_us(nowUs)
                    .build();
                videoSource->push(frame);
            }
        }
        });
    }

    // 5. Signaling control loop on stdin
    std::map<std::string, std::unique_ptr<ViewerPeer>> peers;
    auto closePeerOnSignaling = [&](const std::string& id, const std::string& reason) {
        udpServer.removePeer(id);
        auto it = peers.find(id);
        if (it == peers.end()) return;
        it->second->stop();
        peers.erase(it);
        if (!reason.empty()) {
            out.send("{\"type\":\"peerEnded\",\"peerId\":\"" + jsonEscape(id) +
                "\",\"message\":\"" + jsonEscape(reason) + "\"}");
        }
    };

    while (running) {
        auto msg = readMessage();
        if (!msg) break;
        const std::string type = jsonGetString(*msg, "type").value_or("");
        if (type == "stop") break;
        if (type == "updateBitrate") {
            if (auto kbps = jsonGetInt(*msg, "bitrate")) bweHub.setUserTarget(static_cast<int>(*kbps));
        } else if (type == "stats") {
            out.send("{\"type\":\"stats\",\"encodedFrames\":" + std::to_string(encodedFrames.load()) +
                ",\"configuredBitrate\":" + std::to_string(obsMode ? bitrate : encoder.bitrateKbps()) + "}");
        } else if (type == "obsReference" && obsMode) {
            obsReferenceWhite.setSource(jsonGetString(*msg, "monitorId").value_or(""),
                static_cast<int>(std::clamp<int64_t>(jsonGetInt(*msg, "sdrWhite").value_or(0), 0, 10000)));
        } else if (type == "requestKeyframe") {
            keyHub.requestImmediate();
        } else if (type == "openPeer") {
            const std::string peerId = jsonGetString(*msg, "peerId").value_or("");
            const bool loopback = jsonGetBool(*msg, "loopback", false);
            const bool ignorePli = jsonGetBool(*msg, "ignorePli", false);
            if (peerId.empty()) continue;
            signaling->PostTask([&, peerId, loopback, ignorePli] {
                closePeerOnSignaling(peerId, "");
                auto postFail = [&](std::string id, std::string reason) {
                    signaling->PostTask([&, id = std::move(id), reason = std::move(reason)] {
                        closePeerOnSignaling(id, reason);
                    });
                };
                const uint32_t udpSid = udpServer.port() ? udpServer.registerPeer(peerId) : 0;
                auto peer = std::make_unique<ViewerPeer>(peerId, loopback, out, postFail,
                    udpSid, udpServer.port(), udpServer.isAv1(), udpServer.hasAudio(), udpServer.isHevc(),
                    &activeWebrtcPeers, ignorePli, &ignorePliPeers);
                PeerConnectionInterface::RTCConfiguration config;
                config.bundle_policy = PeerConnectionInterface::kBundlePolicyMaxBundle;
                config.tcp_candidate_policy = PeerConnectionInterface::kTcpCandidatePolicyDisabled;
                auto res = factory->CreatePeerConnectionOrError(config, PeerConnectionDependencies(peer.get()));
                if (!res.ok()) {
                    udpServer.removePeer(peerId);
                    out.send("{\"type\":\"peerEnded\",\"peerId\":\"" + jsonEscape(peerId) +
                        "\",\"message\":\"" + jsonEscape(res.error().message()) + "\"}");
                    return;
                }
                peer->pc = res.MoveValue();
                BitrateSettings br;
                br.min_bitrate_bps = 300000;
                br.start_bitrate_bps = std::max(bitrate * 1000, 2000000);
                br.max_bitrate_bps = std::max(bitrate * 1000 * 2, 30000000);
                peer->pc->SetBitrate(br);
                RtpTransceiverInit vinit;
                vinit.direction = RtpTransceiverDirection::kSendOnly;
                RtpEncodingParameters vparam;
                vparam.active = true;
                vparam.max_framerate = static_cast<double>(fps);
                vparam.max_bitrate_bps = std::max(bitrate * 1000 * 2, 25000000);
                vinit.send_encodings.push_back(vparam);
                auto vtrans = videoTrack ? peer->pc->AddTransceiver(videoTrack, vinit) : RTCErrorOr<scoped_refptr<RtpTransceiverInterface>>(RTCError::OK());
                if (videoTrack) {
                    peer->markWebrtcActive();
                    if (vtrans.ok() && vtrans.value()->sender()) {
                        RtpParameters params = vtrans.value()->sender()->GetParameters();
                        params.degradation_preference = DegradationPreference::MAINTAIN_FRAMERATE_AND_RESOLUTION;
                        vtrans.value()->sender()->SetParameters(params);
                    }
                }
                if (audioTrack) {
                    RtpTransceiverInit ainit;
                    ainit.direction = RtpTransceiverDirection::kSendOnly;
                    RtpEncodingParameters aparam;
                    aparam.active = true;
                    aparam.network_priority = Priority::kHigh;
                    aparam.bitrate_priority = 4.0;
                    ainit.send_encodings.push_back(aparam);
                    peer->pc->AddTransceiver(audioTrack, ainit);
                }
                auto pcRef = peer->pc;
                peers[peerId] = std::move(peer);
                auto observer = make_ref_counted<PeerCreateOffer>(pcRef,
                    [postFail, peerId](std::string err) { postFail(peerId, std::move(err)); });
                pcRef->CreateOffer(observer.get(), {});
            });
        } else if (type == "answerPeer") {
            const std::string peerId = jsonGetString(*msg, "peerId").value_or("");
            const std::string sdp = jsonGetString(*msg, "sdp").value_or("");
            if (peerId.empty() || sdp.empty()) continue;
            signaling->PostTask([&, peerId, sdp] {
                auto it = peers.find(peerId);
                if (it == peers.end()) return;
                const auto udpInfo = screensh_udpfec::parseSdpUdpFec(sdp);
                if (udpInfo.enabled && udpServer.port()) {
                    it->second->switchToUdpFec();
                    udpServer.activatePeer(peerId, udpInfo.endpoints);
                    return;
                }
                if (!it->second->pc) return;
                SdpParseError err;
                auto answer = CreateSessionDescription(SdpType::kAnswer, sdp, &err);
                if (!answer) { closePeerOnSignaling(peerId, err.description); return; }
                it->second->pc->SetRemoteDescription(std::move(answer), make_ref_counted<PeerSetDesc>(
                    [&, peerId](std::string msg) {
                        signaling->PostTask([&, peerId, msg = std::move(msg)] { closePeerOnSignaling(peerId, msg); });
                    },
                    [&]() { keyHub.requestImmediate(); }));
            });
        } else if (type == "closePeer") {
            const std::string peerId = jsonGetString(*msg, "peerId").value_or("");
            if (peerId.empty()) continue;
            signaling->PostTask([&, peerId] { closePeerOnSignaling(peerId, ""); });
        }
    }

    running = false;
    mailbox.notifyAll();
    if (captureThread.joinable()) captureThread.join();
    if (encodeThread.joinable()) encodeThread.join();
    if (whipIngress) whipIngress->stop();
    if (wasapi) wasapi->stop();
    previewPipe.close();
    signaling->BlockingCall([&] {
        for (auto& [_, p] : peers) p->stop();
        peers.clear();
        audioTrack = nullptr;
        videoTrack = nullptr;
    });
    udpServer.stop();
    encoder.close();
    capture.reset();
    factory = nullptr;
    return 0;
}
