#pragma once
// Windows.Graphics.Capture backend.
#include "prelude.hpp"
#include "capture-dxgi.hpp"

namespace screensh_direct {

// --- Windows.Graphics.Capture (Window & Monitor fallback) ---
class WgcCapture : public CaptureSource {
public:
    WgcCapture(ComPtr<ID3D11Device> device, ComPtr<ID3D11DeviceContext> ctx)
        : device_(std::move(device)), ctx_(std::move(ctx)) {
        frameEvent_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    }
    ~WgcCapture() override {
        if (session_) {
            ComPtr<ABI::Windows::Foundation::IClosable> closable;
            if (SUCCEEDED(session_.As(&closable))) closable->Close();
        }
        if (pool_) {
            if (token_.value) pool_->remove_FrameArrived(token_);
            ComPtr<ABI::Windows::Foundation::IClosable> closable;
            if (SUCCEEDED(pool_.As(&closable))) closable->Close();
        }
        if (frameEvent_) CloseHandle(frameEvent_);
    }

    bool init(HWND hwnd, HMONITOR monitor, bool useHdrFp16 = false) {
        useHdrFp16_ = useHdrFp16;
        RoInitialize(RO_INIT_MULTITHREADED);
        ComPtr<IDXGIDevice> dxgiDevice;
        HRESULT hr = device_.As(&dxgiDevice);
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] dxgiDevice hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        ComPtr<IInspectable> inspectable;
        hr = CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.Get(), &inspectable);
        if (FAILED(hr) || FAILED(inspectable.As(&d3dDevice_))) { std::fprintf(stderr, "[WGC] d3dDevice hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        HSTRING hClass = nullptr;
        const wchar_t* className = RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem;
        if (FAILED(WindowsCreateString(className, static_cast<UINT32>(wcslen(className)), &hClass))) return false;
        ComPtr<IGraphicsCaptureItemInterop> interop;
        hr = RoGetActivationFactory(hClass, IID_PPV_ARGS(&interop));
        WindowsDeleteString(hClass);
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] interop hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        if (hwnd) hr = interop->CreateForWindow(hwnd, IID_PPV_ARGS(&item_));
        else hr = interop->CreateForMonitor(monitor, IID_PPV_ARGS(&item_));
        if (FAILED(hr) || !item_) {
            std::fprintf(stderr, "[WGC] CreateFor* hr=0x%08lX hwnd=%p mon=%p\n",
                static_cast<unsigned long>(hr), static_cast<void*>(hwnd), static_cast<void*>(monitor));
            return false;
        }

        if (FAILED(item_->get_Size(&size_)) || size_.Width <= 0 || size_.Height <= 0) {
            if (hwnd && IsIconic(hwnd)) {
                WINDOWPLACEMENT wp{sizeof(wp)};
                if (GetWindowPlacement(hwnd, &wp)) {
                    size_.Width = std::max<INT32>(16, wp.rcNormalPosition.right - wp.rcNormalPosition.left);
                    size_.Height = std::max<INT32>(16, wp.rcNormalPosition.bottom - wp.rcNormalPosition.top);
                }
            }
            if (size_.Width <= 0 || size_.Height <= 0) {
                std::fprintf(stderr, "[WGC] size %dx%d\n", size_.Width, size_.Height);
                return false;
            }
        }

        HSTRING hPoolClass = nullptr;
        const wchar_t* poolName = RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool;
        if (FAILED(WindowsCreateString(poolName, static_cast<UINT32>(wcslen(poolName)), &hPoolClass))) return false;
        ComPtr<WGC::IDirect3D11CaptureFramePoolStatics2> poolStatics;
        hr = RoGetActivationFactory(hPoolClass, IID_PPV_ARGS(&poolStatics));
        WindowsDeleteString(hPoolClass);
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] poolStatics hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        hr = poolStatics->CreateFreeThreaded(
            d3dDevice_.Get(),
            pixelFormat(),
            3,
            size_,
            &pool_);
        if ((FAILED(hr) || !pool_) && useHdrFp16_) {
            useHdrFp16_ = false;
            hr = poolStatics->CreateFreeThreaded(
                d3dDevice_.Get(),
                pixelFormat(),
                3,
                size_,
                &pool_);
        }
        if (FAILED(hr) || !pool_) { std::fprintf(stderr, "[WGC] CreateFreeThreaded hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }

        class WgcFrameHandler final
            : public ABI::Windows::Foundation::ITypedEventHandler<WGC::Direct3D11CaptureFramePool*, IInspectable*> {
        public:
            explicit WgcFrameHandler(HANDLE ev) : ev_(ev) {}
            ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
            ULONG STDMETHODCALLTYPE Release() override {
                const ULONG v = --refs_;
                if (!v) delete this;
                return v;
            }
            HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
                if (!ppv) return E_POINTER;
                if (riid == IID_IUnknown ||
                    riid == __uuidof(ABI::Windows::Foundation::ITypedEventHandler<WGC::Direct3D11CaptureFramePool*, IInspectable*>) ||
                    riid == IID_IAgileObject) {
                    *ppv = static_cast<ABI::Windows::Foundation::ITypedEventHandler<WGC::Direct3D11CaptureFramePool*, IInspectable*>*>(this);
                    AddRef();
                    return S_OK;
                }
                *ppv = nullptr;
                return E_NOINTERFACE;
            }
            HRESULT STDMETHODCALLTYPE Invoke(WGC::IDirect3D11CaptureFramePool*, IInspectable*) override {
                SetEvent(ev_);
                return S_OK;
            }
        private:
            std::atomic<ULONG> refs_{1};
            HANDLE ev_;
        };
        auto* handler = new WgcFrameHandler(frameEvent_);
        hr = pool_->add_FrameArrived(handler, &token_);
        handler->Release();
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] add_FrameArrived hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        hr = pool_->CreateCaptureSession(item_.Get(), &session_);
        if (FAILED(hr) || !session_) { std::fprintf(stderr, "[WGC] CreateCaptureSession hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        {
            static std::once_flag borderAccessFlag;
            std::call_once(borderAccessFlag, [] {
                HSTRING hAccessClass = nullptr;
                const wchar_t* accessName = RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureAccess;
                if (SUCCEEDED(WindowsCreateString(accessName, static_cast<UINT32>(wcslen(accessName)), &hAccessClass))) {
                    ComPtr<WGC::IGraphicsCaptureAccessStatics> accessStatics;
                    if (SUCCEEDED(RoGetActivationFactory(hAccessClass, IID_PPV_ARGS(&accessStatics))) && accessStatics) {
                        ComPtr<ABI::Windows::Foundation::IAsyncOperation<ABI::Windows::Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus>> op;
                        if (SUCCEEDED(accessStatics->RequestAccessAsync(WGC::GraphicsCaptureAccessKind_Borderless, &op)) && op) {
                            ComPtr<IAsyncInfo> info;
                            if (SUCCEEDED(op.As(&info)) && info) {
                                AsyncStatus st = AsyncStatus::Started;
                                for (int i = 0; i < 50 && SUCCEEDED(info->get_Status(&st)) && st == AsyncStatus::Started; ++i) {
                                    Sleep(2);
                                }
                            }
                        }
                    }
                    WindowsDeleteString(hAccessClass);
                }
            });
            ComPtr<WGC::IGraphicsCaptureSession3> session3;
            if (SUCCEEDED(session_.As(&session3)) && session3) {
                session3->put_IsBorderRequired(FALSE);
            }
            // Match Sunshine's MinUpdateInterval(4ms) via IGraphicsCaptureSession5 (Win11 24H2+ / SDK-independent).
            struct __declspec(uuid("67C0EA62-1F85-5061-925A-239BE0AC09CB")) IGraphicsCaptureSession5Compat : IInspectable {
                virtual HRESULT STDMETHODCALLTYPE get_MinUpdateInterval(ABI::Windows::Foundation::TimeSpan* value) = 0;
                virtual HRESULT STDMETHODCALLTYPE put_MinUpdateInterval(ABI::Windows::Foundation::TimeSpan value) = 0;
            };
            ComPtr<IGraphicsCaptureSession5Compat> session5;
            if (SUCCEEDED(session_.As(&session5)) && session5) {
                ABI::Windows::Foundation::TimeSpan ts{40000}; // 4ms in 100ns units (250Hz cap)
                session5->put_MinUpdateInterval(ts);
            }
        }
        hr = session_->StartCapture();
        if (FAILED(hr)) { std::fprintf(stderr, "[WGC] StartCapture hr=0x%08lX\n", static_cast<unsigned long>(hr)); return false; }
        return true;
    }

    void setHdrMode(bool useHdr, float) override {
        if (useHdr == useHdrFp16_ || !pool_ || !d3dDevice_ || size_.Width <= 0 || size_.Height <= 0) return;
        const auto nextFmt = useHdr
            ? WGD::DirectXPixelFormat_R16G16B16A16Float
            : WGD::DirectXPixelFormat_B8G8R8A8UIntNormalized;
        if (SUCCEEDED(pool_->Recreate(d3dDevice_.Get(), nextFmt, 3, size_))) {
            useHdrFp16_ = useHdr;
        }
    }

    CaptureStatus acquire(ComPtr<ID3D11Texture2D>& outTex, uint32_t& outW, uint32_t& outH, int timeoutMs) override {
        ComPtr<WGC::IDirect3D11CaptureFrame> frame;
        HRESULT hr = pool_->TryGetNextFrame(&frame);
        if (FAILED(hr) || !frame) {
            if (WaitForSingleObject(frameEvent_, static_cast<DWORD>(timeoutMs)) != WAIT_OBJECT_0)
                return CaptureStatus::timeout;
            hr = pool_->TryGetNextFrame(&frame);
            if (FAILED(hr) || !frame) return CaptureStatus::timeout;
        }
        // Drain to latest frame for lowest latency
        for (;;) {
            ComPtr<WGC::IDirect3D11CaptureFrame> newer;
            if (FAILED(pool_->TryGetNextFrame(&newer)) || !newer) break;
            frame = std::move(newer);
        }
        ABI::Windows::Graphics::SizeInt32 contentSize{};
        if (SUCCEEDED(frame->get_ContentSize(&contentSize)) &&
            contentSize.Width > 0 && contentSize.Height > 0 &&
            (contentSize.Width != size_.Width || contentSize.Height != size_.Height)) {
            size_ = contentSize;
            pool_->Recreate(d3dDevice_.Get(), pixelFormat(), 3, size_);
        }
        ComPtr<WGD3D::IDirect3DSurface> surface;
        ComPtr<Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
        ComPtr<ID3D11Texture2D> tex;
        if (FAILED(frame->get_Surface(&surface)) || !surface ||
            FAILED(surface.As(&access)) ||
            FAILED(access->GetInterface(IID_PPV_ARGS(&tex))) || !tex) {
            return CaptureStatus::error;
        }
        D3D11_TEXTURE2D_DESC desc{};
        tex->GetDesc(&desc);
        currentFrame_ = std::move(frame);
        outTex = std::move(tex);
        outW = std::min<uint32_t>(desc.Width, static_cast<uint32_t>(size_.Width));
        outH = std::min<uint32_t>(desc.Height, static_cast<uint32_t>(size_.Height));
        return CaptureStatus::ok;
    }

    void releaseFrame() override {
        currentFrame_.Reset();
    }

    const char* backendName() const override { return "wgc"; }

private:
    WGD::DirectXPixelFormat pixelFormat() const {
        return useHdrFp16_
            ? WGD::DirectXPixelFormat_R16G16B16A16Float
            : WGD::DirectXPixelFormat_B8G8R8A8UIntNormalized;
    }

    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> ctx_;
    ComPtr<WGD3D::IDirect3DDevice> d3dDevice_;
    ComPtr<WGC::IGraphicsCaptureItem> item_;
    ComPtr<WGC::IDirect3D11CaptureFramePool> pool_;
    ComPtr<WGC::IGraphicsCaptureSession> session_;
    ComPtr<WGC::IDirect3D11CaptureFrame> currentFrame_;
    ABI::Windows::Graphics::SizeInt32 size_{};
    EventRegistrationToken token_{};
    HANDLE frameEvent_ = nullptr;
    bool useHdrFp16_ = false;
};

} // namespace screensh_direct
