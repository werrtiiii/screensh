#pragma once
// GPU HDR to SDR tone mapping.
#include "prelude.hpp"

namespace screensh_direct {

// --- GPU HDR -> SDR Tone Mapping (FP16 scRGB / 10-bit PQ BT.2020 -> BGRA8 sRGB) ---
class HdrToneMapper {
public:
    ID3D11Texture2D* convert(ID3D11Device* dev, ID3D11DeviceContext* ctx, ID3D11Texture2D* srcTex,
                             DXGI_FORMAT srcFormat, uint32_t w, uint32_t h, float sdrWhiteScale) {
        if (!dev || !ctx || !srcTex || !w || !h) return nullptr;
        if (srcFormat != DXGI_FORMAT_R16G16B16A16_FLOAT && srcFormat != DXGI_FORMAT_R10G10B10A2_UNORM) {
            return nullptr;
        }
        if (!ensurePipeline(dev)) return nullptr;

        D3D11_TEXTURE2D_DESC srcDesc{};
        srcTex->GetDesc(&srcDesc);
        const UINT texW = std::min<UINT>(w, srcDesc.Width);
        const UINT texH = std::min<UINT>(h, srcDesc.Height);
        if (!texW || !texH) return nullptr;

        if (!outTex_ || outW_ != texW || outH_ != texH) {
            outTex_.Reset();
            outRtv_.Reset();
            D3D11_TEXTURE2D_DESC odesc{};
            odesc.Width = texW;
            odesc.Height = texH;
            odesc.MipLevels = 1;
            odesc.ArraySize = 1;
            odesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            odesc.SampleDesc.Count = 1;
            odesc.Usage = D3D11_USAGE_DEFAULT;
            odesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            if (FAILED(dev->CreateTexture2D(&odesc, nullptr, &outTex_))) return nullptr;
            if (FAILED(dev->CreateRenderTargetView(outTex_.Get(), nullptr, &outRtv_))) {
                outTex_.Reset();
                return nullptr;
            }
            outW_ = texW;
            outH_ = texH;
        }

        ComPtr<ID3D11ShaderResourceView> srv;
        D3D11_SHADER_RESOURCE_VIEW_DESC srvDesc{};
        srvDesc.Format = srcDesc.Format;
        srvDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        srvDesc.Texture2D.MipLevels = 1;
        if (FAILED(dev->CreateShaderResourceView(srcTex, &srvDesc, &srv))) return nullptr;

        struct ToneMapParams {
            float sdrWhiteScale;
            uint32_t inputMode;
            float knee;
            float pad;
        };
        const ToneMapParams params{
            std::clamp(sdrWhiteScale, 1.0f, 10.0f),
            srcFormat == DXGI_FORMAT_R10G10B10A2_UNORM ? 1u : 0u,
            0.80f,
            0.0f
        };
        ctx->UpdateSubresource(cb_.Get(), 0, nullptr, &params, 0, 0);

        ID3D11RenderTargetView* rtv = outRtv_.Get();
        ctx->OMSetRenderTargets(1, &rtv, nullptr);
        D3D11_VIEWPORT vp{0.0f, 0.0f, static_cast<float>(texW), static_cast<float>(texH), 0.0f, 1.0f};
        ctx->RSSetViewports(1, &vp);
        ctx->RSSetState(rast_.Get());
        ctx->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFFu);
        ctx->IASetInputLayout(nullptr);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->VSSetShader(vs_.Get(), nullptr, 0);
        ctx->PSSetShader(ps_.Get(), nullptr, 0);
        ID3D11Buffer* cb = cb_.Get();
        ctx->PSSetConstantBuffers(0, 1, &cb);
        ID3D11ShaderResourceView* srvPtr = srv.Get();
        ctx->PSSetShaderResources(0, 1, &srvPtr);
        ctx->Draw(3, 0);

        ID3D11ShaderResourceView* nullSrv = nullptr;
        ID3D11RenderTargetView* nullRtv = nullptr;
        ctx->PSSetShaderResources(0, 1, &nullSrv);
        ctx->OMSetRenderTargets(1, &nullRtv, nullptr);
        ctx->RSSetState(nullptr);
        return outTex_.Get();
    }

private:
    bool ensurePipeline(ID3D11Device* dev) {
        if (ready_) return true;
        if (initAttempted_) return false;
        initAttempted_ = true;

        static constexpr const char* kVs = R"(
float4 main(uint id : SV_VertexID) : SV_Position {
    float2 uv = float2((id << 1) & 2, id & 2);
    return float4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
})";
        static constexpr const char* kPs = R"(
cbuffer Params : register(b0) {
    float sdrWhiteScale;
    uint inputMode;
    float knee;
    float pad;
};
Texture2D<float4> srcTex : register(t0);

float3 pqToNits(float3 v) {
    float m1 = 0.1593017578125;
    float m2 = 78.84375;
    float c1 = 0.8359375;
    float c2 = 18.8515625;
    float c3 = 18.6875;
    float3 p = pow(max(v, 0.0), 1.0 / m2);
    float3 num = max(p - c1, 0.0);
    float3 den = max(c2 - c3 * p, 1e-6);
    return pow(num / den, 1.0 / m1) * 10000.0;
}

float3 bt2020To709(float3 c) {
    return float3(
         1.6604910 * c.r - 0.5876411 * c.g - 0.0728499 * c.b,
        -0.1245505 * c.r + 1.1328999 * c.g - 0.0083494 * c.b,
        -0.0181508 * c.r - 0.1005789 * c.g + 1.1187297 * c.b
    );
}

float3 linearToSrgb(float3 c) {
    c = saturate(c);
    float3 lo = c * 12.92;
    float3 hi = 1.055 * pow(max(c, 0.0), 1.0 / 2.4) - 0.055;
    return lerp(lo, hi, step(0.0031308, c));
}

float4 main(float4 pos : SV_Position) : SV_Target {
    float4 texel = srcTex.Load(int3(int2(pos.xy), 0));
    float3 linearRgb;
    if (inputMode == 1) {
        float3 nits2020 = pqToNits(saturate(texel.rgb));
        float3 nits709 = max(bt2020To709(nits2020), 0.0);
        linearRgb = nits709 / (max(sdrWhiteScale, 1.0) * 80.0);
    } else {
        linearRgb = max(texel.rgb, 0.0) / max(sdrWhiteScale, 1.0);
    }
    float m = max(linearRgb.r, max(linearRgb.g, linearRgb.b));
    if (m > knee) {
        float d = m - knee;
        float s = 1.0 - knee;
        float mapped = knee + s * (d / (d + s));
        linearRgb *= (mapped / m);
    }
    return float4(linearToSrgb(linearRgb), 1.0);
})";
        ComPtr<ID3DBlob> vsBlob, psBlob;
        if (FAILED(D3DCompile(kVs, std::strlen(kVs), nullptr, nullptr, nullptr,
                              "main", "vs_4_0", 0, 0, &vsBlob, nullptr))) return false;
        if (FAILED(D3DCompile(kPs, std::strlen(kPs), nullptr, nullptr, nullptr,
                              "main", "ps_4_0", 0, 0, &psBlob, nullptr))) return false;
        if (FAILED(dev->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &vs_))) return false;
        if (FAILED(dev->CreatePixelShader(psBlob->GetBufferPointer(), psBlob->GetBufferSize(), nullptr, &ps_))) return false;

        D3D11_BUFFER_DESC cbDesc{};
        cbDesc.ByteWidth = 16;
        cbDesc.Usage = D3D11_USAGE_DEFAULT;
        cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        if (FAILED(dev->CreateBuffer(&cbDesc, nullptr, &cb_))) return false;

        D3D11_RASTERIZER_DESC rastDesc{};
        rastDesc.FillMode = D3D11_FILL_SOLID;
        rastDesc.CullMode = D3D11_CULL_NONE;
        rastDesc.DepthClipEnable = TRUE;
        if (FAILED(dev->CreateRasterizerState(&rastDesc, &rast_))) return false;

        ready_ = true;
        return true;
    }

    bool ready_ = false;
    bool initAttempted_ = false;
    ComPtr<ID3D11VertexShader> vs_;
    ComPtr<ID3D11PixelShader> ps_;
    ComPtr<ID3D11Buffer> cb_;
    ComPtr<ID3D11RasterizerState> rast_;
    ComPtr<ID3D11Texture2D> outTex_;
    ComPtr<ID3D11RenderTargetView> outRtv_;
    UINT outW_ = 0, outH_ = 0;
};

} // namespace screensh_direct
