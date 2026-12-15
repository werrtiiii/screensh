#pragma once
// Local scene preview named pipe.
#include "prelude.hpp"

namespace screensh_direct {

// --- Local Scene Preview Named Pipe (40-byte protocol matching local-scene-preview.cjs) ---
class PreviewPipe {
public:
    PreviewPipe(std::string pipeName, std::string token, std::string targetGpuId = {})
        : pipeName_(std::move(pipeName)), token_(std::move(token)), targetGpuId_(std::move(targetGpuId)) {}
    ~PreviewPipe() { close(); }

    void publish(ID3D11Device* device, ID3D11DeviceContext* ctx, ID3D11Texture2D* src, uint32_t w, uint32_t h, int64_t tsUs) {
        if (pipeName_.empty() || !device || !ctx || !src) return;
        if (pipe_ == INVALID_HANDLE_VALUE) {
            const int64_t now = TimeMillis();
            if (now - lastConnectAttempt_ < 250) return;
            lastConnectAttempt_ = now;
            std::wstring wpipe = utf8ToWide(pipeName_);
            HANDLE hPipe = CreateFileW(wpipe.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
            if (hPipe == INVALID_HANDLE_VALUE) return;
            DWORD mode = PIPE_NOWAIT;
            SetNamedPipeHandleState(hPipe, &mode, nullptr, nullptr);
            DWORD written = 0;
            if (!token_.empty() && (!WriteFile(hPipe, token_.data(), static_cast<DWORD>(token_.size()), &written, nullptr) ||
                written != token_.size())) {
                CloseHandle(hPipe);
                return;
            }
            pipe_ = hPipe;
        }
        // Drain 1-byte release ACKs
        uint8_t ack[16];
        DWORD avail = 0;
        if (!PeekNamedPipe(pipe_, nullptr, 0, nullptr, &avail, nullptr)) { close(); return; }
        if (avail > 0) {
            DWORD readBytes = 0;
            if (ReadFile(pipe_, ack, std::min<DWORD>(avail, sizeof(ack)), &readBytes, nullptr)) {
                for (DWORD i = 0; i < readBytes; ++i) {
                    if (ack[i] < slots_.size()) slots_[ack[i]].inFlight = false;
                }
            }
        }
        ensureTargetDevice(device);
        ID3D11Device* outDev = crossGpu_ ? targetDev_.Get() : device;
        ID3D11DeviceContext* outCtx = crossGpu_ ? targetCtx_.Get() : ctx;

        if (slots_.empty() || width_ != w || height_ != h) {
            if (!slots_.empty() && std::any_of(slots_.begin(), slots_.end(), [](const Slot& s) { return s.inFlight; }))
                return;
            clearSlots();
            staging_.Reset();
            D3D11_TEXTURE2D_DESC desc{};
            desc.Width = w;
            desc.Height = h;
            desc.MipLevels = 1;
            desc.ArraySize = 1;
            desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            desc.SampleDesc.Count = 1;
            desc.Usage = D3D11_USAGE_DEFAULT;
            desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
            desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
            for (int i = 0; i < kPreviewSlots; ++i) {
                Slot s;
                ComPtr<IDXGIResource1> res;
                if (FAILED(outDev->CreateTexture2D(&desc, nullptr, &s.tex)) ||
                    FAILED(s.tex.As(&res)) ||
                    FAILED(res->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, &s.handle))) {
                    clearSlots();
                    return;
                }
                slots_.push_back(std::move(s));
            }
            if (crossGpu_) {
                D3D11_TEXTURE2D_DESC sdesc = desc;
                sdesc.Usage = D3D11_USAGE_STAGING;
                sdesc.BindFlags = 0;
                sdesc.MiscFlags = 0;
                sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                if (FAILED(device->CreateTexture2D(&sdesc, nullptr, &staging_))) {
                    clearSlots();
                    return;
                }
            }
            width_ = w;
            height_ = h;
        }
        int chosen = -1;
        for (int i = 0; i < static_cast<int>(slots_.size()); ++i) {
            int idx = (nextSlot_ + i) % static_cast<int>(slots_.size());
            if (!slots_[idx].inFlight) { chosen = idx; break; }
        }
        if (chosen < 0) return;
        nextSlot_ = (chosen + 1) % static_cast<int>(slots_.size());
        auto& slot = slots_[chosen];
        ComPtr<IDXGIKeyedMutex> km;
        if (FAILED(slot.tex.As(&km)) || km->AcquireSync(0, 0) != S_OK) return;
        if (!crossGpu_) {
            outCtx->CopySubresourceRegion(slot.tex.Get(), 0, 0, 0, 0, src, 0, nullptr);
            outCtx->Flush();
        } else {
            D3D11_BOX box{0, 0, 0, w, h, 1};
            ctx->CopySubresourceRegion(staging_.Get(), 0, 0, 0, 0, src, 0, &box);
            D3D11_MAPPED_SUBRESOURCE mapped{};
            if (SUCCEEDED(ctx->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
                outCtx->UpdateSubresource(slot.tex.Get(), 0, nullptr, mapped.pData, mapped.RowPitch, 0);
                ctx->Unmap(staging_.Get(), 0);
                outCtx->Flush();
            }
        }
        km->ReleaseSync(0);

        #pragma pack(push, 1)
        struct Wire {
            uint64_t handle;
            uint64_t timestampUs;
            uint32_t pid;
            uint32_t width;
            uint32_t height;
            uint32_t slot;
            uint32_t format; // 1 = bgra
            uint32_t reserved;
        } msg{};
        #pragma pack(pop)
        static_assert(sizeof(Wire) == 40);
        msg.handle = reinterpret_cast<uint64_t>(slot.handle);
        msg.timestampUs = static_cast<uint64_t>(tsUs);
        msg.pid = GetCurrentProcessId();
        msg.width = w;
        msg.height = h;
        msg.slot = static_cast<uint32_t>(chosen);
        msg.format = 1;
        DWORD written = 0;
        if (!WriteFile(pipe_, &msg, sizeof(msg), &written, nullptr) || written != sizeof(msg)) {
            CloseHandle(pipe_);
            pipe_ = INVALID_HANDLE_VALUE;
            for (auto& s : slots_) s.inFlight = false;
            return;
        }
        slot.inFlight = true;
    }

    void close() {
        if (pipe_ != INVALID_HANDLE_VALUE) { CloseHandle(pipe_); pipe_ = INVALID_HANDLE_VALUE; }
        clearSlots();
        staging_.Reset();
        targetCtx_.Reset();
        targetDev_.Reset();
        targetChecked_ = crossGpu_ = false;
    }

private:
    struct Slot {
        ComPtr<ID3D11Texture2D> tex;
        HANDLE handle = nullptr;
        bool inFlight = false;
    };
    void ensureTargetDevice(ID3D11Device* captureDev) {
        if (targetChecked_) return;
        targetChecked_ = true;
        auto sep = targetGpuId_.find(':');
        if (sep == std::string::npos) return;
        const UINT wantVendor = static_cast<UINT>(std::strtoul(targetGpuId_.substr(0, sep).c_str(), nullptr, 16));
        const UINT wantDevice = static_cast<UINT>(std::strtoul(targetGpuId_.substr(sep + 1).c_str(), nullptr, 16));
        if (!wantVendor || !wantDevice) return;
        ComPtr<IDXGIDevice> dxgiDev;
        ComPtr<IDXGIAdapter> curAdapter;
        if (SUCCEEDED(captureDev->QueryInterface(IID_PPV_ARGS(&dxgiDev))) &&
            SUCCEEDED(dxgiDev->GetAdapter(&curAdapter))) {
            DXGI_ADAPTER_DESC desc{};
            if (SUCCEEDED(curAdapter->GetDesc(&desc)) &&
                desc.VendorId == wantVendor && desc.DeviceId == wantDevice) {
                return; // Already on Electron's rendering GPU: stay zero-copy!
            }
        }
        ComPtr<IDXGIFactory1> factory;
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return;
        for (UINT i = 0;; ++i) {
            ComPtr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapters1(i, &adapter) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_ADAPTER_DESC1 desc{};
            if (SUCCEEDED(adapter->GetDesc1(&desc)) &&
                desc.VendorId == wantVendor && desc.DeviceId == wantDevice) {
                D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
                if (SUCCEEDED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 2, D3D11_SDK_VERSION,
                        &targetDev_, nullptr, &targetCtx_))) {
                    crossGpu_ = true;
                }
                break;
            }
        }
    }
    void clearSlots() {
        for (auto& s : slots_) {
            if (s.handle) CloseHandle(s.handle);
        }
        slots_.clear();
    }
    std::string pipeName_, token_, targetGpuId_;
    HANDLE pipe_ = INVALID_HANDLE_VALUE;
    int64_t lastConnectAttempt_ = 0;
    std::vector<Slot> slots_;
    uint32_t width_ = 0, height_ = 0;
    int nextSlot_ = 0;
    bool targetChecked_ = false, crossGpu_ = false;
    ComPtr<ID3D11Device> targetDev_;
    ComPtr<ID3D11DeviceContext> targetCtx_;
    ComPtr<ID3D11Texture2D> staging_;
};

} // namespace screensh_direct
