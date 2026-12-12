#pragma once
// Audio jitter/playout ring buffer.
#include "prelude.hpp"

namespace screensh_direct {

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

} // namespace screensh_direct
