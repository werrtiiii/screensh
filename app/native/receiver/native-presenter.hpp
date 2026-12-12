#pragma once
#include "direct-decoder.hpp"

#ifdef SCREENSH_WEBRTC_RECEIVER
class NativeD3d11Presenter {
public:
    ~NativeD3d11Presenter() { close(); }

    bool init(HWND hwnd, uint32_t width, uint32_t height) {
        close();
        width_ = width > 0 ? width : 640;
        height_ = height > 0 ? height : 360;
        if (!hwnd) {
            hwnd = createHiddenWindow(width_, height_);
            if (!hwnd) return false;
            ownsWindow_ = true;
        }
        hwnd_ = hwnd;

        const D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        const UINT createFlags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, createFlags,
            levels, 2, D3D11_SDK_VERSION, &device_, nullptr, &context_);
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                levels, 2, D3D11_SDK_VERSION, &device_, nullptr, &context_);
        }
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                levels, 2, D3D11_SDK_VERSION, &device_, nullptr, &context_);
        }
        if (FAILED(hr) || !device_ || !context_) {
            close();
            return false;
        }

        IDXGIDevice* dxgiDevice = nullptr;
        IDXGIAdapter* adapter = nullptr;
        IDXGIFactory2* factory = nullptr;
        if (FAILED(device_->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgiDevice))) ||
            FAILED(dxgiDevice->GetAdapter(&adapter)) ||
            FAILED(adapter->GetParent(__uuidof(IDXGIFactory2), reinterpret_cast<void**>(&factory)))) {
            if (factory) factory->Release();
            if (adapter) adapter->Release();
            if (dxgiDevice) dxgiDevice->Release();
            close();
            return false;
        }
        adapter->Release();
        dxgiDevice->Release();

        IDXGIFactory5* factory5 = nullptr;
        if (SUCCEEDED(factory->QueryInterface(__uuidof(IDXGIFactory5), reinterpret_cast<void**>(&factory5))) && factory5) {
            BOOL allowTearing = FALSE;
            if (SUCCEEDED(factory5->CheckFeatureSupport(
                    DXGI_FEATURE_PRESENT_ALLOW_TEARING, &allowTearing, sizeof(allowTearing)))) {
                tearingSupported_ = (allowTearing == TRUE);
            }
            factory5->Release();
        }

        DXGI_SWAP_CHAIN_DESC1 scDesc{};
        scDesc.Width = width_;
        scDesc.Height = height_;
        scDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        scDesc.SampleDesc.Count = 1;
        scDesc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        scDesc.BufferCount = 5;
        scDesc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        scDesc.Scaling = DXGI_SCALING_STRETCH;
        scDesc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        scDesc.Flags = tearingSupported_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0;

        hr = factory->CreateSwapChainForHwnd(device_, hwnd_, &scDesc, nullptr, nullptr, &swapChain_);
        factory->MakeWindowAssociation(hwnd_, DXGI_MWA_NO_ALT_ENTER);
        factory->Release();
        if (FAILED(hr) || !swapChain_) {
            close();
            return false;
        }

        if (FAILED(device_->QueryInterface(__uuidof(ID3D11VideoDevice), reinterpret_cast<void**>(&videoDevice_))) ||
            FAILED(context_->QueryInterface(__uuidof(ID3D11VideoContext), reinterpret_cast<void**>(&videoContext_)))) {
            close();
            return false;
        }
        return true;
    }

    bool presentFrame(AVFrame* frame, bool allowTearing) {
        if (!device_ || !context_ || !swapChain_ || !videoDevice_ || !videoContext_ || !frame) return false;
        if (frame->width <= 0 || frame->height <= 0) return false;
        const uint32_t inW = static_cast<uint32_t>(frame->width);
        const uint32_t inH = static_cast<uint32_t>(frame->height);
        if (!ensureVideoProcessor(inW, inH)) return false;

        ID3D11Texture2D* inputTex = nullptr;
        UINT inputSubresource = 0;
        AVFrame* transferred = nullptr;
        const AVFrame* cpuFrame = nullptr;

        if (frame->format == AV_PIX_FMT_D3D11) {
            auto* srcTex = reinterpret_cast<ID3D11Texture2D*>(frame->data[0]);
            if (!srcTex) return false;
            ID3D11Device* srcDev = nullptr;
            srcTex->GetDevice(&srcDev);
            const bool sameDevice = (srcDev == device_);
            if (srcDev) srcDev->Release();
            if (sameDevice) {
                inputTex = srcTex;
                inputSubresource = static_cast<UINT>(reinterpret_cast<uintptr_t>(frame->data[1]));
            } else {
                transferred = av_frame_alloc();
                if (!transferred || av_hwframe_transfer_data(transferred, frame, 0) < 0) {
                    av_frame_free(&transferred);
                    return false;
                }
                cpuFrame = transferred;
            }
        } else {
            cpuFrame = frame;
        }

        if (cpuFrame) {
            if (!uploadCpuFrameToNv12(cpuFrame, inW, inH)) {
                av_frame_free(&transferred);
                return false;
            }
            inputTex = gpuNv12_;
            inputSubresource = 0;
        }

        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inViewDesc{};
        inViewDesc.FourCC = 0;
        inViewDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        inViewDesc.Texture2D.MipSlice = 0;
        inViewDesc.Texture2D.ArraySlice = inputSubresource;
        ID3D11VideoProcessorInputView* inputView = nullptr;
        HRESULT hr = videoDevice_->CreateVideoProcessorInputView(
            inputTex, videoEnumerator_, &inViewDesc, &inputView);
        if (FAILED(hr) || !inputView) {
            av_frame_free(&transferred);
            return false;
        }

        ID3D11Texture2D* backBuffer = nullptr;
        hr = swapChain_->GetBuffer(0, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&backBuffer));
        if (FAILED(hr) || !backBuffer) {
            inputView->Release();
            av_frame_free(&transferred);
            return false;
        }

        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outViewDesc{};
        outViewDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
        outViewDesc.Texture2D.MipSlice = 0;
        ID3D11VideoProcessorOutputView* outputView = nullptr;
        hr = videoDevice_->CreateVideoProcessorOutputView(
            backBuffer, videoEnumerator_, &outViewDesc, &outputView);
        if (FAILED(hr) || !outputView) {
            backBuffer->Release();
            inputView->Release();
            av_frame_free(&transferred);
            return false;
        }

        const RECT srcRect{0, 0, static_cast<LONG>(inW), static_cast<LONG>(inH)};
        const RECT dstRect{0, 0, static_cast<LONG>(width_), static_cast<LONG>(height_)};
        videoContext_->VideoProcessorSetStreamFrameFormat(
            videoProcessor_, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        videoContext_->VideoProcessorSetStreamSourceRect(videoProcessor_, 0, TRUE, &srcRect);
        videoContext_->VideoProcessorSetStreamDestRect(videoProcessor_, 0, TRUE, &dstRect);
        videoContext_->VideoProcessorSetOutputTargetRect(videoProcessor_, TRUE, &dstRect);

        D3D11_VIDEO_PROCESSOR_COLOR_SPACE inCs{};
        inCs.Nominal_Range = (frame->color_range == AVCOL_RANGE_JPEG || frame->format == AV_PIX_FMT_YUVJ420P)
            ? D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255
            : D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
        inCs.YCbCr_Matrix = (frame->colorspace == AVCOL_SPC_BT709 ||
            (frame->colorspace == AVCOL_SPC_UNSPECIFIED && frame->height >= 720)) ? 1 : 0;
        videoContext_->VideoProcessorSetStreamColorSpace(videoProcessor_, 0, &inCs);

        D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs{};
        outCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
        videoContext_->VideoProcessorSetOutputColorSpace(videoProcessor_, &outCs);

        D3D11_VIDEO_PROCESSOR_STREAM stream{};
        stream.Enable = TRUE;
        stream.pInputSurface = inputView;
        hr = videoContext_->VideoProcessorBlt(videoProcessor_, outputView, 0, 1, &stream);

        outputView->Release();
        backBuffer->Release();
        inputView->Release();
        av_frame_free(&transferred);
        if (FAILED(hr)) return false;

        const UINT syncInterval = allowTearing ? 0 : 1;
        const UINT presentFlags = (allowTearing && tearingSupported_) ? DXGI_PRESENT_ALLOW_TEARING : 0;
        hr = swapChain_->Present(syncInterval, presentFlags);
        if (FAILED(hr)) return false;
        ++presentedCount_;
        return true;
    }

    bool resize(uint32_t width, uint32_t height) {
        if (!swapChain_ || width == 0 || height == 0) return false;
        if (width == width_ && height == height_) return true;
        width_ = width;
        height_ = height;
        releaseProcessor();
        const UINT flags = tearingSupported_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0;
        return SUCCEEDED(swapChain_->ResizeBuffers(0, width_, height_, DXGI_FORMAT_UNKNOWN, flags));
    }

    void close() {
        releaseProcessor();
        if (videoContext_) { videoContext_->Release(); videoContext_ = nullptr; }
        if (videoDevice_) { videoDevice_->Release(); videoDevice_ = nullptr; }
        if (swapChain_) { swapChain_->Release(); swapChain_ = nullptr; }
        if (context_) { context_->Release(); context_ = nullptr; }
        if (device_) { device_->Release(); device_ = nullptr; }
        if (ownsWindow_ && hwnd_) { DestroyWindow(hwnd_); }
        hwnd_ = nullptr;
        ownsWindow_ = false;
        width_ = height_ = 0;
        tearingSupported_ = false;
        presentedCount_ = 0;
    }

    bool isTearingSupported() const { return tearingSupported_; }
    uint64_t presentedCount() const { return presentedCount_; }

private:
    static HWND createHiddenWindow(uint32_t width, uint32_t height) {
        static const wchar_t* kClassName = L"ScreenShNativePresenterTest";
        static bool registered = false;
        HINSTANCE instance = GetModuleHandleW(nullptr);
        if (!registered) {
            WNDCLASSEXW wc{};
            wc.cbSize = sizeof(wc);
            wc.lpfnWndProc = DefWindowProcW;
            wc.hInstance = instance;
            wc.lpszClassName = kClassName;
            if (RegisterClassExW(&wc) || GetLastError() == ERROR_CLASS_ALREADY_EXISTS) {
                registered = true;
            }
        }
        return CreateWindowExW(0, kClassName, L"ScreenShPresenterTest", WS_POPUP,
            0, 0, static_cast<int>(width), static_cast<int>(height),
            nullptr, nullptr, instance, nullptr);
    }

    void releaseProcessor() {
        if (gpuNv12_) { gpuNv12_->Release(); gpuNv12_ = nullptr; }
        if (stagingNv12_) { stagingNv12_->Release(); stagingNv12_ = nullptr; }
        if (videoProcessor_) { videoProcessor_->Release(); videoProcessor_ = nullptr; }
        if (videoEnumerator_) { videoEnumerator_->Release(); videoEnumerator_ = nullptr; }
        procInputWidth_ = procInputHeight_ = 0;
    }

    bool ensureVideoProcessor(uint32_t inWidth, uint32_t inHeight) {
        if (videoProcessor_ && videoEnumerator_ &&
            procInputWidth_ == inWidth && procInputHeight_ == inHeight) {
            return true;
        }
        releaseProcessor();
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC contentDesc{};
        contentDesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        contentDesc.InputWidth = inWidth;
        contentDesc.InputHeight = inHeight;
        contentDesc.OutputWidth = width_;
        contentDesc.OutputHeight = height_;
        contentDesc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
        if (FAILED(videoDevice_->CreateVideoProcessorEnumerator(&contentDesc, &videoEnumerator_)) ||
            !videoEnumerator_) {
            releaseProcessor();
            return false;
        }
        if (FAILED(videoDevice_->CreateVideoProcessor(videoEnumerator_, 0, &videoProcessor_)) ||
            !videoProcessor_) {
            releaseProcessor();
            return false;
        }
        procInputWidth_ = inWidth;
        procInputHeight_ = inHeight;
        return true;
    }

    bool ensureNv12UploadTextures(uint32_t width, uint32_t height) {
        if (stagingNv12_ && gpuNv12_) return true;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_NV12;
        desc.SampleDesc.Count = 1;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        if (FAILED(device_->CreateTexture2D(&desc, nullptr, &stagingNv12_)) || !stagingNv12_) {
            return false;
        }
        desc.Usage = D3D11_USAGE_DEFAULT;
        desc.CPUAccessFlags = 0;
        desc.BindFlags = D3D11_BIND_DECODER;
        if (FAILED(device_->CreateTexture2D(&desc, nullptr, &gpuNv12_)) || !gpuNv12_) {
            desc.BindFlags = 0;
            if (FAILED(device_->CreateTexture2D(&desc, nullptr, &gpuNv12_)) || !gpuNv12_) {
                stagingNv12_->Release();
                stagingNv12_ = nullptr;
                return false;
            }
        }
        return true;
    }

    bool uploadCpuFrameToNv12(const AVFrame* frame, uint32_t width, uint32_t height) {
        const auto fmt = static_cast<AVPixelFormat>(frame->format);
        if (fmt != AV_PIX_FMT_NV12 && fmt != AV_PIX_FMT_YUV420P && fmt != AV_PIX_FMT_YUVJ420P) {
            return false;
        }
        if (!ensureNv12UploadTextures(width, height)) return false;

        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(stagingNv12_, 0, D3D11_MAP_WRITE, 0, &mapped))) return false;
        auto* dstY = static_cast<uint8_t*>(mapped.pData);
        for (uint32_t y = 0; y < height; ++y) {
            std::memcpy(dstY + y * mapped.RowPitch,
                frame->data[0] + y * frame->linesize[0], width);
        }
        auto* dstUV = dstY + height * mapped.RowPitch;
        const uint32_t chromaH = height / 2;
        const uint32_t chromaW = width / 2;
        if (fmt == AV_PIX_FMT_NV12) {
            for (uint32_t y = 0; y < chromaH; ++y) {
                std::memcpy(dstUV + y * mapped.RowPitch,
                    frame->data[1] + y * frame->linesize[1], width);
            }
        } else {
            for (uint32_t y = 0; y < chromaH; ++y) {
                const uint8_t* srcU = frame->data[1] + y * frame->linesize[1];
                const uint8_t* srcV = frame->data[2] + y * frame->linesize[2];
                uint8_t* row = dstUV + y * mapped.RowPitch;
                for (uint32_t x = 0; x < chromaW; ++x) {
                    row[x * 2] = srcU[x];
                    row[x * 2 + 1] = srcV[x];
                }
            }
        }
        context_->Unmap(stagingNv12_, 0);
        context_->CopyResource(gpuNv12_, stagingNv12_);
        return true;
    }

    HWND hwnd_ = nullptr;
    bool ownsWindow_ = false;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    bool tearingSupported_ = false;
    uint64_t presentedCount_ = 0;
    ID3D11Device* device_ = nullptr;
    ID3D11DeviceContext* context_ = nullptr;
    IDXGISwapChain1* swapChain_ = nullptr;
    ID3D11VideoDevice* videoDevice_ = nullptr;
    ID3D11VideoContext* videoContext_ = nullptr;
    ID3D11VideoProcessorEnumerator* videoEnumerator_ = nullptr;
    ID3D11VideoProcessor* videoProcessor_ = nullptr;
    uint32_t procInputWidth_ = 0;
    uint32_t procInputHeight_ = 0;
    ID3D11Texture2D* stagingNv12_ = nullptr;
    ID3D11Texture2D* gpuNv12_ = nullptr;
};
#endif
