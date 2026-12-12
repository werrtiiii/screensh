#pragma once
// Upstream receiver PeerConnection and SDP observers.
#include "prelude.hpp"
#include "output-pipe.hpp"
#include "relay-bridge.hpp"
#include "native-decoder.hpp"
#include "relay-peer.hpp"

namespace screensh_direct {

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

} // namespace screensh_direct
