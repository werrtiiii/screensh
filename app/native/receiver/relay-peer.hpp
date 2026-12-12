#pragma once
// Relay downstream PeerConnection.
#include "prelude.hpp"
#include "relay-bridge.hpp"

namespace screensh_direct {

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

} // namespace screensh_direct
