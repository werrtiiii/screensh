#define SCREENSH_WEBRTC_RECEIVER
#include "direct-decoder.cpp"

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <cstdio>
#include <memory>
#include <mutex>
#include <optional>
#include <string>

#include "api/audio_codecs/audio_decoder_factory_template.h"
#include "api/audio_codecs/audio_encoder_factory_template.h"
#include "api/audio_codecs/opus/audio_decoder_opus.h"
#include "api/audio_codecs/opus/audio_encoder_opus.h"
#include "api/create_modular_peer_connection_factory.h"
#include "api/enable_media.h"
#include "api/environment/environment_factory.h"
#include "api/make_ref_counted.h"
#include "api/peer_connection_interface.h"
#include "api/stats/rtc_stats_collector_callback.h"
#include "api/stats/rtcstats_objects.h"
#include "api/video/video_frame_buffer.h"
#include "api/video_codecs/video_decoder_factory.h"
#include "modules/audio_device/include/test_audio_device.h"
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

class OutputPipe {
public:
    int64_t epochMicros(int64_t rtcMillis) const { return epochOffset + rtcMillis * 1000; }

    bool frame(const FrameHeader& header, const void* data) {
        std::lock_guard lock(mutex);
        return std::fwrite(&header, sizeof(header), 1, stdout) == 1 &&
            (!header.size || std::fwrite(data, header.size, 1, stdout) == 1) &&
            std::fflush(stdout) == 0;
    }

    void message(uint32_t format, std::string_view message) {
        frame({0, static_cast<uint32_t>(message.size()), 0, 0, 0, format, 0, 0}, message.data());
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

class NativeDecoder;

struct DecodeSession {
    OutputPipe& output;
    std::atomic<bool> shareGpu;
    std::mutex mutex;
    std::vector<NativeDecoder*> decoders;
};

class NativeDecoder : public VideoDecoder {
public:
    NativeDecoder(DecodeSession& session, AVCodecID codec)
        : session(session), isAv1(codec == AV_CODEC_ID_AV1), decoder(codec, session.shareGpu.load(),
            [this](FrameHeader& header, const void* data, bool display) { return output(header, data, display); },
            [&session](const FrameHeader& header, const void* data) { return session.output.frame(header, data); }) {
        std::lock_guard lock(session.mutex);
        session.decoders.push_back(this);
    }
    ~NativeDecoder() override {
        std::lock_guard lock(session.mutex);
        std::erase(session.decoders, this);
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
        waitingForKey = false;
        hasOutput = false;
        const bool decoded = decoder.decode(packet, 0);
        av_packet_unref(packet);
        if (decoded) return hasOutput ? WEBRTC_VIDEO_CODEC_OK : WEBRTC_VIDEO_CODEC_NO_OUTPUT;
        if (!software) ready = fallback();
        else decoder.reset();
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
        header.decode_us = static_cast<uint32_t>(
            std::max<int64_t>(0, header.decoded_at_us - timing.mapped().decodeStartedAt));
        header.timestamp = session.output.epochMicros(timing.mapped().renderTime);
        if (trace) {
            std::fprintf(stderr, "[ScreenSh TRACE] ffmpeg_output frame_id=%lld rtp=%u epoch_us=%lld decode_us=%u\n",
                static_cast<long long>(header.timestamp), timing.mapped().rtp,
                static_cast<long long>(header.decoded_at_us), header.decode_us);
        }
        if (isAv1) header.flags |= 8;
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
    const bool trace = std::getenv("SCREENSH_TRACE") != nullptr;
    Decoder decoder;
    AVPacket* packet = av_packet_alloc();
    DecodedImageCallback* callback = nullptr;
    std::map<int64_t, TimestampMapping> stamps;
    int64_t serial = 0;
    bool ready = false, software = false, waitingForKey = true, hasOutput = false;
};

class DecoderFactory : public VideoDecoderFactory {
public:
    explicit DecoderFactory(DecodeSession& session) : session(session) {}

    std::vector<SdpVideoFormat> GetSupportedFormats() const override {
        std::vector<SdpVideoFormat> result{SdpVideoFormat("AV1", {{"profile", "0"}})};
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

class Receiver : public PeerConnectionObserver, public AudioTrackSinkInterface {
public:
    Receiver(OutputPipe& output, DecodeSession& session, bool loopback)
        : output(output), session(session), loopback(loopback) {}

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
        if (loopback) {
            for (size_t pos = answer.find("a=candidate:"); pos != std::string::npos;) {
                const auto end = answer.find('\n', pos);
                const size_t length = end == std::string::npos ? answer.size() - pos : end + 1 - pos;
                if (std::string_view(answer).substr(pos, length).find(" 127.0.0.1 ") == std::string_view::npos)
                    answer.erase(pos, length);
                else pos += length;
                pos = answer.find("a=candidate:", pos);
            }
        }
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
            audio = static_cast<AudioTrackInterface*>(track.get());
            audio->AddSink(this);
        } else if (track->kind() == MediaStreamTrackInterface::kVideoKind) {
            video = static_cast<VideoTrackInterface*>(track.get());
        }
    }

    void OnData(const void* samples, int bits, int rate, size_t channels, size_t frames,
                std::optional<int64_t>) override {
        if (bits != 16 || rate != 48000 || !frames || frames > 480 || channels < 1 || channels > 2) return;
        float planar[960];
        const auto* pcm = static_cast<const int16_t*>(samples);
        for (size_t channel = 0; channel < channels; ++channel)
            for (size_t frame = 0; frame < frames; ++frame)
                planar[channel * frames + frame] = pcm[frame * channels + channel] / 32768.f;
        output.frame({output.epochMicros(TimeMillis()), static_cast<uint32_t>(frames * channels * sizeof(float)),
            0, static_cast<uint32_t>(frames), static_cast<uint32_t>(channels), 3, 0, 0}, planar);
    }

    void keyframe() { if (video) video->GetSource()->GenerateKeyFrame(); }
    void stats() {
        if (!pc) return;
        auto observer = make_ref_counted<Stats>(output, session);
        pc->GetStats(observer.get());
    }
    void stop() {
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
    const bool loopback;
    bool sentAnswer = false;
    scoped_refptr<AudioTrackInterface> audio;
    scoped_refptr<VideoTrackInterface> video;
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
} // namespace

int main(int argc, char** argv) {
    if (argc == 2 && !std::strcmp(argv[1], "--self-test"))
        return avcodec_find_decoder(AV_CODEC_ID_H264) && avcodec_find_decoder(AV_CODEC_ID_AV1) ? 0 : 3;
    bool loopback = false, gpu = false;
    for (int i = 1; i < argc; ++i) {
        if (!std::strcmp(argv[i], "--loopback")) loopback = true;
        else if (!std::strcmp(argv[i], "--share-gpu")) gpu = true;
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

    OutputPipe output;
    SdpParseError parseError;
    auto offer = CreateSessionDescription(SdpType::kOffer, sdp, &parseError);
    if (!offer) {
        output.message(kError, parseError.description);
        return 2;
    }
    DecodeSession session{output, gpu, {}, {}};
    Receiver receiver(output, session, loopback);
    auto network = Thread::CreateWithSocketServer(), worker = Thread::Create(), signaling = Thread::Create();
    if (!network->Start() || !worker->Start() || !signaling->Start()) return 3;
    PeerConnectionFactoryDependencies deps;
    deps.env = CreateEnvironment();
    deps.network_thread = network.get();
    deps.worker_thread = worker.get();
    deps.signaling_thread = signaling.get();
    // Drive NetEQ on WebRTC's 10 ms playout clock. The track sink forwards the
    // PCM to Electron, so the headless device discards the local speaker mix.
    deps.adm = TestAudioDeviceModule::Create(*deps.env, nullptr,
        TestAudioDeviceModule::CreateDiscardRenderer(48000, 2));
    deps.audio_encoder_factory = CreateAudioEncoderFactory<AudioEncoderOpus>();
    deps.audio_decoder_factory = CreateAudioDecoderFactory<AudioDecoderOpus>();
    deps.video_decoder_factory = std::make_unique<DecoderFactory>(session);
    EnableMedia(deps);
    auto factory = CreateModularPeerConnectionFactory(std::move(deps));
    if (!factory) return 3;
    PeerConnectionFactoryInterface::Options options;
    if (loopback) options.network_ignore_mask = ~ADAPTER_TYPE_LOOPBACK;
    factory->SetOptions(options);

    const bool started = signaling->BlockingCall([&] {
        PeerConnectionInterface::RTCConfiguration config;
        config.bundle_policy = PeerConnectionInterface::kBundlePolicyMaxBundle;
        config.tcp_candidate_policy = PeerConnectionInterface::kTcpCandidatePolicyDisabled;
        config.audio_jitter_buffer_fast_accelerate = true;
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
        if (command.size == 1) signaling->PostTask([&receiver] { receiver.keyframe(); });
        else if (command.size == 2) signaling->PostTask([&receiver] { receiver.stats(); });
        else if (command.size == 0) {
            std::lock_guard lock(session.mutex);
            const auto handle = static_cast<uint64_t>(command.timestamp);
            if (!handle) session.shareGpu = false;
            for (auto* decoder : session.decoders) decoder->releaseTexture(handle);
        }
    }
    signaling->BlockingCall([&receiver] { receiver.stop(); });
    factory = nullptr;
    return 0;
}
