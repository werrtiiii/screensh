// screensh-direct-webrtc.exe entry point.
#include "prelude.hpp"
#include "../common/sdp-util.hpp"
#include "sdp-util.hpp"
#include "output-pipe.hpp"
#include "relay-bridge.hpp"
#include "native-decoder.hpp"
#include "stats.hpp"
#include "relay-peer.hpp"
#include "receiver.hpp"
#include "stereo-opus.hpp"
#include "audio-ring-buffer.hpp"
#include "wasapi-renderer.hpp"
#include "udp-fec-receiver.hpp"
#include "self-test.hpp"

using namespace screensh_direct;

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
