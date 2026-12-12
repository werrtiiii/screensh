#pragma once
// WebRTC session-description observers.
#include "prelude.hpp"

namespace screensh_direct {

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

} // namespace screensh_direct
