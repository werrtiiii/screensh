// Decodes a patch-grid stream with the shipped Decoder class and prints the 8-bit YUV that
// viewers receive for every patch. Build and run it through check-hdr-tone-map.cjs.
#define main direct_decoder_main
#include SCREENSH_DECODER_SOURCE
#undef main
#include "../../native/common/hdr-tone-map.hpp"
extern "C" {
#include <libavformat/avformat.h>
}

namespace {
constexpr int kColumns = 8, kRows = 4;

void printPatches(const uint8_t* y, size_t yPitch, const uint8_t* u, const uint8_t* v, size_t uvPitch, int uvStep,
                  int width, int height) {
    std::printf("[");
    for (int i = 0; i < kColumns * kRows; ++i) {
        const int cx = (i % kColumns * 2 + 1) * width / (kColumns * 2);
        const int cy = (i / kColumns * 2 + 1) * height / (kRows * 2);
        double sum[3]{};
        for (int dy = -8; dy < 8; ++dy) for (int dx = -8; dx < 8; ++dx) {
            sum[0] += y[(cy + dy * 2) * yPitch + cx + dx * 2];
            const size_t c = (cy / 2 + dy) * uvPitch + static_cast<size_t>(cx / 2 + dx) * uvStep;
            sum[1] += u[c];
            sum[2] += v[c];
        }
        std::printf("%s[%.2f,%.2f,%.2f]", i ? "," : "", sum[0] / 256, sum[1] / 256, sum[2] / 256);
    }
    std::printf("]\n");
}

bool printSharedTexture(HANDLE handle, int width, int height) {
    HMODULE dxgi = LoadLibraryA("dxgi.dll"), d3d = LoadLibraryA("d3d11.dll");
    auto createFactory = reinterpret_cast<HRESULT(WINAPI*)(REFIID, void**)>(GetProcAddress(dxgi, "CreateDXGIFactory1"));
    auto createDevice = reinterpret_cast<PFN_D3D11_CREATE_DEVICE>(GetProcAddress(d3d, "D3D11CreateDevice"));
    IDXGIFactory1* factory = nullptr;
    if (FAILED(createFactory(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory)))) return false;
    IDXGIAdapter1* adapter = nullptr;
    for (UINT i = 0; factory->EnumAdapters1(i, &adapter) == S_OK; ++i) {
        ID3D11Device* device = nullptr;
        ID3D11DeviceContext* context = nullptr;
        ID3D11Device1* device1 = nullptr;
        ID3D11Texture2D *shared = nullptr, *staging = nullptr;
        IDXGIKeyedMutex* mutex = nullptr;
        if (SUCCEEDED(createDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context)) &&
            SUCCEEDED(device->QueryInterface(__uuidof(ID3D11Device1), reinterpret_cast<void**>(&device1))) &&
            SUCCEEDED(device1->OpenSharedResource1(handle, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&shared))) &&
            SUCCEEDED(shared->QueryInterface(__uuidof(IDXGIKeyedMutex), reinterpret_cast<void**>(&mutex))) &&
            mutex->AcquireSync(0, 2000) == S_OK) {
            D3D11_TEXTURE2D_DESC desc{};
            shared->GetDesc(&desc);
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = desc.MiscFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            D3D11_MAPPED_SUBRESOURCE mapped{};
            const bool ok = SUCCEEDED(device->CreateTexture2D(&desc, nullptr, &staging)) &&
                (context->CopyResource(staging, shared), SUCCEEDED(context->Map(staging, 0, D3D11_MAP_READ, 0, &mapped)));
            if (ok) {
                const auto* y = static_cast<const uint8_t*>(mapped.pData);
                const auto* uv = y + static_cast<size_t>(mapped.RowPitch) * desc.Height;
                printPatches(y, mapped.RowPitch, uv, uv + 1, mapped.RowPitch, 2, width, height);
            }
            mutex->ReleaseSync(0);
            return ok;
        }
    }
    return false;
}
}

// hdr-tone-map-probe <stream> <gpu|readback|software> <referenceWhiteNits|0>
int main(int argc, char** argv) {
    if (argc != 4) return 2;
    const std::string mode = argv[2];
    AVFormatContext* input = nullptr;
    if (avformat_open_input(&input, argv[1], nullptr, nullptr) < 0 || avformat_find_stream_info(input, nullptr) < 0) return 3;
    av_log_set_level(AV_LOG_ERROR);
    const AVCodecID codec = input->streams[0]->codecpar->codec_id;
    const double nits = std::atof(argv[3]);
    std::vector<uint8_t> last;
    FrameHeader lastHeader{};
    int frames = 0;
    Decoder* live = nullptr;
    Decoder decoder(codec, mode == "gpu", [&](FrameHeader& header, const void* data, bool) {
        ++frames;
        if (!data) return true;
        if (header.format == 4) live->releaseTexture(*static_cast<const uint64_t*>(data));
        lastHeader = header;
        last.assign(static_cast<const uint8_t*>(data), static_cast<const uint8_t*>(data) + header.size);
        return true;
    });
    live = &decoder;
    if (!decoder.open(mode != "software")) return 4;
    AVPacket* packet = av_packet_alloc();
    int64_t pts = 0, totalUs = 0;
    while (av_read_frame(input, packet) >= 0) {
        packet->pts = packet->dts = ++pts;
        if (nits > 0) {
            std::vector<uint8_t> tagged;
            if (screensh_hdr::insertReferenceWhite(codec == AV_CODEC_ID_AV1 ? screensh_hdr::Codec::av1 : screensh_hdr::Codec::hevc,
                    packet->data, packet->size, static_cast<float>(nits), tagged)) {
                av_packet_unref(packet);
                av_new_packet(packet, static_cast<int>(tagged.size()));
                std::memcpy(packet->data, tagged.data(), tagged.size());
                packet->pts = packet->dts = pts;
            }
        }
        const auto begin = std::chrono::steady_clock::now();
        if (!decoder.decode(packet, 0)) return 5;
        totalUs += std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now() - begin).count();
        av_packet_unref(packet);
    }
    if (last.empty()) return 6;
    std::fprintf(stderr, "%s frames=%d format=%u flags=%u avg_us=%lld\n", mode.c_str(), frames, lastHeader.format,
        lastHeader.flags, static_cast<long long>(frames ? totalUs / frames : 0));
    const int w = static_cast<int>(lastHeader.width), h = static_cast<int>(lastHeader.height);
    if (lastHeader.format == 4) return printSharedTexture(*reinterpret_cast<HANDLE*>(last.data()), w, h) ? 0 : 7;
    const uint8_t* uv = last.data() + static_cast<size_t>(w) * h;
    if (lastHeader.format == 2) printPatches(last.data(), w, uv, uv + 1, w, 2, w, h);
    else printPatches(last.data(), w, uv, uv + static_cast<size_t>(w / 2) * (h / 2), w / 2, 1, w, h);
    return 0;
}
