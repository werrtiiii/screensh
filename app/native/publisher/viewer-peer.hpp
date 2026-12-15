#pragma once
// Per-viewer WebRTC PeerConnection.
#include "prelude.hpp"
#include "api/stats/rtc_stats_collector_callback.h"
#include "api/stats/rtcstats_objects.h"
#include "peer-observers.hpp"
#include "control-channel.hpp"

namespace screensh_direct {

// Poll only during WHIP negotiation. Shared capture counters can advance
// before ICE connects, or for a different viewer.
class FirstFrameStats : public RTCStatsCollectorCallback {
public:
    FirstFrameStats(ControlOut& out, std::string id) : out_(out), id_(std::move(id)) {}
    void OnStatsDelivered(const scoped_refptr<const RTCStatsReport>& report) override {
        for (auto* stream : report->GetStatsOfType<RTCOutboundRtpStreamStats>()) {
            if (stream->frames_sent.value_or(0) > 0) {
                out_.send("{\"type\":\"firstFrame\",\"peerId\":\"" + jsonEscape(id_) + "\"}");
                break;
            }
        }
    }
private:
    ControlOut& out_;
    std::string id_;
};

class ViewerPeer : public PeerConnectionObserver {
public:
    ViewerPeer(std::string id, bool loopback, ControlOut& out, std::function<void(std::string, std::string)> onFail,
               uint32_t udpSessionId = 0, uint16_t udpPort = 0, bool isAv1 = false, bool hasAudio = false, bool isHevc = false,
               std::atomic<int>* activeWebrtcPeers = nullptr)
        : id_(std::move(id)), loopback_(loopback), out_(out), onFail_(std::move(onFail)),
          udpSessionId_(udpSessionId), udpPort_(udpPort), isAv1_(isAv1), isHevc_(isHevc), hasAudio_(hasAudio),
          activeWebrtcPeers_(activeWebrtcPeers) {}
    ~ViewerPeer() override { releaseWebrtcActive(); }

    void markWebrtcActive() {
        if (!webrtcCounted_ && activeWebrtcPeers_) {
            webrtcCounted_ = true;
            activeWebrtcPeers_->fetch_add(1, std::memory_order_relaxed);
        }
    }
    void releaseWebrtcActive() {
        if (webrtcCounted_ && activeWebrtcPeers_) {
            webrtcCounted_ = false;
            activeWebrtcPeers_->fetch_sub(1, std::memory_order_relaxed);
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
    bool webrtcCounted_ = false;
    bool usingUdpFec_ = false;
    bool sentOffer_ = false;
    bool closed_ = false;
};

} // namespace screensh_direct
