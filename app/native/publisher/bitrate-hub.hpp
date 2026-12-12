#pragma once
// Keyframe request throttle and bitrate coordination.
#include "prelude.hpp"

namespace screensh_direct {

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

} // namespace screensh_direct
