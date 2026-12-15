#pragma once
// Display and window lookup, source listing.
#include "prelude.hpp"

namespace screensh_direct {

// --- Display / Window Lookup ---
inline bool findMonitorAdapter(const std::string& sourceId, ComPtr<IDXGIAdapter1>& outAdapter,
                        ComPtr<IDXGIOutput1>& outOutput, HMONITOR& outMon, uint32_t& outW, uint32_t& outH,
                        HMONITOR targetMonitor = nullptr) {
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;

    int targetIndex = -1;
    if (!sourceId.empty() && std::all_of(sourceId.begin(), sourceId.end(), [](unsigned char c) { return c >= '0' && c <= '9'; })) {
        targetIndex = std::atoi(sourceId.c_str());
    }
    const std::wstring wSourceId = utf8ToWide(sourceId);

    ComPtr<IDXGIAdapter1> fallbackAdapter;
    ComPtr<IDXGIOutput1> fallbackOutput;
    HMONITOR fallbackMon = nullptr;
    uint32_t fbW = 0, fbH = 0;

    int idx = 0;
    for (UINT a = 0;; ++a) {
        ComPtr<IDXGIAdapter1> adapter;
        if (factory->EnumAdapters1(a, &adapter) == DXGI_ERROR_NOT_FOUND) break;
        for (UINT o = 0;; ++o) {
            ComPtr<IDXGIOutput> output;
            if (adapter->EnumOutputs(o, &output) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_OUTPUT_DESC desc{};
            output->GetDesc(&desc);
            ComPtr<IDXGIOutput1> output1;
            if (FAILED(output.As(&output1))) continue;
            const uint32_t w = static_cast<uint32_t>(desc.DesktopCoordinates.right - desc.DesktopCoordinates.left);
            const uint32_t h = static_cast<uint32_t>(desc.DesktopCoordinates.bottom - desc.DesktopCoordinates.top);
            if (!fallbackOutput) {
                fallbackAdapter = adapter; fallbackOutput = output1; fallbackMon = desc.Monitor; fbW = w; fbH = h;
            }
            bool matched = (targetMonitor && desc.Monitor == targetMonitor) ||
                (targetIndex >= 0 && idx == targetIndex) ||
                (!wSourceId.empty() && wSourceId == desc.DeviceName) ||
                (sourceId == "bounds:" + std::to_string(desc.DesktopCoordinates.left) + "," +
                             std::to_string(desc.DesktopCoordinates.top) + "," + std::to_string(w) + "," + std::to_string(h));
            if (!matched && !wSourceId.empty()) {
                DISPLAY_DEVICEW dd{};
                dd.cb = sizeof(dd);
                if (EnumDisplayDevicesW(desc.DeviceName, 0, &dd, EDD_GET_DEVICE_INTERFACE_NAME)) {
                    if (wSourceId == dd.DeviceID) matched = true;
                }
            }
            if (matched) {
                outAdapter = adapter; outOutput = output1; outMon = desc.Monitor; outW = w; outH = h;
                return true;
            }
            ++idx;
        }
    }
    if (fallbackOutput && !targetMonitor && (sourceId.empty() || sourceId == "Auto")) {
        outAdapter = fallbackAdapter; outOutput = fallbackOutput; outMon = fallbackMon; outW = fbW; outH = fbH;
        return true;
    }
    return false;
}

inline bool isCapturableWindow(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return false;
    const LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    if (style & WS_CHILD) return false;
    const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if ((exStyle & WS_EX_TOOLWINDOW) && !(exStyle & WS_EX_APPWINDOW)) return false;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return false;
    if (!IsIconic(hwnd)) {
        RECT r{};
        if (!GetWindowRect(hwnd, &r) || (r.right - r.left) < 16 || (r.bottom - r.top) < 16) return false;
    }
    return true;
}

inline DWORD resolveWindowPid(HWND hwnd) {
    wchar_t clsBuf[256]{};
    GetClassNameW(hwnd, clsBuf, 256);
    if (std::wcscmp(clsBuf, L"ApplicationFrameWindow") == 0) {
        HWND core = FindWindowExW(hwnd, nullptr, L"Windows.UI.Core.CoreWindow", nullptr);
        if (core) {
            DWORD corePid = 0;
            GetWindowThreadProcessId(core, &corePid);
            if (corePid) return corePid;
        }
    }
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    return pid;
}

inline std::string queryProcessExeName(DWORD pid, const std::map<DWORD, std::string>* snapshot = nullptr) {
    if (!pid) return {};
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (proc) {
        wchar_t pathBuf[MAX_PATH]{};
        DWORD sz = MAX_PATH;
        std::string exeName;
        if (QueryFullProcessImageNameW(proc, 0, pathBuf, &sz) && sz > 0) {
            std::wstring full(pathBuf, sz);
            auto slash = full.find_last_of(L"\\/");
            exeName = wideToUtf8(slash == std::wstring::npos ? full : full.substr(slash + 1));
        }
        CloseHandle(proc);
        if (!exeName.empty()) return exeName;
    }
    if (snapshot) {
        auto it = snapshot->find(pid);
        if (it != snapshot->end()) return it->second;
    } else {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap != INVALID_HANDLE_VALUE) {
            PROCESSENTRY32W pe{};
            pe.dwSize = sizeof(pe);
            if (Process32FirstW(snap, &pe)) {
                do {
                    if (pe.th32ProcessID == pid) {
                        CloseHandle(snap);
                        return wideToUtf8(pe.szExeFile);
                    }
                } while (Process32NextW(snap, &pe));
            }
            CloseHandle(snap);
        }
    }
    return "unknown.exe";
}

inline std::map<DWORD, std::string> snapshotProcessExeMap() {
    std::map<DWORD, std::string> out;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return out;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID && pe.szExeFile[0]) {
                out[pe.th32ProcessID] = wideToUtf8(pe.szExeFile);
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return out;
}

inline HWND findObsWindow(const std::string& sourceId, DWORD& outPid) {
    // OBS format: title:class:exe (with #3A escaping ':')
    std::vector<std::string> parts;
    size_t start = 0;
    for (int i = 0; i < 2; ++i) {
        size_t sep = sourceId.find(':', start);
        if (sep == std::string::npos) break;
        parts.push_back(unescapeObsPart(sourceId.substr(start, sep - start)));
        start = sep + 1;
    }
    parts.push_back(unescapeObsPart(sourceId.substr(start)));
    if (parts.size() < 3) return nullptr;

    struct Search {
        std::string title, cls, exe;
        std::map<DWORD, std::string> procMap;
        HWND exact = nullptr, byClassExe = nullptr;
    } search{parts[0], parts[1], parts[2], snapshotProcessExeMap(), nullptr, nullptr};

    EnumWindows([](HWND hwnd, LPARAM lp) -> BOOL {
        if (!isCapturableWindow(hwnd)) return TRUE;
        auto* s = reinterpret_cast<Search*>(lp);
        wchar_t clsBuf[256]{};
        GetClassNameW(hwnd, clsBuf, 256);
        if (wideToUtf8(clsBuf) != s->cls) return TRUE;

        const DWORD pid = resolveWindowPid(hwnd);
        const std::string exeName = queryProcessExeName(pid, &s->procMap);
        if (_stricmp(exeName.c_str(), s->exe.c_str()) != 0) return TRUE;
        if (!s->byClassExe) s->byClassExe = hwnd;

        wchar_t titleBuf[1024]{};
        GetWindowTextW(hwnd, titleBuf, 1024);
        if (wideToUtf8(titleBuf) == s->title) {
            s->exact = hwnd;
            return FALSE;
        }
        return TRUE;
    }, reinterpret_cast<LPARAM>(&search));

    HWND found = search.exact ? search.exact : search.byClassExe;
    if (found) outPid = resolveWindowPid(found);
    return found;
}

inline bool createD3D11(IDXGIAdapter1* adapter, ComPtr<ID3D11Device>& dev, ComPtr<ID3D11DeviceContext>& ctx) {
    D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
    HRESULT hr = D3D11CreateDevice(adapter, adapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE,
        nullptr, flags, levels, 2, D3D11_SDK_VERSION, &dev, nullptr, &ctx);
    if (FAILED(hr)) return false;
    ComPtr<ID3D10Multithread> mt;
    if (SUCCEEDED(dev.As(&mt))) mt->SetMultithreadProtected(TRUE);
    return true;
}

inline std::string escapeObsPart(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 4);
    for (char c : s) {
        if (c == ':') out += "#3A";
        else if (c == '#') out += "#22";
        else out.push_back(c);
    }
    return out;
}

inline int listSourcesJson() {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    std::string out = "[";
    bool first = true;
    auto push = [&](const std::string& item) {
        if (!first) out.push_back(',');
        first = false;
        out += item;
    };

    // 1. Monitors (exact OBS monitor_id via EnumDisplayDevicesW)
    struct MonCtx {
        std::function<void(const std::string&)> push;
        int index = 0;
    } monCtx{push, 0};
    EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR mon, HDC, LPRECT, LPARAM lp) -> BOOL {
        auto* ctx = reinterpret_cast<MonCtx*>(lp);
        MONITORINFOEXW mi{};
        mi.cbSize = sizeof(mi);
        if (!GetMonitorInfoW(mon, &mi)) return TRUE;
        DISPLAY_DEVICEW dd{};
        dd.cb = sizeof(dd);
        std::string monitorId;
        std::string friendlyName;
        if (EnumDisplayDevicesW(mi.szDevice, 0, &dd, EDD_GET_DEVICE_INTERFACE_NAME)) {
            monitorId = wideToUtf8(dd.DeviceID);
            friendlyName = wideToUtf8(dd.DeviceString);
        }
        if (monitorId.empty()) monitorId = wideToUtf8(mi.szDevice);
        if (friendlyName.empty()) friendlyName = "显示器 " + std::to_string(ctx->index + 1);
        const int x = mi.rcMonitor.left, y = mi.rcMonitor.top;
        const int w = mi.rcMonitor.right - mi.rcMonitor.left;
        const int h = mi.rcMonitor.bottom - mi.rcMonitor.top;
        ctx->push("{\"id\":\"" + jsonEscape(monitorId) +
            "\",\"type\":\"screen\",\"name\":\"" + jsonEscape(friendlyName) +
            "\",\"x\":" + std::to_string(x) + ",\"y\":" + std::to_string(y) +
            ",\"width\":" + std::to_string(w) + ",\"height\":" + std::to_string(h) + "}");
        ctx->index++;
        return TRUE;
    }, reinterpret_cast<LPARAM>(&monCtx));

    // 2. Visible non-cloaked top-level windows (OBS title:class:exe format + hwnd)
    const DWORD selfPid = GetCurrentProcessId();
    struct WinCtx {
        std::function<void(const std::string&)> push;
        DWORD selfPid;
        std::map<DWORD, std::string> procMap;
    } winCtx{push, selfPid, snapshotProcessExeMap()};
    EnumWindows([](HWND hwnd, LPARAM lp) -> BOOL {
        auto* ctx = reinterpret_cast<WinCtx*>(lp);
        if (!isCapturableWindow(hwnd)) return TRUE;

        wchar_t clsBuf[256]{};
        GetClassNameW(hwnd, clsBuf, 256);
        std::string cls = wideToUtf8(clsBuf);
        if (cls.empty() || cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" ||
            cls == "Shell_SecondaryTrayWnd" || cls == "Windows.UI.Core.CoreWindow" ||
            cls == "XamlExplorerHostIslandWindow" || cls == "MultitaskingViewFrame" ||
            cls == "ForegroundStaging" || cls == "MSCTFIME UI" || cls == "IME") return TRUE;

        if (cls == "ApplicationFrameWindow" && !FindWindowExW(hwnd, nullptr, L"Windows.UI.Core.CoreWindow", nullptr)) {
            return TRUE;
        }
        const DWORD pid = resolveWindowPid(hwnd);
        if (!pid || pid == ctx->selfPid) return TRUE;

        const std::string exeName = queryProcessExeName(pid, &ctx->procMap);
        wchar_t titleBuf[1024]{};
        const int titleLen = GetWindowTextW(hwnd, titleBuf, 1024);
        if (titleLen <= 0) {
            const LONG_PTR exStyle = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if (GetWindow(hwnd, GW_OWNER) != nullptr || (exStyle & (WS_EX_NOACTIVATE | WS_EX_TRANSPARENT)) != 0 ||
                _stricmp(exeName.c_str(), "explorer.exe") == 0 ||
                _stricmp(exeName.c_str(), "ApplicationFrameHost.exe") == 0) {
                return TRUE;
            }
        }

        std::string title = titleLen > 0 ? wideToUtf8(std::wstring(titleBuf, titleLen)) : "";
        std::string label = !title.empty() ? title : exeName;
        std::string obsId = escapeObsPart(title) + ":" + escapeObsPart(cls) + ":" + escapeObsPart(exeName);
        std::string displayName = "[" + exeName + "]: " + label;
        const uint64_t hwndVal = reinterpret_cast<uint64_t>(hwnd);
        ctx->push("{\"id\":\"" + jsonEscape(obsId) +
            "\",\"type\":\"window\",\"name\":\"" + jsonEscape(displayName) +
            "\",\"hwnd\":" + std::to_string(hwndVal) + "}");
        return TRUE;
    }, reinterpret_cast<LPARAM>(&winCtx));

    out.push_back(']');
    std::fwrite(out.data(), out.size(), 1, stdout);
    std::fflush(stdout);
    return 0;
}

} // namespace screensh_direct
