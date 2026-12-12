#pragma once
// Capture interface and DXGI Desktop Duplication capture.
#include "prelude.hpp"

namespace screensh_direct {

// --- Capture interface ---
enum class CaptureStatus { ok, timeout, hdrFallback, error };

class CaptureSource {
public:
    virtual ~CaptureSource() = default;
    virtual CaptureStatus acquire(ComPtr<ID3D11Texture2D>& outTex, uint32_t& outW, uint32_t& outH, int timeoutMs) = 0;
    virtual void releaseFrame() {}
    virtual void setHdrMode(bool /*useHdr*/, float /*sdrWhiteScale*/) {}
    virtual const char* backendName() const = 0;
};

// --- DXGI Desktop Duplication Capture ---
class DxgiCapture : public CaptureSource {
public:
    DxgiCapture(ComPtr<ID3D11Device> device, ComPtr<ID3D11DeviceContext> ctx, ComPtr<IDXGIOutput1> output)
        : device_(std::move(device)), ctx_(std::move(ctx)), output_(std::move(output)) {}

    bool init(bool& isHdr) {
        isHdr = false;
        ComPtr<IDXGIOutput6> out6;
        if (SUCCEEDED(output_.As(&out6))) {
            DXGI_OUTPUT_DESC1 desc1{};
            if (SUCCEEDED(out6->GetDesc1(&desc1)) &&
                desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020) {
                isHdr = true;
            }
        }
        isHdr_ = isHdr;
        const HRESULT hr = createDuplication();
        if (FAILED(hr)) std::fprintf(stderr, "[NativePub] DuplicateOutput hr=0x%08lX\n", static_cast<unsigned long>(hr));
        return SUCCEEDED(hr);
    }

    void setHdrMode(bool useHdr, float sdrWhiteScale) override {
        sdrWhiteScale_ = std::clamp(sdrWhiteScale, 1.0f, 10.0f);
        if (useHdr != isHdr_) {
            isHdr_ = useHdr;
            dupl_.Reset();
            acquired_ = false;
        }
    }

    CaptureStatus acquire(ComPtr<ID3D11Texture2D>& outTex, uint32_t& outW, uint32_t& outH, int timeoutMs) override {
        if (!dupl_) {
            if (FAILED(createDuplication())) return CaptureStatus::error;
        }
        DXGI_OUTDUPL_FRAME_INFO info{};
        ComPtr<IDXGIResource> res;
        HRESULT hr = dupl_->AcquireNextFrame(static_cast<UINT>(timeoutMs), &info, &res);
        if (hr == DXGI_ERROR_WAIT_TIMEOUT) return CaptureStatus::timeout;
        if (hr == DXGI_ERROR_ACCESS_LOST) {
            dupl_.Reset();
            return CaptureStatus::timeout;
        }
        if (FAILED(hr) || !res) return CaptureStatus::error;
        acquired_ = true;
        ComPtr<ID3D11Texture2D> tex;
        if (FAILED(res.As(&tex))) { releaseFrame(); return CaptureStatus::error; }
        D3D11_TEXTURE2D_DESC desc{};
        tex->GetDesc(&desc);
        if (info.LastMouseUpdateTime.QuadPart != 0) {
            pointerVisible_ = (info.PointerPosition.Visible != FALSE);
            pointerPos_ = info.PointerPosition.Position;
        }
        if (info.PointerShapeBufferSize > 0) {
            pointerShapeBuf_.resize(info.PointerShapeBufferSize);
            UINT reqSize = 0;
            if (SUCCEEDED(dupl_->GetFramePointerShape(info.PointerShapeBufferSize,
                    pointerShapeBuf_.data(), &reqSize, &pointerShapeInfo_))) {
                hasPointerShape_ = true;
                cursorShapeDirty_ = true;
            }
        }
        outTex = std::move(tex);
        outW = desc.Width;
        outH = desc.Height;
        if (pointerVisible_ && hasPointerShape_ &&
            (desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)) {
            composePointer(outTex, desc);
        }
        return CaptureStatus::ok;
    }

    void releaseFrame() override {
        if (acquired_ && dupl_) dupl_->ReleaseFrame();
        acquired_ = false;
    }

    const char* backendName() const override { return "dxgi"; }

private:
    bool ensureCursorPipeline() {
        if (cursorPipelineReady_) return true;
        static constexpr const char* kCursorVs = R"(
struct VSOut { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
VSOut main(uint id : SV_VertexID) {
    VSOut o;
    float2 uv = float2((id << 1) & 2, id & 2);
    o.uv = uv;
    o.pos = float4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
    return o;
})";
        static constexpr const char* kCursorPs = R"(
cbuffer CursorParams : register(b0) {
    float cursorScale;
    float isLinear;
    float2 pad;
};
Texture2D cursorTex : register(t0);
SamplerState samp : register(s0);
float3 srgbToLinear(float3 c) {
    float3 lo = c / 12.92;
    float3 hi = pow(max((c + 0.055) / 1.055, 0.0), 2.4);
    return lerp(lo, hi, step(0.04045, c));
}
float4 main(float4 pos : SV_Position, float2 uv : TEXCOORD0) : SV_Target {
    float4 c = cursorTex.Sample(samp, uv);
    if (isLinear > 0.5) {
        c.rgb = srgbToLinear(saturate(c.rgb)) * cursorScale;
    }
    return c;
})";
        ComPtr<ID3DBlob> vsBlob, psBlob;
        if (FAILED(D3DCompile(kCursorVs, std::strlen(kCursorVs), nullptr, nullptr, nullptr,
                              "main", "vs_4_0", 0, 0, &vsBlob, nullptr))) return false;
        if (FAILED(D3DCompile(kCursorPs, std::strlen(kCursorPs), nullptr, nullptr, nullptr,
                              "main", "ps_4_0", 0, 0, &psBlob, nullptr))) return false;
        if (FAILED(device_->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &cursorVs_))) return false;
        if (FAILED(device_->CreatePixelShader(psBlob->GetBufferPointer(), psBlob->GetBufferSize(), nullptr, &cursorPs_))) return false;

        D3D11_BUFFER_DESC cbDesc{};
        cbDesc.ByteWidth = 16;
        cbDesc.Usage = D3D11_USAGE_DEFAULT;
        cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        if (FAILED(device_->CreateBuffer(&cbDesc, nullptr, &cursorCb_))) return false;

        D3D11_SAMPLER_DESC sampDesc{};
        sampDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
        sampDesc.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampDesc.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampDesc.MaxLOD = D3D11_FLOAT32_MAX;
        if (FAILED(device_->CreateSamplerState(&sampDesc, &cursorSampler_))) return false;

        D3D11_BLEND_DESC alphaDesc{};
        alphaDesc.RenderTarget[0].BlendEnable = TRUE;
        alphaDesc.RenderTarget[0].SrcBlend = D3D11_BLEND_SRC_ALPHA;
        alphaDesc.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
        alphaDesc.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
        alphaDesc.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
        alphaDesc.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
        alphaDesc.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        alphaDesc.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        if (FAILED(device_->CreateBlendState(&alphaDesc, &blendAlpha_))) return false;

        D3D11_BLEND_DESC invertDesc{};
        invertDesc.RenderTarget[0].BlendEnable = TRUE;
        invertDesc.RenderTarget[0].SrcBlend = D3D11_BLEND_INV_DEST_COLOR;
        invertDesc.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_COLOR;
        invertDesc.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
        invertDesc.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ZERO;
        invertDesc.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_ONE;
        invertDesc.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        invertDesc.RenderTarget[0].RenderTargetWriteMask =
            D3D11_COLOR_WRITE_ENABLE_RED | D3D11_COLOR_WRITE_ENABLE_GREEN | D3D11_COLOR_WRITE_ENABLE_BLUE;
        if (FAILED(device_->CreateBlendState(&invertDesc, &blendInvert_))) return false;

        D3D11_RASTERIZER_DESC rastDesc{};
        rastDesc.FillMode = D3D11_FILL_SOLID;
        rastDesc.CullMode = D3D11_CULL_NONE;
        rastDesc.ScissorEnable = TRUE;
        rastDesc.DepthClipEnable = TRUE;
        if (FAILED(device_->CreateRasterizerState(&rastDesc, &cursorRast_))) return false;

        cursorPipelineReady_ = true;
        return true;
    }

    bool updateCursorTextures(UINT ptrW, UINT ptrH) {
        if (!cursorShapeDirty_) return true;
        cursorShapeDirty_ = false;
        const size_t pxCount = static_cast<size_t>(ptrW) * ptrH;
        std::vector<uint32_t> alphaBuf(pxCount, 0);
        std::vector<uint32_t> invertBuf(pxCount, 0);
        bool hasAlpha = false;
        bool hasInvert = false;
        const UINT pitch = pointerShapeInfo_.Pitch;

        for (UINT sy = 0; sy < ptrH; ++sy) {
            for (UINT sx = 0; sx < ptrW; ++sx) {
                const size_t outIdx = static_cast<size_t>(sy) * ptrW + sx;
                if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
                    const size_t idx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx) * 4;
                    if (idx + 4 > pointerShapeBuf_.size()) continue;
                    uint32_t sp = 0;
                    std::memcpy(&sp, pointerShapeBuf_.data() + idx, 4);
                    if ((sp >> 24) != 0) {
                        alphaBuf[outIdx] = sp;
                        hasAlpha = true;
                    }
                } else if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
                    const size_t idx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx) * 4;
                    if (idx + 4 > pointerShapeBuf_.size()) continue;
                    uint32_t sp = 0;
                    std::memcpy(&sp, pointerShapeBuf_.data() + idx, 4);
                    if ((sp >> 24) != 0) {
                        invertBuf[outIdx] = sp | 0xFF000000u;
                        hasInvert = true;
                    } else {
                        alphaBuf[outIdx] = sp | 0xFF000000u;
                        hasAlpha = true;
                    }
                } else if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
                    const size_t andIdx = static_cast<size_t>(sy) * pitch + static_cast<size_t>(sx / 8);
                    const size_t xorIdx = static_cast<size_t>(sy + ptrH) * pitch + static_cast<size_t>(sx / 8);
                    if (xorIdx >= pointerShapeBuf_.size()) continue;
                    const uint8_t bit = static_cast<uint8_t>(0x80 >> (sx & 7));
                    const bool andBit = (pointerShapeBuf_[andIdx] & bit) != 0;
                    const bool xorBit = (pointerShapeBuf_[xorIdx] & bit) != 0;
                    if (andBit && !xorBit) continue;
                    if (andBit && xorBit) {
                        invertBuf[outIdx] = 0xFFFFFFFFu;
                        hasInvert = true;
                    } else if (!andBit && xorBit) {
                        alphaBuf[outIdx] = 0xFFFFFFFFu;
                        hasAlpha = true;
                    } else {
                        alphaBuf[outIdx] = 0xFF000000u;
                        hasAlpha = true;
                    }
                }
            }
        }

        cursorHasAlpha_ = hasAlpha;
        cursorHasInvert_ = hasInvert;
        if (!hasAlpha && !hasInvert) return true;

        auto ensureTex = [&](ComPtr<ID3D11Texture2D>& tex, ComPtr<ID3D11ShaderResourceView>& srv,
                             const std::vector<uint32_t>& data, bool needed) -> bool {
            if (!needed) return true;
            if (!tex || cursorTexW_ != ptrW || cursorTexH_ != ptrH) {
                tex.Reset();
                srv.Reset();
                D3D11_TEXTURE2D_DESC tdesc{};
                tdesc.Width = ptrW;
                tdesc.Height = ptrH;
                tdesc.MipLevels = 1;
                tdesc.ArraySize = 1;
                tdesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                tdesc.SampleDesc.Count = 1;
                tdesc.Usage = D3D11_USAGE_DEFAULT;
                tdesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                if (FAILED(device_->CreateTexture2D(&tdesc, nullptr, &tex))) return false;
                if (FAILED(device_->CreateShaderResourceView(tex.Get(), nullptr, &srv))) return false;
            }
            ctx_->UpdateSubresource(tex.Get(), 0, nullptr, data.data(), ptrW * 4, 0);
            return true;
        };

        if (!ensureTex(cursorAlphaTex_, cursorAlphaSrv_, alphaBuf, hasAlpha)) return false;
        if (!ensureTex(cursorInvertTex_, cursorInvertSrv_, invertBuf, hasInvert)) return false;
        cursorTexW_ = ptrW;
        cursorTexH_ = ptrH;
        return true;
    }

    void composePointer(ComPtr<ID3D11Texture2D>& frameTex, const D3D11_TEXTURE2D_DESC& desc) {
        const LONG ptrW = static_cast<LONG>(pointerShapeInfo_.Width);
        const LONG ptrH = pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME
            ? static_cast<LONG>(pointerShapeInfo_.Height / 2)
            : static_cast<LONG>(pointerShapeInfo_.Height);
        if (ptrW <= 0 || ptrH <= 0) return;
        const LONG x0 = std::max<LONG>(0, pointerPos_.x);
        const LONG y0 = std::max<LONG>(0, pointerPos_.y);
        const LONG x1 = std::min<LONG>(static_cast<LONG>(desc.Width), pointerPos_.x + ptrW);
        const LONG y1 = std::min<LONG>(static_cast<LONG>(desc.Height), pointerPos_.y + ptrH);
        if (x1 <= x0 || y1 <= y0) return;

        if (!ensureCursorPipeline()) return;
        if (!updateCursorTextures(static_cast<UINT>(ptrW), static_cast<UINT>(ptrH))) return;
        if (!cursorHasAlpha_ && !cursorHasInvert_) return;

        if (!composedTex_ || composedW_ != desc.Width || composedH_ != desc.Height || composedFormat_ != desc.Format) {
            D3D11_TEXTURE2D_DESC cdesc = desc;
            cdesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            cdesc.MiscFlags = 0;
            cdesc.Usage = D3D11_USAGE_DEFAULT;
            cdesc.CPUAccessFlags = 0;
            composedTex_.Reset();
            composedRtv_.Reset();
            if (FAILED(device_->CreateTexture2D(&cdesc, nullptr, &composedTex_))) return;
            if (FAILED(device_->CreateRenderTargetView(composedTex_.Get(), nullptr, &composedRtv_))) {
                composedTex_.Reset();
                return;
            }
            composedW_ = desc.Width;
            composedH_ = desc.Height;
            composedFormat_ = desc.Format;
        }

        struct CursorParams {
            float cursorScale;
            float isLinear;
            float pad0;
            float pad1;
        };
        const bool isFp16 = (desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT);
        const CursorParams cparams{isFp16 ? sdrWhiteScale_ : 1.0f, isFp16 ? 1.0f : 0.0f, 0.0f, 0.0f};
        ctx_->UpdateSubresource(cursorCb_.Get(), 0, nullptr, &cparams, 0, 0);

        ctx_->CopyResource(composedTex_.Get(), frameTex.Get());

        ID3D11RenderTargetView* rtv = composedRtv_.Get();
        ctx_->OMSetRenderTargets(1, &rtv, nullptr);
        D3D11_VIEWPORT vp{
            static_cast<float>(pointerPos_.x), static_cast<float>(pointerPos_.y),
            static_cast<float>(ptrW), static_cast<float>(ptrH), 0.0f, 1.0f
        };
        ctx_->RSSetViewports(1, &vp);
        D3D11_RECT scissor{x0, y0, x1, y1};
        ctx_->RSSetScissorRects(1, &scissor);
        ctx_->RSSetState(cursorRast_.Get());
        ctx_->IASetInputLayout(nullptr);
        ctx_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx_->VSSetShader(cursorVs_.Get(), nullptr, 0);
        ctx_->PSSetShader(cursorPs_.Get(), nullptr, 0);
        ID3D11Buffer* ccb = cursorCb_.Get();
        ctx_->PSSetConstantBuffers(0, 1, &ccb);
        ID3D11SamplerState* samp = cursorSampler_.Get();
        ctx_->PSSetSamplers(0, 1, &samp);

        if (cursorHasAlpha_ && cursorAlphaSrv_) {
            ID3D11ShaderResourceView* srv = cursorAlphaSrv_.Get();
            ctx_->PSSetShaderResources(0, 1, &srv);
            ctx_->OMSetBlendState(blendAlpha_.Get(), nullptr, 0xFFFFFFFFu);
            ctx_->Draw(3, 0);
        }
        if (cursorHasInvert_ && cursorInvertSrv_) {
            ID3D11ShaderResourceView* srv = cursorInvertSrv_.Get();
            ctx_->PSSetShaderResources(0, 1, &srv);
            ctx_->OMSetBlendState(blendInvert_.Get(), nullptr, 0x00FFFFFFu);
            ctx_->Draw(3, 0);
        }

        ID3D11ShaderResourceView* nullSrv = nullptr;
        ID3D11RenderTargetView* nullRtv = nullptr;
        ctx_->PSSetShaderResources(0, 1, &nullSrv);
        ctx_->OMSetRenderTargets(1, &nullRtv, nullptr);
        ctx_->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFFu);
        ctx_->RSSetState(nullptr);
        frameTex = composedTex_;
    }

    HRESULT createDuplication() {
        if (isHdr_) {
            ComPtr<IDXGIOutput5> out5;
            if (SUCCEEDED(output_.As(&out5)) && out5) {
                const DXGI_FORMAT formats[] = {
                    DXGI_FORMAT_R16G16B16A16_FLOAT,
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                };
                if (SUCCEEDED(out5->DuplicateOutput1(device_.Get(), 0, 2, formats, &dupl_))) {
                    return S_OK;
                }
            }
        }
        return output_->DuplicateOutput(device_.Get(), &dupl_);
    }

    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> ctx_;
    ComPtr<IDXGIOutput1> output_;
    ComPtr<IDXGIOutputDuplication> dupl_;
    bool isHdr_ = false;
    float sdrWhiteScale_ = 1.0f;
    bool acquired_ = false;
    std::vector<uint8_t> pointerShapeBuf_;
    DXGI_OUTDUPL_POINTER_SHAPE_INFO pointerShapeInfo_{};
    POINT pointerPos_{};
    bool pointerVisible_ = false;
    bool hasPointerShape_ = false;
    bool cursorShapeDirty_ = false;
    bool cursorPipelineReady_ = false;
    bool cursorHasAlpha_ = false;
    bool cursorHasInvert_ = false;
    ComPtr<ID3D11Texture2D> composedTex_;
    ComPtr<ID3D11RenderTargetView> composedRtv_;
    ComPtr<ID3D11VertexShader> cursorVs_;
    ComPtr<ID3D11PixelShader> cursorPs_;
    ComPtr<ID3D11Buffer> cursorCb_;
    ComPtr<ID3D11SamplerState> cursorSampler_;
    ComPtr<ID3D11BlendState> blendAlpha_;
    ComPtr<ID3D11BlendState> blendInvert_;
    ComPtr<ID3D11RasterizerState> cursorRast_;
    ComPtr<ID3D11Texture2D> cursorAlphaTex_;
    ComPtr<ID3D11ShaderResourceView> cursorAlphaSrv_;
    ComPtr<ID3D11Texture2D> cursorInvertTex_;
    ComPtr<ID3D11ShaderResourceView> cursorInvertSrv_;
    UINT composedW_ = 0, composedH_ = 0;
    DXGI_FORMAT composedFormat_ = DXGI_FORMAT_UNKNOWN;
    UINT cursorTexW_ = 0, cursorTexH_ = 0;
};

} // namespace screensh_direct
