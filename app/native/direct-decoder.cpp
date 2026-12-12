#include <cstdio>
#include <cstdint>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <d3d11.h>
#include <d3d11_1.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <functional>
#include <string>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_d3d11va.h>
#include <libavutil/imgutils.h>
}

#include "hdr-tone-map.hpp"

struct PacketHeader {
    int64_t timestamp;
    uint32_t size;
    uint32_t generation;
};

struct FrameHeader {
    int64_t timestamp;
    uint32_t size;
    uint32_t generation;
    uint32_t width;
    uint32_t height;
    uint32_t format; // 0 = request keyframe, 1 = I420, 2 = NV12, 3 = planar float audio, 4 = shared NV12
    uint32_t flags;  // D3D11VA, full range, BT.709, AV1, HEVC (bits 0-4)
    uint32_t decode_us;
#ifdef SCREENSH_WEBRTC_RECEIVER
    int64_t decoded_at_us = 0;
    int64_t source_us = 0;
#endif
};

static_assert(sizeof(PacketHeader) == 16);
#ifdef SCREENSH_WEBRTC_RECEIVER
#include <dxgi1_5.h>

static_assert(sizeof(FrameHeader) == 56);
static int64_t frameEpochMicros() {
    return std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}
#else
static_assert(sizeof(FrameHeader) == 40);
#endif

class Decoder {
public:
    using Output = std::function<bool(FrameHeader&, const void*, bool)>;
    using Display = std::function<bool(const FrameHeader&, const void*)>;
#ifdef SCREENSH_WEBRTC_RECEIVER
    using RawFrame = std::function<bool(const FrameHeader&, AVFrame*)>;
#endif
    Decoder(AVCodecID id, bool shareGpu, Output outputFrame = {}, Display displayFrame = {}, std::string preferredGpu = {})
        : id(id), shareGpu(shareGpu), preferredGpu(std::move(preferredGpu)),
          outputFrame(std::move(outputFrame)), displayFrame(std::move(displayFrame)) {}
    ~Decoder() {
        clearTextures();
        avcodec_free_context(&context);
        av_frame_free(&frame);
        av_frame_free(&pixels);
        av_frame_free(&pendingFrame);
    }

    bool open(bool hardware) {
        clearPending();
        avcodec_free_context(&context);
        const AVCodec* codec = id == AV_CODEC_ID_AV1
            ? avcodec_find_decoder_by_name(hardware ? "av1" : "libaom-av1")
            : avcodec_find_decoder(id);
        if (!codec || !frame || !pixels) return false;
        context = avcodec_alloc_context3(codec);
        if (!context) return false;
        context->pkt_timebase = {1, 1000000};
        if (hardware) {
            context->thread_count = 1;
        } else {
            SYSTEM_INFO sysInfo{};
            GetSystemInfo(&sysInfo);
            const int cores = static_cast<int>(sysInfo.dwNumberOfProcessors);
            context->thread_count = std::clamp(cores > 0 ? cores / 2 : 2, 2, 8);
            context->thread_type = FF_THREAD_SLICE;
        }
        context->max_pixels = 4096LL * 4096;
        context->err_recognition |= AV_EF_EXPLODE;
        context->flags |= AV_CODEC_FLAG_LOW_DELAY | AV_CODEC_FLAG_OUTPUT_CORRUPT;
        context->flags2 |= AV_CODEC_FLAG2_SHOW_ALL;
        if (hardware) {
            context->extra_hw_frames = 2;
            std::string adapterIdx = findDxgiAdapterIndex(preferredGpu);
            const char* devName = adapterIdx.empty() ? nullptr : adapterIdx.c_str();
            if (av_hwdevice_ctx_create(&context->hw_device_ctx,
                    AV_HWDEVICE_TYPE_D3D11VA, devName, nullptr, 0) < 0 &&
                (!devName || av_hwdevice_ctx_create(&context->hw_device_ctx,
                    AV_HWDEVICE_TYPE_D3D11VA, nullptr, nullptr, 0) < 0)) return false;
            context->get_format = [](AVCodecContext*, const AVPixelFormat* formats) {
                for (; *formats != AV_PIX_FMT_NONE; ++formats)
                    if (*formats == AV_PIX_FMT_D3D11) return *formats;
                return AV_PIX_FMT_NONE;
            };
        }
        return avcodec_open2(context, codec, nullptr) >= 0;
    }

    bool usingDevice() const { return context->hw_device_ctx != nullptr; }
    void reset() { clearPending(); avcodec_flush_buffers(context); }
#ifdef SCREENSH_WEBRTC_RECEIVER
    void setRawFrameCallback(RawFrame cb) { rawFrameCallback = std::move(cb); }
#endif
    uint64_t decodedFrames() const { return decodedFramesCount; }
    uint64_t textureDrops() const { return texturePoolDrops; }
    uint64_t decodeTimeUs() const { return totalDecodeTimeUs; }
    void releaseTexture(uint64_t handle) {
        if (!handle) { shareGpu=false; clearPending(); return; }
        for (auto& slot : textures) {
            if (reinterpret_cast<uint64_t>(slot.handle) == handle) {
                slot.inFlight = false;
                if (pendingFrame && pendingFrame->buf[0] &&
                    exportNV12(pendingFrame, pendingHeader, true) != TextureExport::busy) {
                    av_frame_unref(pendingFrame);
                }
                return;
            }
        }
    }

    bool decode(AVPacket* packet, uint32_t generation) {
        const auto started = std::chrono::steady_clock::now();
        const auto codec = id == AV_CODEC_ID_HEVC ? screensh_hdr::Codec::hevc
            : id == AV_CODEC_ID_AV1 ? screensh_hdr::Codec::av1 : screensh_hdr::Codec::none;
        // Low-delay decoding returns this packet's picture below, so the level applies to it right away.
        screensh_hdr::findReferenceWhite(codec, packet->data, packet->size, referenceWhite);
        if (avcodec_send_packet(context, packet) < 0) return false;
        for (;;) {
            const int result = avcodec_receive_frame(context, frame);
            if (result == AVERROR(EAGAIN) || result == AVERROR_EOF) {
                totalDecodeTimeUs += std::chrono::duration_cast<std::chrono::microseconds>(
                    std::chrono::steady_clock::now() - started).count();
                return true;
            }
            if (result < 0) return false;
            decodedFramesCount++;
            // AMF's 64X16_1080P_CODED_1082 mode pads 1080p without a crop.
            // Limit the visible rows before CPU copies, texture export and stats.
            // Keep the backing surface, plane offsets and strides intact.
            if (id == AV_CODEC_ID_AV1 && frame->width == 1920 && frame->height == 1082)
                frame->height = 1080;
            const bool written = writeFrame(generation);
            av_frame_unref(frame);
            av_frame_unref(pixels);
            if (!written) return false;
        }
    }

private:
    static std::string findDxgiAdapterIndex(const std::string& gpuId) {
        auto sep = gpuId.find(':');
        if (sep == std::string::npos) return {};
        const unsigned long targetVendor = std::strtoul(gpuId.substr(0, sep).c_str(), nullptr, 16);
        const unsigned long targetDevice = std::strtoul(gpuId.substr(sep + 1).c_str(), nullptr, 16);
        if (!targetVendor || !targetDevice) return {};
        HMODULE dxgi = LoadLibraryA("dxgi.dll");
        if (!dxgi) return {};
        using CreateFn = HRESULT(WINAPI*)(REFIID, void**);
        auto createFactory = reinterpret_cast<CreateFn>(GetProcAddress(dxgi, "CreateDXGIFactory1"));
        std::string result;
        IDXGIFactory1* factory = nullptr;
        if (createFactory && SUCCEEDED(createFactory(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory))) && factory) {
            for (UINT i = 0;; ++i) {
                IDXGIAdapter1* adapter = nullptr;
                if (factory->EnumAdapters1(i, &adapter) == DXGI_ERROR_NOT_FOUND) break;
                if (!adapter) continue;
                DXGI_ADAPTER_DESC1 desc{};
                const bool match = SUCCEEDED(adapter->GetDesc1(&desc)) &&
                    desc.VendorId == targetVendor && desc.DeviceId == targetDevice;
                adapter->Release();
                if (match) { result = std::to_string(i); break; }
            }
            factory->Release();
        }
        FreeLibrary(dxgi);
        return result;
    }

    const AVCodecID id;
    bool shareGpu;
    std::string preferredGpu;
    const Output outputFrame;
    const Display displayFrame;
#ifdef SCREENSH_WEBRTC_RECEIVER
    RawFrame rawFrameCallback;
#endif
    struct TextureSlot {
        HANDLE handle{};
        ID3D11Texture2D* texture{};
        ID3D11VideoProcessorOutputView* outView{};
        ID3D11RenderTargetView* rtvY{};
        ID3D11RenderTargetView* rtvUV{};
        bool inFlight{};
    };
    std::vector<TextureSlot> textures;
    size_t nextTexture = 0;
    UINT textureWidth = 0, textureHeight = 0;
    bool texturePoolNeedsRt = false;
    ID3D11VideoDevice* videoDevice = nullptr;
    ID3D11VideoContext* videoContext = nullptr;
    ID3D11VideoContext1* videoContext1 = nullptr;
    ID3D11VideoProcessorEnumerator* videoProcEnum = nullptr;
    ID3D11VideoProcessor* videoProcessor = nullptr;
    UINT vpWidth = 0, vpHeight = 0;
    ID3D11Texture2D* hdrStageTex = nullptr;
    ID3D11ShaderResourceView* hdrSrvY = nullptr;
    ID3D11ShaderResourceView* hdrSrvUV = nullptr;
    ID3D11VertexShader* hdrVs = nullptr;
    ID3D11PixelShader* hdrPsY = nullptr;
    ID3D11PixelShader* hdrPsUV = nullptr;
    ID3D11SamplerState* hdrSampler = nullptr;
    ID3D11Buffer* hdrCb = nullptr;
    UINT hdrWidth = 0, hdrHeight = 0;
    bool hdrShaderFailed = false;
    bool hdrLumaVerified = false;
    float referenceWhite = 0.0f; // Sharer's SDR white in nits, 0 until the stream provides it.
    screensh_hdr::CpuToneMapper cpuToneMapper;
    uint64_t texturePoolDrops = 0;
    uint64_t decodedFramesCount = 0;
    uint64_t totalDecodeTimeUs = 0;
    AVCodecContext* context = nullptr;
    AVFrame* frame = av_frame_alloc();
    AVFrame* pixels = av_frame_alloc();
    AVFrame* pendingFrame = av_frame_alloc();
    FrameHeader pendingHeader{};
    std::vector<uint8_t> output;

    bool write(FrameHeader& header, const void* data, bool display = true) {
        if (outputFrame) return outputFrame(header, data, display);
        return !display || present(header, data);
    }

    bool present(const FrameHeader& header, const void* data) {
        if (displayFrame) return displayFrame(header, data);
        return std::fwrite(&header, sizeof(header), 1, stdout) == 1 &&
            std::fwrite(data, header.size, 1, stdout) == 1 && std::fflush(stdout) == 0;
    }

    enum class TextureExport { exported, busy, fallback, failed };

    void clearPending() {
        if (!pendingFrame || !pendingFrame->buf[0]) return;
        av_frame_unref(pendingFrame);
        texturePoolDrops++;
    }

    void clearHdrToneMapper() {
        if (hdrCb) { hdrCb->Release(); hdrCb = nullptr; }
        if (hdrSampler) { hdrSampler->Release(); hdrSampler = nullptr; }
        if (hdrPsUV) { hdrPsUV->Release(); hdrPsUV = nullptr; }
        if (hdrPsY) { hdrPsY->Release(); hdrPsY = nullptr; }
        if (hdrVs) { hdrVs->Release(); hdrVs = nullptr; }
        if (hdrSrvUV) { hdrSrvUV->Release(); hdrSrvUV = nullptr; }
        if (hdrSrvY) { hdrSrvY->Release(); hdrSrvY = nullptr; }
        if (hdrStageTex) { hdrStageTex->Release(); hdrStageTex = nullptr; }
        hdrWidth = 0;
        hdrHeight = 0;
        hdrShaderFailed = false;
    }

    static bool compileHlsl(const char* source, const char* entry, const char* target, ID3DBlob** outBlob) {
        static HMODULE compilerDll = LoadLibraryA("d3dcompiler_47.dll");
        static auto compileFn = compilerDll
            ? reinterpret_cast<::pD3DCompile>(GetProcAddress(compilerDll, "D3DCompile"))
            : nullptr;
        if (!compileFn) return false;
        ID3DBlob* err = nullptr;
        const HRESULT hr = compileFn(source, std::strlen(source), nullptr, nullptr, nullptr,
            entry, target, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, outBlob, &err);
        if (err) err->Release();
        return SUCCEEDED(hr) && *outBlob != nullptr;
    }

    bool ensureHdrToneMapper(ID3D11Device* device, UINT width, UINT height) {
        if (hdrShaderFailed) return false;
        if (hdrStageTex && hdrWidth == width && hdrHeight == height && hdrVs && hdrPsY && hdrPsUV) return true;
        clearHdrToneMapper();

        D3D11_TEXTURE2D_DESC sdesc{};
        sdesc.Width = width;
        sdesc.Height = height;
        sdesc.MipLevels = 1;
        sdesc.ArraySize = 1;
        sdesc.Format = DXGI_FORMAT_P010;
        sdesc.SampleDesc.Count = 1;
        sdesc.Usage = D3D11_USAGE_DEFAULT;
        sdesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        if (FAILED(device->CreateTexture2D(&sdesc, nullptr, &hdrStageTex)) || !hdrStageTex) {
            clearHdrToneMapper();
            hdrShaderFailed = true;
            return false;
        }
        D3D11_SHADER_RESOURCE_VIEW_DESC srvYDesc{};
        srvYDesc.Format = DXGI_FORMAT_R16_UNORM;
        srvYDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        srvYDesc.Texture2D.MipLevels = 1;
        D3D11_SHADER_RESOURCE_VIEW_DESC srvUVDesc{};
        srvUVDesc.Format = DXGI_FORMAT_R16G16_UNORM;
        srvUVDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        srvUVDesc.Texture2D.MipLevels = 1;
        if (FAILED(device->CreateShaderResourceView(hdrStageTex, &srvYDesc, &hdrSrvY)) ||
            FAILED(device->CreateShaderResourceView(hdrStageTex, &srvUVDesc, &hdrSrvUV))) {
            clearHdrToneMapper();
            hdrShaderFailed = true;
            return false;
        }

        static const char* kHdrHlsl = R"(
Texture2D<float> texY : register(t0);
Texture2D<float2> texUV : register(t1);
SamplerState sampLinear : register(s0);
cbuffer Params : register(b0) {
  uint mode;      // 0 = PQ (ST 2084), 1 = HLG
  uint fullRange; // 0 = Studio (16-235), 1 = Full
  float referenceWhite; // nits shown as SDR white
  float knee;
};

struct VSOut {
  float4 pos : SV_Position;
  float2 uv : TEXCOORD0;
};

VSOut VSMain(uint vid : SV_VertexID) {
  VSOut o;
  float2 p = float2((vid << 1) & 2, vid & 2);
  o.pos = float4(p * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
  o.uv = p;
  return o;
}

float3 pqToLinear(float3 N) {
  static const float m1 = 0.1593017578125;
  static const float m2 = 78.84375;
  static const float c1 = 0.8359375;
  static const float c2 = 18.8515625;
  static const float c3 = 18.6875;
  float3 np = pow(saturate(N), 1.0 / m2);
  float3 num = max(np - c1, 0.0);
  float3 den = max(c2 - c3 * np, 1e-6);
  return pow(num / den, 1.0 / m1) * (10000.0 / referenceWhite);
}

float hlgInvOetf(float v) {
  static const float a = 0.17883277;
  static const float b = 0.28466892;
  static const float c = 0.55991073;
  return (v <= 0.5) ? (v * v / 3.0) : ((exp((v - c) / a) + b) / 12.0);
}

float3 hdrToSdr709(float2 uvCoord) {
  float yRaw = texY.SampleLevel(sampLinear, uvCoord, 0);
  float2 uvRaw = texUV.SampleLevel(sampLinear, uvCoord, 0);
  // P010 stores ten bits in the high end of each 16-bit word: recover the 0..1023 code values.
  yRaw *= 65535.0 / 64.0;
  uvRaw *= 65535.0 / 64.0;
  float y = fullRange ? (yRaw / 1023.0) : saturate((yRaw - 64.0) / 876.0);
  float2 cbcr = (uvRaw - 512.0) / (fullRange ? 1023.0 : 896.0);
  // BT.2020 NCL YCbCr -> R'G'B'
  float rPrime = y + 1.4746 * cbcr.y;
  float bPrime = y + 1.8814 * cbcr.x;
  float gPrime = y - 0.1645531268 * cbcr.x - 0.5713531268 * cbcr.y;
  float3 rgb2020;
  if (mode == 1) {
    float3 lin = float3(hlgInvOetf(saturate(rPrime)), hlgInvOetf(saturate(gPrime)), hlgInvOetf(saturate(bPrime)));
    float Ys = dot(lin, float3(0.2627, 0.6780, 0.0593));
    rgb2020 = lin * pow(max(Ys, 1e-6), 0.2) * (1000.0 / referenceWhite);
  } else {
    rgb2020 = pqToLinear(float3(rPrime, gPrime, bPrime));
  }
  // BT.2020 linear -> BT.709 linear
  float3 rgb709;
  rgb709.r =  1.6604910 * rgb2020.r - 0.5876411 * rgb2020.g - 0.0728499 * rgb2020.b;
  rgb709.g = -0.1245505 * rgb2020.r + 1.1328999 * rgb2020.g - 0.0083494 * rgb2020.b;
  rgb709.b = -0.0181508 * rgb2020.r - 0.1005789 * rgb2020.g + 1.1187297 * rgb2020.b;
  rgb709 = max(rgb709, 0.0);
  // Soft-shoulder tone map preserving SDR luminance 1:1 below the knee
  float L = dot(rgb709, float3(0.2126, 0.7152, 0.0722));
  float shoulder = 1.0 - knee;
  float Lout = (L <= knee) ? L : (knee + shoulder * (L - knee) / ((L - knee) + shoulder));
  float3 mapped = saturate(rgb709 * (Lout / max(L, 1e-6)));
  // Chromium presents BT.709-tagged video code values as sRGB, so encode with the sRGB curve.
  return lerp(mapped * 12.92, 1.055 * pow(max(mapped, 1e-6), 1.0 / 2.4) - 0.055, step(0.0031308, mapped));
}

float PSY(VSOut i) : SV_Target0 {
  float3 sdr = hdrToSdr709(i.uv);
  float y = dot(sdr, float3(0.2126, 0.7152, 0.0722));
  return saturate(16.0 / 255.0 + (219.0 / 255.0) * y);
}

float2 PSUV(VSOut i) : SV_Target0 {
  float3 sdr = hdrToSdr709(i.uv);
  float u = -0.114572 * sdr.r - 0.385428 * sdr.g + 0.5 * sdr.b;
  float v =  0.5 * sdr.r - 0.454153 * sdr.g - 0.045847 * sdr.b;
  return saturate(float2(128.0 / 255.0 + (224.0 / 255.0) * u,
                         128.0 / 255.0 + (224.0 / 255.0) * v));
}
)";

        ID3DBlob *vsBlob = nullptr, *psYBlob = nullptr, *psUVBlob = nullptr;
        const bool compiled = compileHlsl(kHdrHlsl, "VSMain", "vs_5_0", &vsBlob) &&
            compileHlsl(kHdrHlsl, "PSY", "ps_5_0", &psYBlob) &&
            compileHlsl(kHdrHlsl, "PSUV", "ps_5_0", &psUVBlob);
        const bool created = compiled &&
            SUCCEEDED(device->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &hdrVs)) &&
            SUCCEEDED(device->CreatePixelShader(psYBlob->GetBufferPointer(), psYBlob->GetBufferSize(), nullptr, &hdrPsY)) &&
            SUCCEEDED(device->CreatePixelShader(psUVBlob->GetBufferPointer(), psUVBlob->GetBufferSize(), nullptr, &hdrPsUV));
        if (vsBlob) vsBlob->Release();
        if (psYBlob) psYBlob->Release();
        if (psUVBlob) psUVBlob->Release();

        D3D11_SAMPLER_DESC sampDesc{};
        sampDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        sampDesc.AddressU = sampDesc.AddressV = sampDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        D3D11_BUFFER_DESC cbDesc{};
        cbDesc.ByteWidth = 16;
        cbDesc.Usage = D3D11_USAGE_DEFAULT;
        cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;

        if (!created ||
            FAILED(device->CreateSamplerState(&sampDesc, &hdrSampler)) ||
            FAILED(device->CreateBuffer(&cbDesc, nullptr, &hdrCb))) {
            clearHdrToneMapper();
            hdrShaderFailed = true;
            return false;
        }
        hdrWidth = width;
        hdrHeight = height;
        return true;
    }

    bool runHdrToneMap(ID3D11Device* device, ID3D11DeviceContext* devCtx,
                       ID3D11Texture2D* source, UINT subresource, TextureSlot* slot,
                       UINT width, UINT height, const screensh_hdr::ToneMapParams& params) {
        if (!ensureHdrToneMapper(device, width, height)) return false;
        if (!slot->rtvY) {
            D3D11_RENDER_TARGET_VIEW_DESC ry{};
            ry.Format = DXGI_FORMAT_R8_UNORM;
            ry.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
            if (FAILED(device->CreateRenderTargetView(slot->texture, &ry, &slot->rtvY))) return false;
        }
        if (!slot->rtvUV) {
            D3D11_RENDER_TARGET_VIEW_DESC ruv{};
            ruv.Format = DXGI_FORMAT_R8G8_UNORM;
            ruv.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
            if (FAILED(device->CreateRenderTargetView(slot->texture, &ruv, &slot->rtvUV))) return false;
        }
        devCtx->CopySubresourceRegion(hdrStageTex, 0, 0, 0, 0, source, subresource, nullptr);
        const struct { UINT mode, fullRange; float referenceWhite, knee; } cbData{
            params.hlg ? 1u : 0u, params.fullRange ? 1u : 0u, params.referenceWhite, params.knee};
        devCtx->UpdateSubresource(hdrCb, 0, nullptr, &cbData, 0, 0);

        ID3D11ShaderResourceView* srvs[2]{hdrSrvY, hdrSrvUV};
        ID3D11ShaderResourceView* nullSrvs[2]{nullptr, nullptr};
        ID3D11RenderTargetView* nullRtv = nullptr;
        devCtx->IASetInputLayout(nullptr);
        devCtx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        devCtx->VSSetShader(hdrVs, nullptr, 0);
        devCtx->PSSetShaderResources(0, 2, srvs);
        devCtx->PSSetSamplers(0, 1, &hdrSampler);
        devCtx->PSSetConstantBuffers(0, 1, &hdrCb);
        devCtx->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFFu);
        devCtx->OMSetDepthStencilState(nullptr, 0);

        D3D11_VIEWPORT vpY{0.f, 0.f, static_cast<float>(width), static_cast<float>(height), 0.f, 1.f};
        devCtx->RSSetViewports(1, &vpY);
        devCtx->OMSetRenderTargets(1, &slot->rtvY, nullptr);
        devCtx->PSSetShader(hdrPsY, nullptr, 0);
        devCtx->Draw(3, 0);

        D3D11_VIEWPORT vpUV{0.f, 0.f, static_cast<float>((width + 1) / 2), static_cast<float>((height + 1) / 2), 0.f, 1.f};
        devCtx->RSSetViewports(1, &vpUV);
        devCtx->OMSetRenderTargets(1, &slot->rtvUV, nullptr);
        devCtx->PSSetShader(hdrPsUV, nullptr, 0);
        devCtx->Draw(3, 0);

        devCtx->OMSetRenderTargets(1, &nullRtv, nullptr);
        devCtx->PSSetShaderResources(0, 2, nullSrvs);

        if (!hdrLumaVerified && std::getenv("SCREENSH_VERIFY_HDR_LUMA")) {
            hdrLumaVerified = true;
            D3D11_TEXTURE2D_DESC stDesc{};
            stDesc.Width = width; stDesc.Height = height; stDesc.MipLevels = 1; stDesc.ArraySize = 1;
            stDesc.Format = DXGI_FORMAT_NV12; stDesc.SampleDesc.Count = 1;
            stDesc.Usage = D3D11_USAGE_STAGING; stDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            ID3D11Texture2D* stTex = nullptr;
            if (SUCCEEDED(device->CreateTexture2D(&stDesc, nullptr, &stTex)) && stTex) {
                devCtx->CopyResource(stTex, slot->texture);
                D3D11_MAPPED_SUBRESOURCE mapped{};
                if (SUCCEEDED(devCtx->Map(stTex, 0, D3D11_MAP_READ, 0, &mapped))) {
                    const uint8_t* ptr = static_cast<const uint8_t*>(mapped.pData);
                    double sum = 0; uint64_t cnt = 0; uint8_t mn = 255, mx = 0;
                    uint64_t hist[256]{};
                    for (UINT y = 0; y < height; y += 4) {
                        const uint8_t* row = ptr + y * mapped.RowPitch;
                        for (UINT x = 0; x < width; x += 4) {
                            const uint8_t v = row[x];
                            sum += v; cnt++; if (v < mn) mn = v; if (v > mx) mx = v; hist[v]++;
                        }
                    }
                    uint64_t acc = 0; uint8_t p95 = 0;
                    for (int k = 0; k < 256; ++k) { acc += hist[k]; if (acc >= cnt * 95 / 100) { p95 = static_cast<uint8_t>(k); break; } }
                    std::fprintf(stderr, "[HDR ToneMap Verify] reference_white=%.1f out_NV12 avgY=%.1f min=%u max=%u p95=%u\n",
                        params.referenceWhite, cnt ? (sum / cnt) : 0.0, mn, mx, p95);
                    devCtx->Unmap(stTex, 0);
                }
                stTex->Release();
            }
        }
        return true;
    }

    void clearVideoProcessor() {
        if (videoProcessor) { videoProcessor->Release(); videoProcessor = nullptr; }
        if (videoProcEnum) { videoProcEnum->Release(); videoProcEnum = nullptr; }
        if (videoContext1) { videoContext1->Release(); videoContext1 = nullptr; }
        if (videoContext) { videoContext->Release(); videoContext = nullptr; }
        if (videoDevice) { videoDevice->Release(); videoDevice = nullptr; }
        vpWidth = 0;
        vpHeight = 0;
        clearHdrToneMapper();
    }

    bool ensureVideoProcessor(ID3D11Device* device, ID3D11DeviceContext* devCtx, UINT width, UINT height) {
        if (videoProcessor && vpWidth == width && vpHeight == height) return true;
        clearVideoProcessor();
        if (FAILED(device->QueryInterface(__uuidof(ID3D11VideoDevice), reinterpret_cast<void**>(&videoDevice))) ||
            FAILED(devCtx->QueryInterface(__uuidof(ID3D11VideoContext), reinterpret_cast<void**>(&videoContext)))) {
            clearVideoProcessor();
            return false;
        }
        (void)videoContext->QueryInterface(__uuidof(ID3D11VideoContext1), reinterpret_cast<void**>(&videoContext1));
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC cdesc{};
        cdesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        cdesc.InputWidth = width;
        cdesc.InputHeight = height;
        cdesc.OutputWidth = width;
        cdesc.OutputHeight = height;
        cdesc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
        if (FAILED(videoDevice->CreateVideoProcessorEnumerator(&cdesc, &videoProcEnum)) ||
            FAILED(videoDevice->CreateVideoProcessor(videoProcEnum, 0, &videoProcessor))) {
            clearVideoProcessor();
            return false;
        }
        vpWidth = width;
        vpHeight = height;
        return true;
    }

    void clearTextures() {
        for (auto& slot : textures) {
            if (slot.rtvUV) slot.rtvUV->Release();
            if (slot.rtvY) slot.rtvY->Release();
            if (slot.outView) slot.outView->Release();
            CloseHandle(slot.handle);
            slot.texture->Release();
        }
        textures.clear();
        nextTexture = 0;
        texturePoolNeedsRt = false;
        clearVideoProcessor();
    }

    bool createTexturePool(const D3D11_TEXTURE2D_DESC& sourceDesc, ID3D11Device* device, bool forP010) {
        auto desc = sourceDesc;
        desc.ArraySize = desc.MipLevels = 1;
        desc.Format = DXGI_FORMAT_NV12;
        desc.BindFlags = forP010 ? (D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET) : D3D11_BIND_SHADER_RESOURCE;
        desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
        for (int i = 0; i < 8; ++i) {
            TextureSlot slot;
            IDXGIResource1* resource = nullptr;
            if (FAILED(device->CreateTexture2D(&desc, nullptr, &slot.texture)) ||
                FAILED(slot.texture->QueryInterface(__uuidof(IDXGIResource1), reinterpret_cast<void**>(&resource))) ||
                FAILED(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, &slot.handle))) {
                if (resource) resource->Release();
                if (slot.handle) CloseHandle(slot.handle);
                if (slot.texture) slot.texture->Release();
                clearTextures();
                shareGpu = false;
                return false;
            }
            resource->Release();
            textures.push_back(slot);
        }
        textureWidth = desc.Width;
        textureHeight = desc.Height;
        texturePoolNeedsRt = forP010;
        return true;
    }

    TextureExport exportNV12(AVFrame* decodedFrame, FrameHeader header, bool alreadyDecoded = false) {
        if (!shareGpu || !decodedFrame->hw_frames_ctx) return TextureExport::fallback;
        struct Shared { uint64_t handle; uint32_t width, height; } payload{};
        auto* source=reinterpret_cast<ID3D11Texture2D*>(decodedFrame->data[0]);
        D3D11_TEXTURE2D_DESC desc{};
        source->GetDesc(&desc);
        const bool isP010 = (desc.Format == DXGI_FORMAT_P010);
        if (desc.Format != DXGI_FORMAT_NV12 && !isP010) return TextureExport::fallback;
        auto* hwFrames=reinterpret_cast<AVHWFramesContext*>(decodedFrame->hw_frames_ctx->data);
        auto* hw=reinterpret_cast<AVD3D11VADeviceContext*>(hwFrames->device_ctx->hwctx);
        if (!textures.empty() && (textureWidth != desc.Width || textureHeight != desc.Height || texturePoolNeedsRt != isP010)) {
            if (std::any_of(textures.begin(), textures.end(), [](const auto& slot) { return slot.inFlight; }))
                return TextureExport::busy;
            clearTextures();
        }
        if (textures.empty() && !createTexturePool(desc, hw->device, isP010)) return TextureExport::fallback;
        TextureSlot* slot = nullptr;
        for (size_t i = 0; i < textures.size(); ++i) {
            auto& candidate = textures[nextTexture];
            nextTexture = (nextTexture + 1) % textures.size();
            if (!candidate.inFlight) { slot = &candidate; break; }
        }
        if (!slot) return TextureExport::busy;
        IDXGIKeyedMutex* mutex=nullptr;
        if (FAILED(slot->texture->QueryInterface(__uuidof(IDXGIKeyedMutex),reinterpret_cast<void**>(&mutex)))) {
            shareGpu = false;
            return TextureExport::fallback;
        }
        if (mutex->AcquireSync(0,0)!=S_OK) { mutex->Release(); return TextureExport::busy; }
        hw->lock(hw->lock_ctx);
        const auto subresource=static_cast<UINT>(reinterpret_cast<uintptr_t>(decodedFrame->data[1]));
        bool converted = true;
        if (isP010) {
            converted = false;
            const bool isHlg = (decodedFrame->color_trc == AVCOL_TRC_ARIB_STD_B67);
            const bool isHdr = isHlg || decodedFrame->color_trc == AVCOL_TRC_SMPTE2084;
            const bool fullRange = (decodedFrame->color_range == AVCOL_RANGE_JPEG);
            if (isHdr) {
                converted = runHdrToneMap(hw->device, hw->device_context, source, subresource, slot,
                    desc.Width, desc.Height, screensh_hdr::toneMapParams(isHlg, fullRange, referenceWhite));
                if (converted) header.flags = (header.flags & ~2u) | 4u;
                // Otherwise the CPU tone mapper takes over: the video processor's own HDR conversion
                // is driver-specific and knows nothing about the sharer's white level.
            } else if (ensureVideoProcessor(hw->device, hw->device_context, desc.Width, desc.Height)) {
                if (!slot->outView) {
                    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
                    ovd.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
                    ovd.Texture2D.MipSlice = 0;
                    videoDevice->CreateVideoProcessorOutputView(slot->texture, videoProcEnum, &ovd, &slot->outView);
                }
                ID3D11VideoProcessorInputView* inView = nullptr;
                D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
                ivd.FourCC = 0;
                ivd.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
                ivd.Texture2D.MipSlice = 0;
                ivd.Texture2D.ArraySlice = subresource;
                if (slot->outView &&
                    SUCCEEDED(videoDevice->CreateVideoProcessorInputView(source, videoProcEnum, &ivd, &inView)) &&
                    inView) {
                    if (videoContext1) {
                        const bool isBt2020 = (decodedFrame->color_primaries == AVCOL_PRI_BT2020 ||
                            decodedFrame->colorspace == AVCOL_SPC_BT2020_NCL ||
                            decodedFrame->colorspace == AVCOL_SPC_BT2020_CL);
                        const DXGI_COLOR_SPACE_TYPE inCs = isBt2020
                            ? (fullRange ? DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P2020 : DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P2020)
                            : (fullRange ? DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709 : DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
                        videoContext1->VideoProcessorSetStreamColorSpace1(videoProcessor, 0, inCs);
                        videoContext1->VideoProcessorSetOutputColorSpace1(videoProcessor, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
                    }
                    D3D11_VIDEO_PROCESSOR_STREAM stream{};
                    stream.Enable = TRUE;
                    stream.pInputSurface = inView;
                    converted = SUCCEEDED(videoContext->VideoProcessorBlt(videoProcessor, slot->outView, 0, 1, &stream));
                    inView->Release();
                    if (converted && videoContext1) {
                        header.flags = (header.flags & ~2u) | 4u;
                    }
                }
            }
        } else {
            hw->device_context->CopySubresourceRegion(slot->texture,0,0,0,0,source,subresource,nullptr);
        }
        if (converted) hw->device_context->Flush();
        hw->unlock(hw->lock_ctx);
        const bool ready=SUCCEEDED(mutex->ReleaseSync(0));
        if (mutex) mutex->Release();
        if (!converted) return TextureExport::fallback;
        if (!ready) {
            shareGpu=false;
            return TextureExport::fallback;
        }
        slot->inFlight = true;
        payload={reinterpret_cast<uint64_t>(slot->handle),desc.Width,desc.Height};
        header.format=4;
        header.size=sizeof(payload);
        if (alreadyDecoded ? present(header, &payload) : write(header, &payload)) return TextureExport::exported;
        slot->inFlight = false;
        return TextureExport::failed;
    }

    bool writeFrame(uint32_t generation) {
        if (frame->pts == AV_NOPTS_VALUE) return true;
        FrameHeader header{frame->pts, 0, generation, 0, 0, 0, 0, 0};
        if (id == AV_CODEC_ID_AV1) header.flags |= 8;
        if (id == AV_CODEC_ID_HEVC) header.flags |= 16;
#ifdef SCREENSH_WEBRTC_RECEIVER
        header.decoded_at_us = frameEpochMicros();
#endif
        if (id == AV_CODEC_ID_OPUS) {
            const int channels = frame->ch_layout.nb_channels;
            if (frame->format != AV_SAMPLE_FMT_FLTP || frame->sample_rate != 48000 ||
                channels < 1 || channels > 2 || frame->nb_samples <= 0 || frame->nb_samples > 5760) return false;
            const size_t plane = frame->nb_samples * sizeof(float);
            output.resize(plane * channels);
            for (int c = 0; c < channels; ++c)
                std::memcpy(output.data() + c * plane, frame->extended_data[c], plane);
            header.width = frame->nb_samples;
            header.height = channels;
            header.format = 3;
        } else {
            header.width = frame->width;
            header.height = frame->height;
            if (!header.width || header.width > 8192 || !header.height || header.height > 8192 ||
                static_cast<int64_t>(header.width) * header.height > context->max_pixels) return false;
            if (frame->color_range == AVCOL_RANGE_JPEG) header.flags |= 2;
            if (frame->colorspace == AVCOL_SPC_BT709 ||
                (frame->colorspace == AVCOL_SPC_UNSPECIFIED && frame->height >= 720)) header.flags |= 4;
            AVFrame* source = frame;
            clearPending();
#ifdef SCREENSH_WEBRTC_RECEIVER
            if (rawFrameCallback) return rawFrameCallback(header, frame);
#endif
            if (frame->format == AV_PIX_FMT_D3D11) {
                header.flags |= 1;
                const auto exported = exportNV12(frame, header);
                if (exported == TextureExport::exported) return true;
                if (exported == TextureExport::failed) return false;
                if (exported == TextureExport::busy) {
                    if (!write(header, nullptr, false)) return false;
                    // Keep one decoded surface pending without overwriting a consumer's texture.
                    if (pendingFrame) {
                        pendingHeader = header;
                        std::swap(frame, pendingFrame);
                    } else texturePoolDrops++;
                    return true;
                }
                if (av_hwframe_transfer_data(pixels, frame, 0) < 0) return false;
                source = pixels;
            }
            const auto format = static_cast<AVPixelFormat>(source->format);
            const bool isHlg = frame->color_trc == AVCOL_TRC_ARIB_STD_B67;
            if ((isHlg || frame->color_trc == AVCOL_TRC_SMPTE2084) &&
                (format == AV_PIX_FMT_P010LE || format == AV_PIX_FMT_YUV420P10LE)) {
                header.format = 2;
                header.flags = (header.flags & ~2u) | 4u;
                const size_t ySize = static_cast<size_t>(frame->width) * frame->height;
                output.resize(ySize + 2 * static_cast<size_t>((frame->width + 1) / 2) * ((frame->height + 1) / 2));
                const bool planar = format == AV_PIX_FMT_YUV420P10LE;
                cpuToneMapper.convert(
                    {{source->data[0], source->data[1], planar ? source->data[2] : nullptr},
                     {source->linesize[0], source->linesize[1], planar ? source->linesize[2] : 0},
                     frame->width, frame->height},
                    screensh_hdr::toneMapParams(isHlg, frame->color_range == AVCOL_RANGE_JPEG, referenceWhite),
                    output.data(), output.data() + ySize);
            } else if (format == AV_PIX_FMT_P010LE) {
                header.format = 2;
                const int w = frame->width, h = frame->height;
                const int cw = (w + 1) / 2, ch = (h + 1) / 2;
                const size_t ySize = static_cast<size_t>(w) * h;
                const int uvRowBytes = cw * 2;
                output.resize(ySize + static_cast<size_t>(uvRowBytes) * ch);
                uint8_t* yDst = output.data();
                for (int y = 0; y < h; ++y) {
                    const auto* src = reinterpret_cast<const uint16_t*>(source->data[0] + y * source->linesize[0]);
                    uint8_t* dst = yDst + static_cast<size_t>(y) * w;
                    for (int x = 0; x < w; ++x) dst[x] = static_cast<uint8_t>(src[x] >> 8);
                }
                uint8_t* uvDst = output.data() + ySize;
                for (int y = 0; y < ch; ++y) {
                    const auto* src = reinterpret_cast<const uint16_t*>(source->data[1] + y * source->linesize[1]);
                    uint8_t* dst = uvDst + static_cast<size_t>(y) * uvRowBytes;
                    for (int x = 0; x < uvRowBytes; ++x) dst[x] = static_cast<uint8_t>(src[x] >> 8);
                }
            } else if (format == AV_PIX_FMT_YUV420P10LE) {
                header.format = 1;
                const int w = frame->width, h = frame->height;
                const int cw = (w + 1) / 2, ch = (h + 1) / 2;
                const size_t ySize = static_cast<size_t>(w) * h;
                const size_t uvSize = static_cast<size_t>(cw) * ch;
                output.resize(ySize + uvSize * 2);
                uint8_t* yDst = output.data();
                for (int y = 0; y < h; ++y) {
                    const auto* src = reinterpret_cast<const uint16_t*>(source->data[0] + y * source->linesize[0]);
                    uint8_t* dst = yDst + static_cast<size_t>(y) * w;
                    for (int x = 0; x < w; ++x) dst[x] = static_cast<uint8_t>(src[x] >> 2);
                }
                uint8_t* uDst = output.data() + ySize;
                uint8_t* vDst = uDst + uvSize;
                for (int y = 0; y < ch; ++y) {
                    const auto* srcU = reinterpret_cast<const uint16_t*>(source->data[1] + y * source->linesize[1]);
                    const auto* srcV = reinterpret_cast<const uint16_t*>(source->data[2] + y * source->linesize[2]);
                    uint8_t* dstU = uDst + static_cast<size_t>(y) * cw;
                    uint8_t* dstV = vDst + static_cast<size_t>(y) * cw;
                    for (int x = 0; x < cw; ++x) {
                        dstU[x] = static_cast<uint8_t>(srcU[x] >> 2);
                        dstV[x] = static_cast<uint8_t>(srcV[x] >> 2);
                    }
                }
            } else {
                if (format == AV_PIX_FMT_NV12) header.format = 2;
                else if (format == AV_PIX_FMT_YUV420P || format == AV_PIX_FMT_YUVJ420P) header.format = 1;
                else return false;
                if (format == AV_PIX_FMT_YUVJ420P) header.flags |= 2;
                const int size = av_image_get_buffer_size(format, frame->width, frame->height, 1);
                if (size <= 0) return false;
                output.resize(size);
                if (av_image_copy_to_buffer(output.data(), size, source->data, source->linesize, format,
                        frame->width, frame->height, 1) != size) return false;
            }
        }
        header.size = static_cast<uint32_t>(output.size());
        return write(header, output.data());
    }
};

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

#ifndef SCREENSH_WEBRTC_RECEIVER
int main(int argc, char** argv) {
    if (argc == 2 && !std::strcmp(argv[1], "--self-test")) {
        Decoder decoder(AV_CODEC_ID_HEVC, false);
        return decoder.open(false) ? 0 : 3;
    }
    if (argc < 2 || argc > 3) return 2;
    const AVCodecID id = !std::strcmp(argv[1], "h264") ? AV_CODEC_ID_H264 :
        !std::strcmp(argv[1], "av1") ? AV_CODEC_ID_AV1 :
        (!std::strcmp(argv[1], "hevc") || !std::strcmp(argv[1], "h265")) ? AV_CODEC_ID_HEVC :
        !std::strcmp(argv[1], "opus") ? AV_CODEC_ID_OPUS : AV_CODEC_ID_NONE;
    if (id == AV_CODEC_ID_NONE) return 2;
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    // FFmpeg may emit useful errors, but never writes protocol data to stderr.
    av_log_set_level(AV_LOG_ERROR);
    const bool shareGpu=argc==3 && !std::strcmp(argv[2],"--share-gpu");
    Decoder decoder(id,shareGpu);
    if (!decoder.open((argc == 2 || shareGpu) && id != AV_CODEC_ID_OPUS) && !decoder.open(false)) return 3;
    AVPacket* packet = av_packet_alloc();
    if (!packet) return 3;
    uint32_t generation = 0;
    int status = 0;
    int hwConsecutiveErrors = 0;
    PacketHeader header{};
    while (std::fread(&header, sizeof(header), 1, stdin) == 1) {
        if (!header.size) { decoder.releaseTexture(static_cast<uint64_t>(header.timestamp)); continue; }
        if (header.size > 2 * 1024 * 1024 ||
            av_new_packet(packet, static_cast<int>(header.size)) < 0 ||
            std::fread(packet->data, header.size, 1, stdin) != 1) { status = 4; break; }
        if (header.generation != generation) {
            generation = header.generation;
            decoder.reset();
        }
        packet->pts = packet->dts = header.timestamp;
        if (!decoder.decode(packet, generation)) {
            if (id == AV_CODEC_ID_OPUS) { status = 5; break; }
            if (decoder.usingDevice()) {
                ++hwConsecutiveErrors;
                if (hwConsecutiveErrors >= 6) {
                    if (!decoder.open(false)) { status = 5; break; }
                    hwConsecutiveErrors = 0;
                } else if (hwConsecutiveErrors == 3) {
                    if (!decoder.open(true)) decoder.reset();
                } else {
                    decoder.reset();
                }
            } else decoder.reset();
            const FrameHeader retry{header.timestamp, 0, generation, 0, 0, 0, 0};
            if (std::fwrite(&retry, sizeof(retry), 1, stdout) != 1 || std::fflush(stdout) != 0) break;
        } else {
            hwConsecutiveErrors = 0;
        }
        av_packet_unref(packet);
    }
    av_packet_free(&packet);
    return status;
}
#endif
