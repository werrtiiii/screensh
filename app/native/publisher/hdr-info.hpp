#pragma once
// HDR detection and the Windows SDR white level.
#include "prelude.hpp"

namespace screensh_direct {

// --- HDR Detection & Windows SDR White Level ---
struct MonitorHdrInfo {
    bool isHdr = false;
    float sdrWhiteScale = 1.0f;
    bool sdrWhiteKnown = false; // false when sdrWhiteScale is only the fallback below
};

inline MonitorHdrInfo queryMonitorHdrInfo(HMONITOR monitor) {
    MonitorHdrInfo result;
    if (!monitor) return result;
    MONITORINFOEXW mi{};
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(monitor, &mi)) return result;

    ComPtr<IDXGIFactory1> factory;
    if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) && factory) {
        for (UINT ai = 0; ; ++ai) {
            ComPtr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapters1(ai, &adapter) == DXGI_ERROR_NOT_FOUND) break;
            for (UINT oi = 0; ; ++oi) {
                ComPtr<IDXGIOutput> out;
                if (adapter->EnumOutputs(oi, &out) == DXGI_ERROR_NOT_FOUND) break;
                ComPtr<IDXGIOutput6> out6;
                if (SUCCEEDED(out.As(&out6))) {
                    DXGI_OUTPUT_DESC1 desc1{};
                    if (SUCCEEDED(out6->GetDesc1(&desc1)) &&
                        (desc1.Monitor == monitor || wcscmp(desc1.DeviceName, mi.szDevice) == 0)) {
                        result.isHdr = (desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020);
                        break;
                    }
                }
            }
            if (result.isHdr) break;
        }
    }
    if (!result.isHdr) return result;

    result.sdrWhiteScale = 3.0f; // Fallback 240 nits (240 / 80) if DisplayConfig query fails
    UINT32 numPaths = 0, numModes = 0;
    if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &numPaths, &numModes) != ERROR_SUCCESS || !numPaths) {
        return result;
    }
    std::vector<DISPLAYCONFIG_PATH_INFO> paths(numPaths);
    std::vector<DISPLAYCONFIG_MODE_INFO> modes(numModes);
    if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &numPaths, paths.data(), &numModes, modes.data(), nullptr) != ERROR_SUCCESS) {
        return result;
    }
    for (UINT32 i = 0; i < numPaths; ++i) {
        DISPLAYCONFIG_SOURCE_DEVICE_NAME srcName{};
        srcName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        srcName.header.size = sizeof(srcName);
        srcName.header.adapterId = paths[i].sourceInfo.adapterId;
        srcName.header.id = paths[i].sourceInfo.id;
        if (DisplayConfigGetDeviceInfo(&srcName.header) != ERROR_SUCCESS) continue;
        if (wcscmp(srcName.viewGdiDeviceName, mi.szDevice) != 0) continue;

        DISPLAYCONFIG_SDR_WHITE_LEVEL whiteLevel{};
        whiteLevel.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL;
        whiteLevel.header.size = sizeof(whiteLevel);
        whiteLevel.header.adapterId = paths[i].targetInfo.adapterId;
        whiteLevel.header.id = paths[i].targetInfo.id;
        if (DisplayConfigGetDeviceInfo(&whiteLevel.header) == ERROR_SUCCESS && whiteLevel.SDRWhiteLevel > 0) {
            result.sdrWhiteScale = std::clamp(static_cast<float>(whiteLevel.SDRWhiteLevel) / 1000.0f, 1.0f, 10.0f);
            result.sdrWhiteKnown = true;
        }
        break;
    }
    return result;
}

// --- Reference white of an external OBS HDR share ---
// OBS keeps captured HDR desktops at their absolute luminance, so SDR content sits at the white
// level of whichever display OBS captures. The client tells us which display that is; we follow
// its Windows setting and stamp the level into the bitstream (see hdr-tone-map.hpp).
class ObsReferenceWhite {
public:
    ~ObsReferenceWhite() { stop(); }

    // monitorId: OBS "monitor_id" (display device interface path). obsSdrWhite: the level OBS
    // gives to SDR content, which applies when the captured display is not in HDR mode.
    void setSource(std::string monitorId, int obsSdrWhite) {
        {
            std::lock_guard lock(mu_);
            monitorId_ = std::move(monitorId);
            obsSdrWhite_ = screensh_hdr::isValidReferenceWhite(static_cast<float>(obsSdrWhite))
                ? static_cast<float>(obsSdrWhite) : 0.0f;
            changed_ = true;
        }
        if (!thread_.joinable()) thread_ = std::thread([this] { run(); });
        else cv_.notify_one();
    }

    void stop() {
        {
            std::lock_guard lock(mu_);
            stopping_ = true;
        }
        cv_.notify_one();
        if (thread_.joinable()) thread_.join();
    }

    // Returns the access unit to send: the original, or buffer_ with the level added. It goes
    // out with every key frame, right after a change, and once a second to heal lost frames.
    std::pair<const uint8_t*, size_t> stamp(VideoCodecType codec, const uint8_t* data, size_t size, bool isKey, int64_t nowMs) {
        const float nits = nits_.load(std::memory_order_relaxed);
        if (nits < 0.0f || (!isKey && nits == stampedNits_ && nowMs - stampedAtMs_ < 1000)) return {data, size};
        const auto kind = codec == kVideoCodecH265 ? screensh_hdr::Codec::hevc
            : codec == kVideoCodecAV1 ? screensh_hdr::Codec::av1 : screensh_hdr::Codec::none;
        if (!screensh_hdr::insertReferenceWhite(kind, data, size, nits, buffer_)) return {data, size};
        stampedNits_ = nits;
        stampedAtMs_ = nowMs;
        return {buffer_.data(), buffer_.size()};
    }

private:
    static float query(const std::string& monitorId, float obsSdrWhite) {
        if (monitorId.empty()) return obsSdrWhite;
        struct Search { std::wstring id; HMONITOR monitor = nullptr; } search{utf8ToWide(monitorId)};
        EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR monitor, HDC, LPRECT, LPARAM param) -> BOOL {
            auto& search = *reinterpret_cast<Search*>(param);
            MONITORINFOEXW info{};
            info.cbSize = sizeof(info);
            if (!GetMonitorInfoW(monitor, &info)) return TRUE;
            DISPLAY_DEVICEW device{};
            device.cb = sizeof(device);
            for (DWORD i = 0; EnumDisplayDevicesW(info.szDevice, i, &device, EDD_GET_DEVICE_INTERFACE_NAME); ++i) {
                if (_wcsicmp(device.DeviceID, search.id.c_str()) != 0) continue;
                search.monitor = monitor;
                return FALSE;
            }
            return TRUE;
        }, reinterpret_cast<LPARAM>(&search));
        if (!search.monitor) return 0.0f;
        const MonitorHdrInfo info = queryMonitorHdrInfo(search.monitor);
        if (!info.isHdr) return obsSdrWhite;
        return info.sdrWhiteKnown ? info.sdrWhiteScale * 80.0f : 0.0f;
    }

    void run() {
        std::unique_lock lock(mu_);
        while (!stopping_) {
            changed_ = false;
            const std::string monitorId = monitorId_;
            const float obsSdrWhite = obsSdrWhite_;
            lock.unlock();
            const float nits = query(monitorId, obsSdrWhite);
            if (nits_.exchange(nits, std::memory_order_relaxed) != nits)
                std::fprintf(stderr, "[NativePub] obs_reference_white=%.1f\n", nits);
            lock.lock();
            // The Windows SDR brightness slider may move while sharing.
            cv_.wait_for(lock, std::chrono::seconds(1), [&] { return stopping_ || changed_; });
        }
    }

    std::mutex mu_;
    std::condition_variable cv_;
    std::thread thread_;
    std::string monitorId_;
    float obsSdrWhite_ = 0.0f;
    bool changed_ = false, stopping_ = false;
    std::atomic<float> nits_{-1.0f}; // -1: nothing to announce, 0: unknown
    // Only the decode thread touches these.
    std::vector<uint8_t> buffer_;
    float stampedNits_ = -1.0f;
    int64_t stampedAtMs_ = 0;
};

} // namespace screensh_direct
