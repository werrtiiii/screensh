#pragma once

#include <winsock2.h>
#include <ws2tcpip.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#if defined(__SSSE3__) || defined(_M_X64) || defined(_M_AMD64)
#include <tmmintrin.h>
#endif

namespace screensh_udpfec {

constexpr uint32_t kMagic = 0x53485546u; // "SHUF"
constexpr size_t kMaxShardPayload = 1200;
constexpr size_t kMaxDataShards = 200;
constexpr size_t kMaxParityShards = 160;
constexpr size_t kMaxTotalShards = kMaxDataShards + kMaxParityShards;
constexpr size_t kMaxMultiBlockDataShards = 800; // Up to 4 aligned RS blocks (~960 KB)
constexpr size_t kMaxNoFecDataShards = 4096;     // Fallback without FEC up to ~4.9 MB
constexpr uint32_t kDefaultFecPercent = 20;
constexpr uint16_t kMinParityShards = 2;

enum PacketType : uint8_t {
    kPktVideoShard = 1,
    kPktAudioData = 2,
    kPktAudioFec = 3,
    kPktPing = 4,
    kPktPong = 5,
    kPktIdrReq = 6,
    kPktHello = 7,
    kPktFeedback = 8,
    kPktRefInvalidate = 9,
    kPktBandwidthProbe = 10,
    kPktBandwidthProbeAck = 11,
};

constexpr uint16_t kBandwidthProbePackets = 5;
constexpr size_t kBandwidthProbePacketBytes = 1100;
constexpr size_t kIpUdpHeaderBytes = 28;

enum VideoFlags : uint8_t {
    kFlagKeyFrame = 1 << 0,
    kFlagAv1 = 1 << 1,
    kFlagParity = 1 << 2,
    kFlagHevc = 1 << 3,
    kFlagPaced = 1 << 4,
};

#pragma pack(push, 1)
struct PacketHeader {
    uint32_t magic;
    uint32_t sessionId;
    uint8_t type;
    uint8_t flags;
    uint16_t shardIdx;
    uint16_t dataShards;
    uint16_t parityShards;
    uint32_t frameId;
    uint32_t frameSize;
    uint64_t timestampUs;
};

// One 500 ms window. RTT 0xffff means no sample yet.
struct VideoFeedback {
    uint16_t lossPermille = 0;
    uint16_t framesDropped = 0;
    uint16_t framesRecovered = 0;
    uint16_t jitterMs = 0;
    uint16_t rttMs = 0xffff;
    uint8_t congested = 0;
    uint8_t hasSamples = 0;
};

struct RefInvalidatePacket {
    uint32_t firstLostFrameId = 0;
    uint32_t lastLostFrameId = 0;
};
#pragma pack(pop)
static_assert(sizeof(PacketHeader) == 32, "PacketHeader must be 32 bytes");

static_assert(sizeof(VideoFeedback) == 12);
static_assert(sizeof(RefInvalidatePacket) == 8, "RefInvalidatePacket must be 8 bytes");

inline std::array<uint8_t, sizeof(PacketHeader) + sizeof(RefInvalidatePacket)>
serializeRefInvalidate(uint32_t sessionId,
                       uint32_t firstLostFrameId,
                       uint32_t lastLostFrameId,
                       uint64_t timestampUs = 0) {
    std::array<uint8_t, sizeof(PacketHeader) + sizeof(RefInvalidatePacket)> buf{};
    PacketHeader hdr{};
    hdr.magic = kMagic;
    hdr.sessionId = sessionId;
    hdr.type = kPktRefInvalidate;
    hdr.frameId = firstLostFrameId;
    hdr.frameSize = sizeof(RefInvalidatePacket);
    hdr.timestampUs = timestampUs;
    RefInvalidatePacket pkt{firstLostFrameId, lastLostFrameId};
    std::memcpy(buf.data(), &hdr, sizeof(hdr));
    std::memcpy(buf.data() + sizeof(hdr), &pkt, sizeof(pkt));
    return buf;
}

inline bool parseRefInvalidatePayload(const uint8_t* payload, size_t len, RefInvalidatePacket& outPkt) {
    if (!payload || len < sizeof(RefInvalidatePacket)) return false;
    std::memcpy(&outPkt, payload, sizeof(outPkt));
    return true;
}

inline bool parseRefInvalidate(const uint8_t* data,
                               size_t len,
                               PacketHeader& outHdr,
                               RefInvalidatePacket& outPkt) {
    if (!data || len < sizeof(PacketHeader) + sizeof(RefInvalidatePacket)) return false;
    std::memcpy(&outHdr, data, sizeof(outHdr));
    if (outHdr.magic != kMagic || outHdr.type != kPktRefInvalidate) return false;
    return parseRefInvalidatePayload(data + sizeof(PacketHeader), len - sizeof(PacketHeader), outPkt);
}

inline int udpFecPercent(int current, uint16_t worstLoss, int& lowerWindows) {
    const int target = worstLoss >= 60 ? 40 : worstLoss >= 20 ? 30 : worstLoss > 0 ? 15 : 5;
    if (target >= current) {
        lowerWindows = 0;
        return std::min(current + 5, target);
    }
    if (++lowerWindows < 4) return current;
    lowerWindows = 0;
    return std::max(current - 5, target);
}

// Sensitive weak-network FEC allocation: step up immediately on loss or dropped frames,
// step down slowly (15 x 200ms = 3s clean) to stabilize frame rate.
inline int udpConstantBudgetFecPercent(int currentFec,
                                       uint16_t worstLossPermille,
                                       uint16_t worstDroppedFrames,
                                       int& cleanWindows) {
    static constexpr int kLevels[] = {20, 25, 35, 45, 60, 80};
    const int target = (worstLossPermille >= 150 || worstDroppedFrames >= 2) ? 80
        : (worstLossPermille >= 80 || worstDroppedFrames >= 1) ? 60
        : worstLossPermille >= 30 ? 45
        : worstLossPermille >= 10 ? 35
        : worstLossPermille >= 3 ? 25
        : 20;
    if (target > currentFec) {
        cleanWindows = 0;
        return target;
    }
    if (target == currentFec) {
        cleanWindows = 0;
        return currentFec;
    }
    if (++cleanWindows < 15) return currentFec;
    cleanWindows = 0;
    int next = kLevels[0];
    for (int level : kLevels) {
        if (level < currentFec) next = level;
    }
    return std::max(next, target);
}

// Trade video clarity for smooth frame rate under packet loss (down to 40% at 80% FEC).
inline int udpConstantBudgetVideoKbps(int userTargetKbps, int fecPercent) {
    const int clampedFec = std::clamp(fecPercent, 20, 80);
    const int pct = clampedFec <= 20 ? 100
        : clampedFec <= 25 ? 92
        : clampedFec <= 35 ? 78
        : clampedFec <= 45 ? 65
        : clampedFec <= 60 ? 50
        : 40;
    const int scaled = static_cast<int>((static_cast<int64_t>(userTargetKbps) * pct + 50) / 100);
    const int minKbps = std::min(userTargetKbps, 300);
    return std::clamp(scaled, minKbps, userTargetKbps);
}

// Per-viewer congestion control. Limits everything sent to one viewer (video, parity and headers) to what
// its link delivers. A full queue raises the RTT and then drops packets. Random loss leaves the RTT alone
// and is FEC's job; plain jitter raises the RTT without loss.
class UdpCongestionControl {
public:
    static constexpr int kMinCapKbps = 450;
    // Total wire budget in kbps, 0 while the link shows no limit.
    int capKbps() const { return capKbps_; }
    bool congestedSince(int64_t nowMs, int64_t windowMs) const {
        return lastCongestedMs_ && nowMs - lastCongestedMs_ <= windowMs;
    }

    bool canProbe(int64_t nowMs) const {
        return capKbps_ && !congestedSince(nowMs, 400) && probeReady_;
    }

    void reportProbe(int64_t nowMs, int measuredKbps, int userTargetKbps) {
        if (!canProbe(nowMs) || measuredKbps < userTargetKbps * 15 / 10) {
            lastGoodProbeMs_ = 0;
            return;
        }
        // Two trains that clear the full wire rate guard against an isolated burst
        // of compressed arrivals. Apply the final encoder increase in one step.
        if (lastGoodProbeMs_ && nowMs - lastGoodProbeMs_ <= 1200) {
            capKbps_ = ceilingKbps_ = 0;
            lastGoodProbeMs_ = 0;
        } else {
            lastGoodProbeMs_ = nowMs;
        }
    }

    // Call once per feedback packet with the wire rate sent to this viewer since the previous one.
    void update(int64_t nowMs, const VideoFeedback& feedback, int sentKbps, int userTargetKbps, bool paced = false) {
        sentKbps_ = sentKbps_ ? (sentKbps_ + sentKbps) / 2 : sentKbps;
        const int loss = feedback.lossPermille;
        const double rise = updateRttRise(feedback.rttMs);
        probeReady_ = feedback.rttMs != 0xffff && rise < 35 && loss < 10 && !feedback.framesDropped;
        // A shallow queue overflows before the RTT moves: heavy loss that also kills frames.
        const bool overflow = feedback.framesDropped && loss >= 100;
        // Once limited, probing upwards is what fills the queue, so back off before it drops anything.
        const bool pressure = overflow || rise > 150 || (rise > 40 && loss >= 20) || (capKbps_ && rise > 45);
        pressureWindows_ = pressure ? pressureWindows_ + 1 : 0;
        if (pressure && (pressureWindows_ >= 2 || (capKbps_ && !overflow))) {
            lastCongestedMs_ = nowMs;
            // The smoothed RTT lags, so give each cut time to drain the queue before judging it.
            if (lastCutMs_ && nowMs - lastCutMs_ < (loss >= 20 ? 500 : 1500)) return;
            // A paced viewer receives short runs of a GOP. Its idle periods are
            // deliberate, so its window-average send rate underestimates its limit.
            const int base = capKbps_ ? (paced ? capKbps_ : std::min(sentKbps_, capKbps_)) : sentKbps_;
            const int deliveredKbps = base * (1000 - std::min(loss, 500)) / 1000;
            // A repeated cut without loss only drains the same queue. It says nothing new about the link.
            if (loss || !lastCutMs_ || nowMs - lastCutMs_ > 3000) ceilingKbps_ = deliveredKbps;
            capKbps_ = std::max(kMinCapKbps, deliveredKbps * 85 / 100);
            lastCutMs_ = nowMs;
            lastGoodProbeMs_ = 0;
            return;
        }
        if (!capKbps_ || pressure || nowMs - lastCongestedMs_ < 400 || nowMs - lastGrowMs_ < 180) return;
        // Only a budget that is being used proves anything about the link. A queue that starts to build is the limit.
        if (capKbps_ > sentKbps_ * 12 / 10 || rise > 20) return;
        lastGrowMs_ = nowMs;
        // Feedback-only probing also works with viewers that do not reply to probe trains.
        const bool nearLimit = capKbps_ >= ceilingKbps_ * 95 / 100 && capKbps_ < ceilingKbps_ * 110 / 100;
        const int percent = nearLimit ? (nowMs - lastCutMs_ < 4000 ? 1 : 3) : capKbps_ < ceilingKbps_ ? 4 : 10;
        capKbps_ += std::max(10, capKbps_ * percent / 100);
        if (capKbps_ >= userTargetKbps * 16 / 10) capKbps_ = ceilingKbps_ = 0;
    }

private:
    // RTT above its usual level. The baseline follows the average, so steady jitter is not a rise.
    double updateRttRise(uint16_t rttMs) {
        if (rttMs == 0xffff) return 0;
        if (baseRttMs_ < 0) baseRttMs_ = rttMs;
        const double rise = rttMs - baseRttMs_;
        // While limited the RTT includes our own queue: only creep, in case the route really got longer.
        baseRttMs_ += rise < 0 ? rise / 4 : capKbps_ ? std::min(rise, 0.5) : rise / 20;
        return rise;
    }

    int capKbps_ = 0;
    int ceilingKbps_ = 0;
    int sentKbps_ = 0;
    double baseRttMs_ = -1;
    bool probeReady_ = false;
    int pressureWindows_ = 0;
    int64_t lastCongestedMs_ = 0;
    int64_t lastCutMs_ = 0;
    int64_t lastGrowMs_ = 0;
    int64_t lastGoodProbeMs_ = 0;
};

// --- GF(2^8) Arithmetic (primitive polynomial 0x11D) ---
struct Gf256 {
    uint8_t exp[512]{};
    uint8_t log[256]{};
    uint8_t mulTable[256][256]{};
    alignas(16) uint8_t mulLow[256][16]{};
    alignas(16) uint8_t mulHigh[256][16]{};

    Gf256() {
        int x = 1;
        for (int i = 0; i < 255; ++i) {
            exp[i] = static_cast<uint8_t>(x);
            exp[i + 255] = static_cast<uint8_t>(x);
            log[x] = static_cast<uint8_t>(i);
            x <<= 1;
            if (x & 0x100) x ^= 0x11D;
        }
        exp[510] = exp[0];
        exp[511] = exp[1];
        log[0] = 0;
        for (int a = 1; a < 256; ++a) {
            for (int b = 1; b < 256; ++b) {
                mulTable[a][b] = exp[log[a] + log[b]];
            }
            for (int n = 0; n < 16; ++n) {
                mulLow[a][n] = mulTable[a][n];
                mulHigh[a][n] = mulTable[a][n << 4];
            }
        }
    }

    inline uint8_t mul(uint8_t a, uint8_t b) const { return mulTable[a][b]; }
    inline uint8_t inv(uint8_t a) const { return a ? exp[255 - log[a]] : 0; }
};

inline const Gf256& gf() {
    static const Gf256 instance;
    return instance;
}

inline void gfMulAdd(uint8_t* dst, const uint8_t* src, size_t len, uint8_t coeff) {
    if (coeff == 0) return;
    size_t i = 0;
    if (coeff == 1) {
#if defined(__SSSE3__) || (defined(_MSC_VER) && defined(_M_X64))
        for (; i + 16 <= len; i += 16) {
            const __m128i s = _mm_loadu_si128(reinterpret_cast<const __m128i*>(src + i));
            const __m128i d = _mm_loadu_si128(reinterpret_cast<const __m128i*>(dst + i));
            _mm_storeu_si128(reinterpret_cast<__m128i*>(dst + i), _mm_xor_si128(d, s));
        }
#endif
        for (; i < len; ++i) dst[i] ^= src[i];
        return;
    }
#if defined(__SSSE3__) || (defined(_MSC_VER) && defined(_M_X64))
    const auto& table = gf();
    const __m128i lowTbl = _mm_load_si128(reinterpret_cast<const __m128i*>(table.mulLow[coeff]));
    const __m128i highTbl = _mm_load_si128(reinterpret_cast<const __m128i*>(table.mulHigh[coeff]));
    const __m128i mask0f = _mm_set1_epi8(0x0F);
    for (; i + 16 <= len; i += 16) {
        const __m128i s = _mm_loadu_si128(reinterpret_cast<const __m128i*>(src + i));
        const __m128i d = _mm_loadu_si128(reinterpret_cast<const __m128i*>(dst + i));
        const __m128i lo = _mm_and_si128(s, mask0f);
        const __m128i hi = _mm_and_si128(_mm_srli_epi16(s, 4), mask0f);
        const __m128i prod = _mm_xor_si128(_mm_shuffle_epi8(lowTbl, lo), _mm_shuffle_epi8(highTbl, hi));
        _mm_storeu_si128(reinterpret_cast<__m128i*>(dst + i), _mm_xor_si128(d, prod));
    }
#endif
    const uint8_t* row = gf().mulTable[coeff];
    for (; i < len; ++i) dst[i] ^= row[src[i]];
}

// Cauchy coefficient for parity row r in [0, m) and data col c in [0, k).
// Uses x_r = r, y_c = m + c so x_r != y_c and every k x k submatrix is invertible.
inline uint8_t cauchyCoeff(int r, int c, int m) {
    return gf().inv(static_cast<uint8_t>(r ^ (m + c)));
}

// Generate m parity shards from k equal-sized data shards.
inline bool rsEncode(const std::vector<const uint8_t*>& dataPtrs,
                     std::vector<std::vector<uint8_t>>& parityOut,
                     size_t shardSize,
                     int m) {
    const int k = static_cast<int>(dataPtrs.size());
    if (k <= 0 || m <= 0 || k + m > 255 || shardSize == 0) return false;
    parityOut.resize(m);
    for (int r = 0; r < m; ++r) {
        parityOut[r].assign(shardSize, 0);
        for (int c = 0; c < k; ++c) {
            gfMulAdd(parityOut[r].data(), dataPtrs[c], shardSize, cauchyCoeff(r, c, m));
        }
    }
    return true;
}

// Reconstruct missing data shards in-place given total k data + m parity slots.
// shards[0..k+m-1], present[0..k+m-1]. Requires at least k present shards.
inline bool rsDecode(std::vector<std::vector<uint8_t>>& shards,
                     std::vector<bool>& present,
                     int k,
                     int m,
                     size_t shardSize) {
    if (k <= 0 || m < 0 || k + m > 255 || static_cast<int>(shards.size()) < k + m) return false;
    bool allDataPresent = true;
    for (int i = 0; i < k; ++i) {
        if (!present[i]) { allDataPresent = false; break; }
    }
    if (allDataPresent) return true;

    std::vector<int> chosen;
    chosen.reserve(k);
    for (int i = 0; i < k + m && static_cast<int>(chosen.size()) < k; ++i) {
        if (present[i]) chosen.push_back(i);
    }
    if (static_cast<int>(chosen.size()) < k) return false;

    // Build augmented [A | I] of size k x (2k) over GF(2^8) and invert A.
    const auto& G = gf();
    std::vector<uint8_t> aug(static_cast<size_t>(k) * (2 * k), 0);
    for (int row = 0; row < k; ++row) {
        const int idx = chosen[row];
        uint8_t* rptr = aug.data() + static_cast<size_t>(row) * (2 * k);
        if (idx < k) {
            rptr[idx] = 1;
        } else {
            const int pr = idx - k;
            for (int col = 0; col < k; ++col) {
                rptr[col] = cauchyCoeff(pr, col, m);
            }
        }
        rptr[k + row] = 1;
    }

    for (int col = 0; col < k; ++col) {
        int pivot = -1;
        for (int row = col; row < k; ++row) {
            if (aug[static_cast<size_t>(row) * (2 * k) + col] != 0) { pivot = row; break; }
        }
        if (pivot < 0) return false;
        if (pivot != col) {
            for (int j = 0; j < 2 * k; ++j) {
                std::swap(aug[static_cast<size_t>(col) * (2 * k) + j],
                          aug[static_cast<size_t>(pivot) * (2 * k) + j]);
            }
        }
        uint8_t* prow = aug.data() + static_cast<size_t>(col) * (2 * k);
        const uint8_t invP = G.inv(prow[col]);
        if (invP != 1) {
            for (int j = 0; j < 2 * k; ++j) prow[j] = G.mul(prow[j], invP);
        }
        for (int row = 0; row < k; ++row) {
            if (row == col) continue;
            uint8_t* rptr = aug.data() + static_cast<size_t>(row) * (2 * k);
            const uint8_t factor = rptr[col];
            if (factor == 0) continue;
            for (int j = 0; j < 2 * k; ++j) {
                rptr[j] ^= G.mul(prow[j], factor);
            }
        }
    }

    for (int missing = 0; missing < k; ++missing) {
        if (present[missing]) continue;
        shards[missing].assign(shardSize, 0);
        const uint8_t* invRow = aug.data() + static_cast<size_t>(missing) * (2 * k) + k;
        for (int j = 0; j < k; ++j) {
            gfMulAdd(shards[missing].data(), shards[chosen[j]].data(), shardSize, invRow[j]);
        }
        present[missing] = true;
    }
    return true;
}

struct FecBlockRange {
    uint16_t dataStart = 0;
    uint16_t dataCount = 0;
    uint16_t parityStart = 0;
    uint16_t parityCount = 0;
};

// Deterministic partition of [0, totalK) data and [totalK, totalK + totalM) parity into <= 4 RS blocks.
inline std::vector<FecBlockRange> computeFecBlocks(uint16_t totalK, uint16_t totalM) {
    std::vector<FecBlockRange> blocks;
    if (totalK == 0) return blocks;
    if (totalM == 0 || totalK <= kMaxDataShards) {
        blocks.push_back({0, totalK, totalK, totalM});
        return blocks;
    }
    const size_t nBlocks = (totalK + kMaxDataShards - 1) / kMaxDataShards;
    blocks.reserve(nBlocks);
    for (size_t b = 0; b < nBlocks; ++b) {
        const uint16_t dStart = static_cast<uint16_t>((b * totalK) / nBlocks);
        const uint16_t dEnd = static_cast<uint16_t>(((b + 1) * totalK) / nBlocks);
        const uint16_t pStart = static_cast<uint16_t>(totalK + (b * totalM) / nBlocks);
        const uint16_t pEnd = static_cast<uint16_t>(totalK + ((b + 1) * totalM) / nBlocks);
        blocks.push_back({dStart, static_cast<uint16_t>(dEnd - dStart),
                          pStart, static_cast<uint16_t>(pEnd - pStart)});
    }
    return blocks;
}

// Compute (dataShards, parityShards, shardSize) for a frame of size frameSize.
inline bool computeVideoFecLayout(size_t frameSize,
                                  uint32_t fecPercent,
                                  uint16_t& outDataShards,
                                  uint16_t& outParityShards,
                                  size_t& outShardSize,
                                  uint16_t minParity = kMinParityShards) {
    if (frameSize == 0) return false;
    size_t shardSize = kMaxShardPayload;
    size_t k = (frameSize + shardSize - 1) / shardSize;
    if (k <= kMaxDataShards) {
        size_t m = fecPercent > 0 ? std::max<size_t>(fecPercent <= 10 ? 1 : minParity, (k * fecPercent + 99) / 100) : 0;
        if (m > kMaxParityShards) m = kMaxParityShards;
        if (k + m > 255) m = 255 - k;
        outDataShards = static_cast<uint16_t>(k);
        outParityShards = static_cast<uint16_t>(m);
        outShardSize = (frameSize + k - 1) / k;
        return true;
    }
    // Check if it fits in 200 shards up to 1400B/shard (280KB single-block fast path).
    const size_t stretchedShard = (frameSize + kMaxDataShards - 1) / kMaxDataShards;
    if (stretchedShard <= 1400) {
        k = kMaxDataShards;
        size_t m = fecPercent > 0 ? std::max<size_t>(fecPercent <= 10 ? 1 : minParity, (k * fecPercent + 99) / 100) : 0;
        if (m > kMaxParityShards) m = kMaxParityShards;
        if (k + m > 255) m = 255 - k;
        outDataShards = static_cast<uint16_t>(k);
        outParityShards = static_cast<uint16_t>(m);
        outShardSize = stretchedShard;
        return true;
    }
    // Multi-block FEC up to kMaxMultiBlockDataShards (~960KB), then un-FEC'd up to kMaxNoFecDataShards (~4.9MB).
    if (k <= kMaxMultiBlockDataShards) {
        const size_t nBlocks = (k + kMaxDataShards - 1) / kMaxDataShards;
        const size_t maxBk = (k + nBlocks - 1) / nBlocks;
        size_t bm = fecPercent > 0 ? std::max<size_t>(minParity, (maxBk * fecPercent + 99) / 100) : 0;
        if (bm > kMaxParityShards) bm = kMaxParityShards;
        if (maxBk + bm > 255) bm = 255 - maxBk;
        outDataShards = static_cast<uint16_t>(k);
        outParityShards = static_cast<uint16_t>(nBlocks * bm);
        outShardSize = (frameSize + k - 1) / k;
        return true;
    }
    if (k <= kMaxNoFecDataShards) {
        outDataShards = static_cast<uint16_t>(k);
        outParityShards = 0;
        outShardSize = (frameSize + k - 1) / k;
        return true;
    }
    return false;
}

// Receiver-side frame reassembler with Reed-Solomon FEC recovery.
class VideoFrameReassembler {
public:
    struct CompletedFrame {
        uint32_t frameId = 0;
        uint64_t timestampUs = 0;
        bool isKey = false;
        bool isAv1 = false;
        bool isHevc = false;
        bool recoveredByFec = false;
        std::vector<uint8_t> data;
    };

    struct Stats {
        uint64_t packetsReceived = 0;
        uint64_t packetsLost = 0;
        uint64_t rawPacketsLost = 0;
        uint64_t rawPacketsExpected = 0;
        double jitterMs = 0;
        uint64_t framesCompleted = 0;
        uint64_t framesRecoveredByFec = 0;
        uint64_t framesDropped = 0;

        VideoFeedback feedbackSince(const Stats& previous, int64_t rttUs) const {
            const uint64_t expected = rawPacketsExpected - previous.rawPacketsExpected;
            const uint64_t lost = rawPacketsLost - previous.rawPacketsLost;
            VideoFeedback feedback{};
            feedback.hasSamples = expected > 0;
            if (expected) feedback.lossPermille = static_cast<uint16_t>(lost * 1000 / expected);
            feedback.framesDropped = static_cast<uint16_t>(std::min<uint64_t>(65535, framesDropped - previous.framesDropped));
            feedback.framesRecovered = static_cast<uint16_t>(std::min<uint64_t>(65535, framesRecoveredByFec - previous.framesRecoveredByFec));
            feedback.jitterMs = static_cast<uint16_t>(std::min(65535.0, jitterMs + 0.5));
            if (rttUs >= 0) feedback.rttMs = static_cast<uint16_t>(std::min<int64_t>(65534, (rttUs + 500) / 1000));
            feedback.congested = feedback.framesDropped > 0 || feedback.jitterMs >= 25;
            return feedback;
        }
    };

    // Feed one incoming video shard. Returns true if a frame is completed (in outFrame).
    // Sets outNeedIdr = true if an unrecoverable gap occurred.
    bool pushShard(const PacketHeader& hdr,
                   const uint8_t* payload,
                   size_t payloadLen,
                   int64_t nowMs,
                   CompletedFrame& outFrame,
                   bool& outNeedIdr, int64_t nowUs = 0) {
        outNeedIdr = false;
        stats_.packetsReceived++;
        if (hdr.dataShards == 0 || hdr.dataShards > kMaxNoFecDataShards ||
            (hdr.parityShards > 0 && (hdr.dataShards > kMaxMultiBlockDataShards ||
                hdr.parityShards > kMaxParityShards * 4)) ||
            hdr.shardIdx >= hdr.dataShards + hdr.parityShards ||
            hdr.frameSize == 0 || hdr.frameSize > static_cast<uint32_t>(hdr.dataShards) * 1400 || !payload) {
            return false;
        }
        const size_t shardSize = (hdr.frameSize + hdr.dataShards - 1) / hdr.dataShards;
        const size_t shardOffset = std::min<size_t>(hdr.frameSize, hdr.shardIdx * shardSize);
        if (payloadLen < (hdr.shardIdx < hdr.dataShards ? std::min(shardSize, hdr.frameSize - shardOffset) : shardSize)) {
            return false;
        }
        if (hasFinalized_ && static_cast<int32_t>(hdr.frameId - lastFinalizedId_) <= 0) {
            noteLateShard(hdr);
            return false; // Late shard for already completed/skipped frame
        }

        auto it = frames_.find(hdr.frameId);
        if (it == frames_.end()) {
            FrameSlot fresh;
            if (!freeSlots_.empty()) {
                fresh = std::move(freeSlots_.back());
                freeSlots_.pop_back();
            }
            it = frames_.emplace(hdr.frameId, std::move(fresh)).first;
        }
        auto& slot = it->second;
        if (slot.dataShards == 0) {
            slot.frameId = hdr.frameId;
            slot.frameSize = hdr.frameSize;
            slot.timestampUs = hdr.timestampUs;
            slot.isKey = (hdr.flags & kFlagKeyFrame) != 0;
            slot.isAv1 = (hdr.flags & kFlagAv1) != 0;
            slot.isHevc = (hdr.flags & kFlagHevc) != 0;
            slot.paced = (hdr.flags & kFlagPaced) != 0;
            slot.dataShards = hdr.dataShards;
            slot.parityShards = hdr.parityShards;
            slot.shardSize = shardSize;
            slot.firstSeenMs = nowMs;
            slot.receivedCount = 0;
            slot.dataReceivedCount = 0;
            const size_t total = static_cast<size_t>(hdr.dataShards) + hdr.parityShards;
            if (slot.shards.size() < total) slot.shards.resize(total);
            slot.present.assign(total, false);
        }
        if (hdr.dataShards != slot.dataShards || hdr.parityShards != slot.parityShards ||
            hdr.frameSize != slot.frameSize) return false;
        if (!slot.present[hdr.shardIdx]) {
            slot.lastShardMs = nowMs;
            if (nowUs && hdr.timestampUs && hdr.shardIdx < slot.dataShards) {
                if (lastArrivalUs_ && hdr.timestampUs >= lastTimestampUs_ &&
                    hdr.timestampUs - lastTimestampUs_ <= 1000000) {
                    const auto delta = static_cast<double>(nowUs - lastArrivalUs_) -
                        static_cast<double>(hdr.timestampUs - lastTimestampUs_);
                    stats_.jitterMs += (std::abs(delta) / 1000.0 - stats_.jitterMs) / 16.0;
                }
                lastArrivalUs_ = nowUs;
                lastTimestampUs_ = hdr.timestampUs;
            }
            auto& buf = slot.shards[hdr.shardIdx];
            buf.resize(slot.shardSize);
            const size_t copyLen = std::min(payloadLen, slot.shardSize);
            std::memcpy(buf.data(), payload, copyLen);
            if (copyLen < slot.shardSize) {
                std::memset(buf.data() + copyLen, 0, slot.shardSize - copyLen);
            }
            slot.present[hdr.shardIdx] = true;
            slot.receivedCount++;
            if (hdr.shardIdx < slot.dataShards) {
                slot.dataReceivedCount++;
            }
        }

        bool completed = false;
        if (slot.dataReceivedCount == slot.dataShards ||
            (slot.parityShards > 0 && slot.receivedCount >= slot.dataShards)) {
            const bool usedFec = (slot.dataReceivedCount < slot.dataShards);
            bool allReady = !usedFec;
            if (usedFec) {
                const auto blocks = computeFecBlocks(slot.dataShards, slot.parityShards);
                allReady = true;
                std::vector<std::pair<uint16_t, std::vector<uint8_t>>> repaired;
                for (const auto& blk : blocks) {
                    uint16_t blockAvail = 0;
                    uint16_t blockDataAvail = 0;
                    for (uint16_t i = 0; i < blk.dataCount; ++i) {
                        if (slot.present[blk.dataStart + i]) {
                            ++blockAvail;
                            ++blockDataAvail;
                        }
                    }
                    if (blockDataAvail == blk.dataCount) continue;
                    for (uint16_t i = 0; i < blk.parityCount; ++i) {
                        if (slot.present[blk.parityStart + i]) ++blockAvail;
                    }
                    if (blockAvail < blk.dataCount) {
                        allReady = false;
                        break;
                    }
                    std::vector<std::vector<uint8_t>> bShards(blk.dataCount + blk.parityCount);
                    std::vector<bool> bPresent(blk.dataCount + blk.parityCount, false);
                    for (uint16_t i = 0; i < blk.dataCount; ++i) {
                        bPresent[i] = slot.present[blk.dataStart + i];
                        if (bPresent[i]) bShards[i] = slot.shards[blk.dataStart + i];
                    }
                    for (uint16_t i = 0; i < blk.parityCount; ++i) {
                        bPresent[blk.dataCount + i] = slot.present[blk.parityStart + i];
                        if (bPresent[blk.dataCount + i]) bShards[blk.dataCount + i] = slot.shards[blk.parityStart + i];
                    }
                    if (!rsDecode(bShards, bPresent, blk.dataCount, blk.parityCount, slot.shardSize)) {
                        allReady = false;
                        break;
                    }
                    for (uint16_t i = 0; i < blk.dataCount; ++i) {
                        if (!slot.present[blk.dataStart + i]) {
                            repaired.emplace_back(blk.dataStart + i, std::move(bShards[i]));
                        }
                    }
                }
                if (allReady) {
                    for (auto& [index, shard] : repaired) slot.shards[index] = std::move(shard);
                }
            }
            if (allReady) {
                outFrame.frameId = slot.frameId;
                outFrame.timestampUs = slot.timestampUs;
                outFrame.isKey = slot.isKey;
                outFrame.isAv1 = slot.isAv1;
                outFrame.isHevc = slot.isHevc;
                outFrame.recoveredByFec = usedFec;
                outFrame.data.resize(slot.frameSize);
                size_t offset = 0;
                for (uint16_t i = 0; i < slot.dataShards && offset < slot.frameSize; ++i) {
                    const size_t n = std::min(slot.shardSize, slot.frameSize - offset);
                    std::memcpy(outFrame.data.data() + offset, slot.shards[i].data(), n);
                    offset += n;
                }
                if (usedFec) stats_.framesRecoveredByFec++;
                stats_.framesCompleted++;
                outNeedIdr = finalizeThrough(hdr.frameId, true, nowMs);
                completed = true;
            }
        }

        outNeedIdr = expire(nowMs) || outNeedIdr;
        return completed;
    }

    bool expire(int64_t nowMs) {
        bool dropped = false;
        while (!frames_.empty()) {
            const auto oldest = std::min_element(frames_.begin(), frames_.end(), [](const auto& a, const auto& b) {
                return static_cast<int32_t>(a.first - b.first) < 0;
            });
            const auto& frame = oldest->second;
            if (frames_.size() <= 8 && nowMs <= frame.assemblyDeadlineMs()) break;
            dropped = finalizeThrough(oldest->first, false, nowMs) || dropped;
        }
        std::erase_if(pendingLoss_, [&](const PendingLoss& pending) {
            if (nowMs < pending.settleAtMs) return false;
            accountPackets(pending.dataShards, pending.missing);
            return true;
        });
        return dropped;
    }

    const Stats& stats() const { return stats_; }

private:
    struct FrameSlot {
        uint32_t frameId = 0;
        uint32_t frameSize = 0;
        uint64_t timestampUs = 0;
        int64_t firstSeenMs = 0;
        int64_t lastShardMs = 0;
        uint16_t dataShards = 0;
        uint16_t parityShards = 0;
        size_t shardSize = 0;
        uint16_t receivedCount = 0;
        uint16_t dataReceivedCount = 0;
        bool isKey = false;
        bool isAv1 = false;
        bool isHevc = false;
        bool paced = false;
        std::vector<std::vector<uint8_t>> shards;
        std::vector<bool> present;

        // Large keyframes at the pace floor can take longer than the normal assembly window.
        int64_t assemblyDeadlineMs() const {
            const int64_t wireBytes = (shardSize + sizeof(PacketHeader)) * (dataShards + parityShards);
            if (paced) {
                const int64_t pacedBytes = wireBytes + kIpUdpHeaderBytes * (dataShards + parityShards);
                return std::min(lastShardMs + 120,
                                firstSeenMs + 120 + pacedBytes * 8 / UdpCongestionControl::kMinCapKbps);
            }
            return firstSeenMs + 120 + wireBytes / 300;
        }

        void resetForReuse() {
            frameId = 0;
            frameSize = 0;
            timestampUs = 0;
            firstSeenMs = 0;
            lastShardMs = 0;
            dataShards = 0;
            parityShards = 0;
            shardSize = 0;
            receivedCount = 0;
            dataReceivedCount = 0;
            isKey = false;
            isAv1 = false;
            isHevc = false;
            paced = false;
            present.clear();
        }
    };
    static constexpr size_t kMaxFreeFrameSlots = 16;

    // Data shards of a finished frame that had not arrived yet: lost, or still in flight.
    struct PendingLoss {
        uint32_t frameId = 0;
        uint32_t frameSize = 0;
        uint16_t dataShards = 0;
        uint16_t missing = 0;
        int64_t settleAtMs = 0;
        std::vector<bool> present;
    };
    static constexpr int64_t kReorderGraceMs = 60;

    void accountPackets(uint16_t expected, uint16_t lost) {
        stats_.rawPacketsExpected += expected;
        stats_.rawPacketsLost += lost;
    }

    void noteLateShard(const PacketHeader& hdr) {
        if (hdr.shardIdx >= hdr.dataShards) return;
        const auto it = std::find_if(pendingLoss_.begin(), pendingLoss_.end(),
            [&](const PendingLoss& pending) { return pending.frameId == hdr.frameId; });
        if (it == pendingLoss_.end() || it->dataShards != hdr.dataShards ||
            it->frameSize != hdr.frameSize || it->present[hdr.shardIdx]) return;
        it->present[hdr.shardIdx] = true;
        if (--it->missing) return;
        accountPackets(it->dataShards, 0);
        pendingLoss_.erase(it);
    }

    void accountFrame(FrameSlot& frame, bool dropped, int64_t nowMs) {
        const uint16_t missing = frame.dataShards - frame.dataReceivedCount;
        if (dropped) {
            stats_.packetsLost += missing;
            ++stats_.framesDropped;
        }
        // The sender interleaves parity, so a frame can finish with data shards still on the wire.
        // The rest is at most as long as what already arrived; allow that plus reordering.
        const int64_t settleAtMs = std::min(frame.assemblyDeadlineMs(),
            nowMs + (nowMs - frame.firstSeenMs) + kReorderGraceMs);
        if (!missing || nowMs >= settleAtMs) {
            accountPackets(frame.dataShards, missing);
            return;
        }
        pendingLoss_.push_back({frame.frameId, frame.frameSize, frame.dataShards, missing,
                                settleAtMs, std::move(frame.present)});
    }

    bool finalizeThrough(uint32_t id, bool completed, int64_t nowMs) {
        uint32_t finalized = 0;
        bool dropped = !completed;
        for (auto it = frames_.begin(); it != frames_.end();) {
            if (static_cast<int32_t>(it->first - id) > 0) {
                ++it;
                continue;
            }
            const bool missing = it->first != id || !completed;
            accountFrame(it->second, missing, nowMs);
            dropped |= missing;
            ++finalized;
            if (freeSlots_.size() < kMaxFreeFrameSlots) {
                it->second.resetForReuse();
                freeSlots_.push_back(std::move(it->second));
            }
            it = frames_.erase(it);
        }
        const uint32_t distance = id - lastFinalizedId_;
        if (hasFinalized_ && distance > finalized) {
            // Entirely missing frames have no header from which to derive a shard count.
            stats_.framesDropped += distance - finalized;
            dropped = true;
        }
        lastFinalizedId_ = id;
        hasFinalized_ = true;
        return dropped;
    }

    int64_t lastArrivalUs_ = 0;
    uint64_t lastTimestampUs_ = 0;
    std::map<uint32_t, FrameSlot> frames_;
    std::vector<FrameSlot> freeSlots_;
    std::vector<PendingLoss> pendingLoss_;
    uint32_t lastFinalizedId_ = 0;
    bool hasFinalized_ = false;
    Stats stats_{};
};

// Audio FEC block: 4 Opus data packets + 2 RS parity packets (recovers up to 2 lost packets per 20ms at 5ms frames).
constexpr uint32_t kAudioFrameSamples = 240; // 5ms @ 48kHz (480-sample 10ms legacy packets remain supported)
constexpr uint16_t kAudioFecDataShards = 4;
constexpr uint16_t kAudioFecParityShards = 2;
constexpr int64_t kAudioFecWaitTimeoutMs = 30;
constexpr size_t kAudioMaxBlocks = 6;

// Ordered jitter + 4+2 RS-FEC queue for UDP audio packets (never emits out-of-order).
class AudioJitterFecQueue {
public:
    void pushData(uint32_t seq, const uint8_t* payload, size_t len, int64_t /*nowMs*/, uint64_t timestampUs = 0) {
        if (!payload || len == 0) return;
        initOrResetSeq(seq);
        if (seq < nextPlaySeq_) return;
        const uint32_t base = seq - (seq % kAudioFecDataShards);
        auto* block = ensureBlock(base);
        if (!block) return;
        auto& blk = *block;
        const uint32_t slot = seq % kAudioFecDataShards;
        if (!blk.ready[slot]) {
            blk.packets[slot].assign(payload, payload + len);
            blk.timestamps[slot] = timestampUs;
            blk.ready[slot] = true;
        } else if (timestampUs && !blk.timestamps[slot]) {
            blk.timestamps[slot] = timestampUs;
        }
        if (!blk.present[slot]) {
            blk.shards[slot].resize(2 + len);
            blk.shards[slot][0] = static_cast<uint8_t>(len & 0xFF);
            blk.shards[slot][1] = static_cast<uint8_t>((len >> 8) & 0xFF);
            std::memcpy(blk.shards[slot].data() + 2, payload, len);
            blk.present[slot] = true;
            blk.maxLen = std::max(blk.maxLen, blk.shards[slot].size());
        }
        if (seq > maxSeq_) maxSeq_ = seq;
        tryRecover(blk);
    }

    void pushFec(uint32_t baseSeq, uint16_t shardIdx, const uint8_t* payload, size_t len, int64_t /*nowMs*/) {
        if (!payload || len <= 2 || shardIdx < kAudioFecDataShards ||
            shardIdx >= kAudioFecDataShards + kAudioFecParityShards) return;
        if (hasSeq_ && baseSeq + kAudioFecDataShards <= nextPlaySeq_) return;
        if (!hasSeq_) {
            nextPlaySeq_ = baseSeq;
            maxSeq_ = baseSeq;
            hasSeq_ = true;
        }
        auto* block = ensureBlock(baseSeq);
        if (!block) return;
        auto& blk = *block;
        if (!blk.present[shardIdx]) {
            blk.shards[shardIdx].assign(payload, payload + len);
            blk.present[shardIdx] = true;
            blk.maxLen = std::max(blk.maxLen, len);
            tryRecover(blk);
        }
    }

    void drain(int64_t nowMs,
               const std::function<void(const uint8_t*, size_t)>& onPacket,
               const std::function<void()>& onPlc) {
        drainWithTimestamp(
            nowMs,
            [&](const uint8_t* p, size_t len, uint64_t) { if (onPacket) onPacket(p, len); },
            [&](uint64_t) { if (onPlc) onPlc(); });
    }

    void drainWithTimestamp(int64_t nowMs,
                            const std::function<void(const uint8_t*, size_t, uint64_t)>& onPacket,
                            const std::function<void(uint64_t)>& onPlc) {
        if (!hasSeq_) return;
        while (true) {
            const uint32_t base = nextPlaySeq_ - (nextPlaySeq_ % kAudioFecDataShards);
            const uint32_t slot = nextPlaySeq_ % kAudioFecDataShards;
            auto it = blocks_.find(base);
            if (it != blocks_.end() && it->second.ready[slot]) {
                const auto& pkt = it->second.packets[slot];
                const uint64_t ts = it->second.timestamps[slot];
                if (ts) lastEmittedTsUs_ = ts;
                if (!pkt.empty() && onPacket) onPacket(pkt.data(), pkt.size(), ts);
                ++nextPlaySeq_;
                gapSinceMs_ = 0;
                continue;
            }
            if (maxSeq_ <= nextPlaySeq_) break;
            if (gapSinceMs_ == 0) gapSinceMs_ = nowMs;
            if ((nowMs - gapSinceMs_ >= kAudioFecWaitTimeoutMs) || (maxSeq_ - nextPlaySeq_ >= 12)) {
                const uint64_t plcTs = lastEmittedTsUs_ ? lastEmittedTsUs_ + 5000 : 0;
                if (plcTs) lastEmittedTsUs_ = plcTs;
                if (onPlc) onPlc(plcTs);
                ++nextPlaySeq_;
                gapSinceMs_ = 0;
                continue;
            }
            break;
        }
        while (!blocks_.empty() && blocks_.begin()->first + kAudioFecDataShards <= nextPlaySeq_) {
            blocks_.erase(blocks_.begin());
        }
    }

private:
    struct Block {
        std::array<std::vector<uint8_t>, 6> shards;
        std::array<bool, 6> present{};
        std::array<std::vector<uint8_t>, 4> packets;
        std::array<uint64_t, 4> timestamps{};
        std::array<bool, 4> ready{};
        size_t maxLen = 0;
    };

    void initOrResetSeq(uint32_t seq) {
        if (!hasSeq_ || (seq > nextPlaySeq_ && seq - nextPlaySeq_ > 48) ||
            (nextPlaySeq_ > seq && nextPlaySeq_ - seq > 48)) {
            blocks_.clear();
            nextPlaySeq_ = seq;
            maxSeq_ = seq;
            gapSinceMs_ = 0;
            hasSeq_ = true;
        }
    }

    Block* ensureBlock(uint32_t baseSeq) {
        if (blocks_.size() >= kAudioMaxBlocks && baseSeq < blocks_.begin()->first) return nullptr;
        auto& blk = blocks_[baseSeq];
        while (blocks_.size() > kAudioMaxBlocks) {
            blocks_.erase(blocks_.begin());
        }
        return &blk;
    }

    void tryRecover(Block& blk) {
        if (blk.maxLen <= 2) return;
        int avail = 0;
        bool anyMissing = false;
        for (int i = 0; i < 4; ++i) {
            if (!blk.ready[i]) anyMissing = true;
        }
        if (!anyMissing) return;
        for (int i = 0; i < 6; ++i) {
            if (blk.present[i]) ++avail;
        }
        if (avail < 4) return;
        std::vector<std::vector<uint8_t>> shards(6);
        std::vector<bool> present(6, false);
        for (int i = 0; i < 6; ++i) {
            present[i] = blk.present[i];
            if (present[i]) {
                shards[i] = blk.shards[i];
                shards[i].resize(blk.maxLen, 0);
            }
        }
        if (!rsDecode(shards, present, 4, 2, blk.maxLen)) return;
        for (int i = 0; i < 4; ++i) {
            if (!blk.ready[i] && shards[i].size() >= 2) {
                const uint16_t origLen = static_cast<uint16_t>(shards[i][0]) |
                    (static_cast<uint16_t>(shards[i][1]) << 8);
                if (origLen > 0 && static_cast<size_t>(origLen) + 2 <= shards[i].size()) {
                    blk.packets[i].assign(shards[i].data() + 2, shards[i].data() + 2 + origLen);
                    if (!blk.timestamps[i]) {
                        int64_t stepUs = static_cast<int64_t>(kAudioFrameSamples) * 1000000LL / 48000LL;
                        int firstIdx = -1;
                        for (int j = 0; j < 4; ++j) {
                            if (blk.timestamps[j]) {
                                if (firstIdx < 0) {
                                    firstIdx = j;
                                } else {
                                    const int64_t diff = static_cast<int64_t>(blk.timestamps[j] - blk.timestamps[firstIdx]);
                                    if (diff > 0) stepUs = diff / (j - firstIdx);
                                    break;
                                }
                            }
                        }
                        for (int j = 0; j < 4; ++j) {
                            if (blk.timestamps[j]) {
                                const int64_t delta = static_cast<int64_t>(i - j) * stepUs;
                                const int64_t est = static_cast<int64_t>(blk.timestamps[j]) + delta;
                                if (est > 0) blk.timestamps[i] = static_cast<uint64_t>(est);
                                break;
                            }
                        }
                    }
                    blk.ready[i] = true;
                }
            }
        }
    }

    std::map<uint32_t, Block> blocks_;
    uint32_t nextPlaySeq_ = 0;
    uint32_t maxSeq_ = 0;
    int64_t gapSinceMs_ = 0;
    uint64_t lastEmittedTsUs_ = 0;
    bool hasSeq_ = false;
};

// --- UDP socket helpers ---
inline SOCKET openUdpSocket(uint16_t& outPort, bool loopbackOnly = false) {
    SOCKET sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (sock == INVALID_SOCKET) return INVALID_SOCKET;
    int bufSize = 4 * 1024 * 1024;
    setsockopt(sock, SOL_SOCKET, SO_SNDBUF, reinterpret_cast<const char*>(&bufSize), sizeof(bufSize));
    setsockopt(sock, SOL_SOCKET, SO_RCVBUF, reinterpret_cast<const char*>(&bufSize), sizeof(bufSize));
    u_long nb = 1;
    ioctlsocket(sock, FIONBIO, &nb);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = loopbackOnly ? htonl(INADDR_LOOPBACK) : htonl(INADDR_ANY);
    addr.sin_port = 0;
    if (bind(sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        closesocket(sock);
        return INVALID_SOCKET;
    }
    int len = sizeof(addr);
    if (getsockname(sock, reinterpret_cast<sockaddr*>(&addr), &len) != 0) {
        closesocket(sock);
        return INVALID_SOCKET;
    }
    outPort = ntohs(addr.sin_port);
    return sock;
}

inline bool makeSockAddr(const std::string& ip, uint16_t port, sockaddr_in& out) {
    std::memset(&out, 0, sizeof(out));
    out.sin_family = AF_INET;
    out.sin_port = htons(port);
    return inet_pton(AF_INET, ip.c_str(), &out.sin_addr) == 1;
}

// Parse SDP attribute: a=x-screensh-udpfec:1 <sessionId> <codec> <hasAudio>
// and candidate lines: a=candidate:udpfec 1 udp ... <ip> <port> typ host
struct SdpUdpFecInfo {
    bool enabled = false;
    uint32_t sessionId = 0;
    bool isAv1 = false;
    bool hasAudio = false;
    bool isHevc = false;
    const char* codecName() const { return isAv1 ? "AV1" : isHevc ? "HEVC" : "H264"; }
    const char* rtpCodecName() const { return isHevc ? "H265" : codecName(); }
    std::vector<std::pair<std::string, uint16_t>> endpoints;
};

inline SdpUdpFecInfo parseSdpUdpFec(const std::string& sdp) {
    SdpUdpFecInfo info;
    size_t pos = 0;
    while (pos < sdp.size()) {
        size_t end = sdp.find('\n', pos);
        if (end == std::string::npos) end = sdp.size();
        std::string line = sdp.substr(pos, end - pos);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        pos = end + 1;

        if (line.rfind("a=x-screensh-udpfec:1 ", 0) == 0) {
            std::string rest = line.substr(22);
            // format: <sessionId> <H264|HEVC|AV1> <0|1>
            size_t s1 = rest.find(' ');
            if (s1 != std::string::npos) {
                info.sessionId = static_cast<uint32_t>(std::strtoul(rest.substr(0, s1).c_str(), nullptr, 10));
                size_t s2 = rest.find(' ', s1 + 1);
                std::string codec = s2 == std::string::npos ? rest.substr(s1 + 1) : rest.substr(s1 + 1, s2 - s1 - 1);
                info.isAv1 = (codec == "AV1");
                info.isHevc = (codec == "HEVC" || codec == "H265");
                if (s2 != std::string::npos) info.hasAudio = (rest.substr(s2 + 1) == "1");
                info.enabled = info.sessionId != 0 && (info.isAv1 || info.isHevc || codec == "H264");
            }
        } else if (line.rfind("a=candidate:udpfec ", 0) == 0) {
            // a=candidate:udpfec 1 udp 2122260223 <ip> <port> typ host
            std::vector<std::string> parts;
            size_t p = 0;
            while (p < line.size()) {
                size_t sp = line.find(' ', p);
                if (sp == std::string::npos) sp = line.size();
                if (sp > p) parts.push_back(line.substr(p, sp - p));
                p = sp + 1;
            }
            if (parts.size() >= 6) {
                const uint16_t port = static_cast<uint16_t>(std::strtoul(parts[5].c_str(), nullptr, 10));
                if (port > 0) info.endpoints.emplace_back(parts[4], port);
            }
        }
    }
    return info;
}

// Collect local IPv4 host addresses from existing SDP candidate lines so media-tunnel.mjs
// can advertise/map our udpfec candidate alongside WebRTC candidates without extra OS queries.
inline std::vector<std::string> extractHostIpv4FromSdp(const std::string& sdp, bool loopbackOnly) {
    std::vector<std::string> ips;
    if (loopbackOnly) {
        ips.push_back("127.0.0.1");
        return ips;
    }
    size_t pos = 0;
    while (pos < sdp.size()) {
        size_t end = sdp.find('\n', pos);
        if (end == std::string::npos) end = sdp.size();
        std::string line = sdp.substr(pos, end - pos);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        pos = end + 1;
        if (line.rfind("a=candidate:", 0) != 0) continue;
        std::vector<std::string> parts;
        size_t p = 0;
        while (p < line.size()) {
            size_t sp = line.find(' ', p);
            if (sp == std::string::npos) sp = line.size();
            if (sp > p) parts.push_back(line.substr(p, sp - p));
            p = sp + 1;
        }
        if (parts.size() >= 8 && parts[7] == "host") {
            const std::string& ip = parts[4];
            in_addr tmp{};
            if (inet_pton(AF_INET, ip.c_str(), &tmp) == 1 &&
                std::find(ips.begin(), ips.end(), ip) == ips.end()) {
                ips.push_back(ip);
            }
        }
    }
    if (ips.empty()) ips.push_back("127.0.0.1");
    return ips;
}

// Inject a=x-screensh-udpfec:1 and a=candidate:udpfec lines into an SDP right before the first m= line
// (and candidate lines into the first m=video section so media-tunnel.mjs transforms them).
inline std::string injectUdpFecIntoSdp(std::string sdp,
                                       uint32_t sessionId,
                                       uint16_t udpPort,
                                       bool isAv1,
                                       bool hasAudio,
                                       bool loopbackOnly,
                                       bool isHevc = false) {
    const auto ips = extractHostIpv4FromSdp(sdp, loopbackOnly);
    const std::string attrLine = "a=x-screensh-udpfec:1 " + std::to_string(sessionId) + " " +
        (isAv1 ? "AV1" : isHevc ? "HEVC" : "H264") + " " + (hasAudio ? "1" : "0") + "\r\n";
    std::string candLines;
    for (const auto& ip : ips) {
        candLines += "a=candidate:udpfec 1 udp 2122260223 " + ip + " " + std::to_string(udpPort) + " typ host\r\n";
    }
    const size_t firstM = sdp.find("m=");
    if (firstM != std::string::npos) {
        sdp.insert(firstM, attrLine);
    } else {
        sdp += attrLine;
    }
    const size_t videoM = sdp.find("m=video ");
    if (videoM != std::string::npos) {
        const size_t nextM = sdp.find("\nm=", videoM + 1);
        const size_t insertAt = nextM == std::string::npos ? sdp.size() : nextM + 1;
        sdp.insert(insertAt, candLines);
    } else {
        sdp += candLines;
    }
    return sdp;
}

} // namespace screensh_udpfec
