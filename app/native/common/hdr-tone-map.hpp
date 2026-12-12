#pragma once
// HDR -> SDR support shared by the publisher, the WebRTC/UDP receiver and the standalone decoder:
//  1. The sharer's SDR white level travels inside the bitstream (HEVC user-data SEI, AV1 T.35
//     metadata OBU), so UDP, RTP and relayed viewers all get it in sync with the picture.
//     Decoders that do not know the message skip it.
//  2. A CPU tone mapper that matches the D3D11 shader in direct-decoder.cpp.

#include <windows.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace screensh_hdr {

enum class Codec { none, hevc, av1 };

// Windows reports 80..480 nits for its SDR brightness slider; leave headroom for driver scaling.
constexpr float kMinReferenceWhite = 80.0f;
constexpr float kMaxReferenceWhite = 1000.0f;
// ITU-R BT.2408 reference white, used whenever the sharer does not provide a level.
constexpr float kDefaultReferenceWhite = 203.0f;

inline bool isValidReferenceWhite(float nits) {
    return nits >= kMinReferenceWhite && nits <= kMaxReferenceWhite;
}

// --- Bitstream metadata ---
// Payload: UUID, version, white level in 0.1 nit (big endian). 0 means "unknown, use the default".
// No byte sequence here can form 00 00 0x, so HEVC emulation prevention is never required.
constexpr uint8_t kMetadataUuid[16] = {
    0x8d, 0x1c, 0x6e, 0x57, 0x42, 0xb3, 0x4f, 0x09, 0xa6, 0x7a, 0x53, 0x63, 0x72, 0x53, 0x48, 0x57};
constexpr uint8_t kMetadataVersion = 1;
constexpr size_t kMetadataSize = sizeof(kMetadataUuid) + 3;
constexpr uint8_t kT35Prefix[3] = {0x26, 0x53, 0x53}; // Country code, then a private provider code.

inline bool parseMetadata(const uint8_t* data, size_t size, float& nits) {
    if (size < kMetadataSize || std::memcmp(data, kMetadataUuid, sizeof(kMetadataUuid)) ||
        data[sizeof(kMetadataUuid)] != kMetadataVersion) return false;
    const float value = static_cast<float>((data[kMetadataSize - 2] << 8) | data[kMetadataSize - 1]) / 10.0f;
    if (value != 0.0f && !isValidReferenceWhite(value)) return false;
    nits = value;
    return true;
}

// Calls visit(unitStart, payload, payloadSize, type) for each NAL unit / OBU until it returns false.
template <typename Visitor>
void visitUnits(Codec codec, const uint8_t* data, size_t size, Visitor visit) {
    if (codec == Codec::hevc) {
        auto next = [&](size_t from) {
            for (size_t i = from; i + 3 < size; ++i)
                if (!data[i] && !data[i + 1] && data[i + 2] == 1) return i;
            return size;
        };
        for (size_t start = next(0); start < size;) {
            const size_t nal = start + 3, end = next(nal);
            const size_t unit = start && !data[start - 1] ? start - 1 : start;
            if (!visit(unit, data + nal, end - nal, (data[nal] >> 1) & 0x3f)) return;
            start = end;
        }
    } else if (codec == Codec::av1) {
        for (size_t pos = 0; pos < size;) {
            const size_t unit = pos;
            const uint8_t header = data[pos++];
            if (header & 4) ++pos;
            uint64_t length = size > pos ? size - pos : 0;
            if (header & 2) {
                length = 0;
                for (int shift = 0;; shift += 7) {
                    if (pos >= size || shift > 28) return;
                    length |= static_cast<uint64_t>(data[pos] & 0x7f) << shift;
                    if (!(data[pos++] & 0x80)) break;
                }
            }
            if (pos > size || length > size - pos) return;
            if (!visit(unit, data + pos, static_cast<size_t>(length), (header >> 3) & 0x0f)) return;
            pos += static_cast<size_t>(length);
        }
    }
}

inline bool isPictureUnit(Codec codec, int type) {
    return codec == Codec::hevc ? type < 32 : type == 3 || type == 4 || type == 6 || type == 7;
}

// Returns true and sets nits (0 = unknown) when the access unit carries a valid level.
inline bool findReferenceWhite(Codec codec, const uint8_t* data, size_t size, float& nits) {
    bool found = false;
    visitUnits(codec, data, size, [&](size_t, const uint8_t* unit, size_t length, int type) {
        if (isPictureUnit(codec, type)) return false;
        // Our SEI is always written alone: NAL header, payload type 5, size, payload.
        if (codec == Codec::hevc && type == 39 && length >= 4 + kMetadataSize && unit[2] == 5 && unit[3] == kMetadataSize)
            found = parseMetadata(unit + 4, length - 4, nits) || found;
        if (codec == Codec::av1 && type == 5 && length >= 4 + kMetadataSize && unit[0] == 4 &&
            !std::memcmp(unit + 1, kT35Prefix, sizeof(kT35Prefix)))
            found = parseMetadata(unit + 4, length - 4, nits) || found;
        return true;
    });
    return found;
}

// Copies the access unit to out with the level placed right before its first picture unit.
inline bool insertReferenceWhite(Codec codec, const uint8_t* data, size_t size, float nits, std::vector<uint8_t>& out) {
    if (nits != 0.0f && !isValidReferenceWhite(nits)) return false;
    size_t position = size;
    visitUnits(codec, data, size, [&](size_t start, const uint8_t*, size_t, int type) {
        if (!isPictureUnit(codec, type)) return true;
        position = start;
        return false;
    });
    if (position == size) return false;
    const auto level = static_cast<uint16_t>(std::lround(nits * 10.0f));
    out.clear();
    out.reserve(size + 32);
    out.insert(out.end(), data, data + position);
    if (codec == Codec::hevc) {
        const uint8_t prefix[] = {0, 0, 0, 1, 39 << 1, 1, 5, kMetadataSize};
        out.insert(out.end(), prefix, prefix + sizeof(prefix));
    } else {
        const uint8_t prefix[] = {(5 << 3) | 2, 1 + sizeof(kT35Prefix) + kMetadataSize + 1, 4};
        out.insert(out.end(), prefix, prefix + sizeof(prefix));
        out.insert(out.end(), kT35Prefix, kT35Prefix + sizeof(kT35Prefix));
    }
    out.insert(out.end(), kMetadataUuid, kMetadataUuid + sizeof(kMetadataUuid));
    out.push_back(kMetadataVersion);
    out.push_back(static_cast<uint8_t>(level >> 8));
    out.push_back(static_cast<uint8_t>(level));
    out.push_back(0x80); // rbsp / OBU trailing bits
    out.insert(out.end(), data + position, data + size);
    return true;
}

// --- Tone mapping ---
struct ToneMapParams {
    bool hlg = false;
    bool fullRange = false;
    float referenceWhite = kDefaultReferenceWhite;
    // Linear level, relative to reference white, where highlight compression starts.
    float knee = 0.75f;
};

// nits <= 0: the sharer sent no level, keep the curve viewers have always had. With a known
// level use the knee of the native capture path, so both kinds of share look the same.
inline ToneMapParams toneMapParams(bool hlg, bool fullRange, float nits) {
    ToneMapParams params;
    params.hlg = hlg;
    params.fullRange = fullRange;
    if (isValidReferenceWhite(nits)) {
        params.referenceWhite = nits;
        params.knee = 0.80f;
    }
    return params;
}

// 10-bit BT.2020 PQ/HLG 4:2:0 -> 8-bit limited-range BT.709 NV12.
class CpuToneMapper {
public:
    struct Source {
        const uint8_t* plane[3]; // plane[2] is null for interleaved chroma (P010)
        int stride[3];
        int width, height;
    };

    void convert(const Source& source, const ToneMapParams& params, uint8_t* luma, uint8_t* chroma) {
        prepare(params);
        const int blocks = (source.height + 1) / 2;
        SYSTEM_INFO info{};
        GetSystemInfo(&info);
        const int workers = std::clamp<int>(static_cast<int>(info.dwNumberOfProcessors) / 2, 1, 8);
        Job job{this, &source, luma, chroma, blocks, std::max(16, blocks / (workers * 4)), 0};
        // The process thread pool keeps its threads, so this costs no thread creation per frame.
        PTP_WORK work = workers > 1 ? CreateThreadpoolWork(
            [](PTP_CALLBACK_INSTANCE, void* context, PTP_WORK) { static_cast<Job*>(context)->run(); }, &job, nullptr) : nullptr;
        for (int i = 1; work && i < workers; ++i) SubmitThreadpoolWork(work);
        job.run();
        if (work) {
            WaitForThreadpoolWorkCallbacks(work, FALSE);
            CloseThreadpoolWork(work);
        }
    }

private:
    static constexpr int kSignalSteps = 4095;
    static constexpr int kLinearSteps = 16383;

    struct Job {
        CpuToneMapper* mapper;
        const Source* source;
        uint8_t* luma;
        uint8_t* chroma;
        int blocks, batch;
        volatile LONG next;
        void run() {
            for (;;) {
                const int first = InterlockedExchangeAdd(&next, batch);
                if (first >= blocks) return;
                mapper->convertRows(*source, first, std::min(blocks, first + batch), luma, chroma);
            }
        }
    };

    void prepare(const ToneMapParams& params) {
        if (linear_.empty()) {
            linear_.resize(kSignalSteps + 1);
            srgb_.resize(kLinearSteps + 1);
            for (int i = 0; i <= kLinearSteps; ++i) {
                const double v = static_cast<double>(i) / kLinearSteps;
                srgb_[i] = static_cast<float>(v <= 0.0031308 ? v * 12.92 : 1.055 * std::pow(v, 1.0 / 2.4) - 0.055);
            }
        } else if (params.hlg == params_.hlg && params.referenceWhite == params_.referenceWhite) {
            params_ = params;
            return;
        }
        params_ = params;
        if (params.hlg) gamma_.resize(kSignalSteps + 1);
        for (int i = 0; i <= kSignalSteps; ++i) {
            const double v = static_cast<double>(i) / kSignalSteps;
            if (params.hlg) {
                // System gamma Ys^0.2, indexed by sqrt(Ys) to keep precision in the shadows.
                gamma_[i] = static_cast<float>(std::pow(v, 0.4) * 1000.0 / params.referenceWhite);
                linear_[i] = static_cast<float>(v <= 0.5 ? v * v / 3.0
                    : (std::exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12.0);
            } else {
                const double p = std::pow(v, 1.0 / 78.84375);
                linear_[i] = static_cast<float>(std::pow(std::max(p - 0.8359375, 0.0) / (18.8515625 - 18.6875 * p),
                    1.0 / 0.1593017578125) * 10000.0 / params.referenceWhite);
            }
        }
    }

    float toLinear(float signal) const {
        return linear_[static_cast<int>(std::clamp(signal, 0.0f, 1.0f) * kSignalSteps + 0.5f)];
    }
    float toSrgb(float linear) const {
        return srgb_[static_cast<int>(std::clamp(linear, 0.0f, 1.0f) * kLinearSteps + 0.5f)];
    }
    static uint8_t toByte(float value) { return static_cast<uint8_t>(std::clamp(value, 0.0f, 255.0f) + 0.5f); }

    void convertRows(const Source& source, int first, int last, uint8_t* luma, uint8_t* chroma) const {
        const bool interleaved = !source.plane[2];
        const float scale = interleaved ? 1.0f / 64.0f : 1.0f; // P010 keeps its ten bits in the high end.
        const float yBlack = params_.fullRange ? 0.0f : 64.0f, yScale = 1.0f / (params_.fullRange ? 1023.0f : 876.0f);
        const float cScale = 1.0f / (params_.fullRange ? 1023.0f : 896.0f);
        const float knee = params_.knee, shoulder = 1.0f - params_.knee;
        const int w = source.width, h = source.height, cw = (w + 1) / 2;
        for (int cy = first; cy < last; ++cy) {
            const auto* c0 = reinterpret_cast<const uint16_t*>(source.plane[1] + static_cast<ptrdiff_t>(cy) * source.stride[1]);
            const auto* c1 = interleaved ? nullptr
                : reinterpret_cast<const uint16_t*>(source.plane[2] + static_cast<ptrdiff_t>(cy) * source.stride[2]);
            for (int cx = 0; cx < cw; ++cx) {
                const float cb = ((interleaved ? c0[cx * 2] : c0[cx]) * scale - 512.0f) * cScale;
                const float cr = ((interleaved ? c0[cx * 2 + 1] : c1[cx]) * scale - 512.0f) * cScale;
                const float rOffset = 1.4746f * cr, bOffset = 1.8814f * cb;
                const float gOffset = -0.1645531268f * cb - 0.5713531268f * cr;
                float sum[3]{};
                int count = 0;
                for (int y = cy * 2; y < std::min(h, cy * 2 + 2); ++y) {
                    const auto* row = reinterpret_cast<const uint16_t*>(source.plane[0] + static_cast<ptrdiff_t>(y) * source.stride[0]);
                    for (int x = cx * 2; x < std::min(w, cx * 2 + 2); ++x) {
                        const float signal = (row[x] * scale - yBlack) * yScale;
                        float r = toLinear(signal + rOffset), g = toLinear(signal + gOffset), b = toLinear(signal + bOffset);
                        if (params_.hlg) {
                            const float ys = std::max(0.2627f * r + 0.6780f * g + 0.0593f * b, 1e-6f);
                            const float gain = gamma_[static_cast<int>(std::sqrt(std::min(ys, 1.0f)) * kSignalSteps + 0.5f)];
                            r *= gain; g *= gain; b *= gain;
                        }
                        float r709 = std::max(1.6604910f * r - 0.5876411f * g - 0.0728499f * b, 0.0f);
                        float g709 = std::max(-0.1245505f * r + 1.1328999f * g - 0.0083494f * b, 0.0f);
                        float b709 = std::max(-0.0181508f * r - 0.1005789f * g + 1.1187297f * b, 0.0f);
                        const float level = 0.2126f * r709 + 0.7152f * g709 + 0.0722f * b709;
                        if (level > knee) {
                            const float over = level - knee;
                            const float gain = (knee + shoulder * over / (over + shoulder)) / level;
                            r709 *= gain; g709 *= gain; b709 *= gain;
                        }
                        const float rs = toSrgb(r709), gs = toSrgb(g709), bs = toSrgb(b709);
                        luma[static_cast<size_t>(y) * w + x] = toByte(16.0f + 219.0f * (0.2126f * rs + 0.7152f * gs + 0.0722f * bs));
                        sum[0] += rs; sum[1] += gs; sum[2] += bs;
                        ++count;
                    }
                }
                const float r = sum[0] / count, g = sum[1] / count, b = sum[2] / count;
                uint8_t* out = chroma + (static_cast<size_t>(cy) * cw + cx) * 2;
                out[0] = toByte(128.0f + 224.0f * (-0.114572f * r - 0.385428f * g + 0.5f * b));
                out[1] = toByte(128.0f + 224.0f * (0.5f * r - 0.454153f * g - 0.045847f * b));
            }
        }
    }

    ToneMapParams params_;
    std::vector<float> linear_, srgb_, gamma_;
};

} // namespace screensh_hdr
