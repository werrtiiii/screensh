#include <cstdio>
#include <cstdint>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <map>
#include <functional>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_d3d11va.h>
#include <libavutil/imgutils.h>
}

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
    uint32_t flags;  // bit 0 = D3D11VA, bit 1 = full range, bit 2 = BT.709
};

static_assert(sizeof(PacketHeader) == 16 && sizeof(FrameHeader) == 32);

class Decoder {
public:
    using Output = std::function<bool(const FrameHeader&, const void*)>;
    Decoder(AVCodecID id, bool shareGpu, Output outputFrame = {})
        : id(id), shareGpu(shareGpu), outputFrame(std::move(outputFrame)) {}
    ~Decoder() {
        while (!textures.empty()) releaseTexture(textures.begin()->first);
        avcodec_free_context(&context);
        av_frame_free(&frame);
        av_frame_free(&pixels);
    }

    bool open(bool hardware) {
        avcodec_free_context(&context);
        const AVCodec* codec = id == AV_CODEC_ID_AV1
            ? avcodec_find_decoder_by_name(hardware ? "av1" : "libaom-av1")
            : avcodec_find_decoder(id);
        if (!codec || !frame || !pixels) return false;
        context = avcodec_alloc_context3(codec);
        if (!context) return false;
        context->pkt_timebase = {1, 1000000};
        context->thread_count = 1;
        context->max_pixels = 4096LL * 4096;
        context->flags |= AV_CODEC_FLAG_LOW_DELAY;
        if (hardware) {
            if (av_hwdevice_ctx_create(&context->hw_device_ctx,
                    AV_HWDEVICE_TYPE_D3D11VA, nullptr, nullptr, 0) < 0) return false;
            context->get_format = [](AVCodecContext*, const AVPixelFormat* formats) {
                for (; *formats != AV_PIX_FMT_NONE; ++formats)
                    if (*formats == AV_PIX_FMT_D3D11) return *formats;
                return AV_PIX_FMT_NONE;
            };
        }
        return avcodec_open2(context, codec, nullptr) >= 0;
    }

    bool usingDevice() const { return context->hw_device_ctx != nullptr; }
    void reset() { avcodec_flush_buffers(context); }
    void releaseTexture(uint64_t handle) {
        if (!handle) { shareGpu=false; return; }
        auto texture=textures.find(handle);
        if (texture==textures.end()) return;
        CloseHandle(reinterpret_cast<HANDLE>(handle));
        texture->second->Release();
        textures.erase(texture);
    }

    bool decode(AVPacket* packet, uint32_t generation) {
        if (avcodec_send_packet(context, packet) < 0) return false;
        for (;;) {
            const int result = avcodec_receive_frame(context, frame);
            if (result == AVERROR(EAGAIN) || result == AVERROR_EOF) return true;
            if (result < 0) return false;
            const bool written = writeFrame(generation);
            av_frame_unref(frame);
            av_frame_unref(pixels);
            if (!written) return false;
        }
    }

private:
    const AVCodecID id;
    bool shareGpu;
    const Output outputFrame;
    std::map<uint64_t,ID3D11Texture2D*> textures;
    AVCodecContext* context = nullptr;
    AVFrame* frame = av_frame_alloc();
    AVFrame* pixels = av_frame_alloc();
    std::vector<uint8_t> output;

    bool write(const FrameHeader& header, const void* data) {
        if (outputFrame) return outputFrame(header, data);
        return std::fwrite(&header, sizeof(header), 1, stdout) == 1 &&
            std::fwrite(data, header.size, 1, stdout) == 1 && std::fflush(stdout) == 0;
    }

    bool exportNV12(FrameHeader header) {
        if (!shareGpu || textures.size()>=12 || !frame->hw_frames_ctx) return false;
        struct Shared { uint64_t handle; uint32_t width, height; } payload{};
        auto* source=reinterpret_cast<ID3D11Texture2D*>(frame->data[0]);
        D3D11_TEXTURE2D_DESC desc{};
        source->GetDesc(&desc);
        if (desc.Format!=DXGI_FORMAT_NV12) return false;
        auto* hwFrames=reinterpret_cast<AVHWFramesContext*>(frame->hw_frames_ctx->data);
        auto* hw=reinterpret_cast<AVD3D11VADeviceContext*>(hwFrames->device_ctx->hwctx);
        desc.ArraySize=desc.MipLevels=1;
        desc.BindFlags=D3D11_BIND_SHADER_RESOURCE;
        desc.MiscFlags=D3D11_RESOURCE_MISC_SHARED_NTHANDLE|D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
        ID3D11Texture2D* target=nullptr;
        if (FAILED(hw->device->CreateTexture2D(&desc,nullptr,&target))) {shareGpu=false;return false;}
        IDXGIResource1* resource=nullptr;
        IDXGIKeyedMutex* mutex=nullptr;
        HANDLE handle=nullptr;
        bool ready=false;
        if (SUCCEEDED(target->QueryInterface(__uuidof(IDXGIResource1),reinterpret_cast<void**>(&resource))) &&
            SUCCEEDED(target->QueryInterface(__uuidof(IDXGIKeyedMutex),reinterpret_cast<void**>(&mutex))) &&
            SUCCEEDED(resource->CreateSharedHandle(nullptr,DXGI_SHARED_RESOURCE_READ,nullptr,&handle)) &&
            mutex->AcquireSync(0,0)==S_OK) {
            hw->lock(hw->lock_ctx);
            const auto subresource=static_cast<UINT>(reinterpret_cast<uintptr_t>(frame->data[1]));
            hw->device_context->CopySubresourceRegion(target,0,0,0,0,source,subresource,nullptr);
            hw->device_context->Flush();
            hw->unlock(hw->lock_ctx);
            ready=SUCCEEDED(mutex->ReleaseSync(0));
        }
        if (mutex) mutex->Release();
        if (resource) resource->Release();
        if (!ready) {
            if (handle) CloseHandle(handle);
            target->Release();
            shareGpu=false;
            return false;
        }
        payload={reinterpret_cast<uint64_t>(handle),desc.Width,desc.Height};
        textures.emplace(payload.handle,target);
        header.format=4;
        header.size=sizeof(payload);
        return write(header,&payload);
    }

    bool writeFrame(uint32_t generation) {
        if (frame->pts == AV_NOPTS_VALUE) return true;
        FrameHeader header{frame->pts, 0, generation, 0, 0, 0, 0};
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
            if (frame->format == AV_PIX_FMT_D3D11) {
                header.flags |= 1;
                if (exportNV12(header)) return true;
                if (av_hwframe_transfer_data(pixels, frame, 0) < 0) return false;
                source = pixels;
            }
            const auto format = static_cast<AVPixelFormat>(source->format);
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
        header.size = static_cast<uint32_t>(output.size());
        return write(header, output.data());
    }
};

#ifndef SCREENSH_WEBRTC_RECEIVER
int main(int argc, char** argv) {
    if (argc < 2 || argc > 3) return 2;
    const AVCodecID id = !std::strcmp(argv[1], "h264") ? AV_CODEC_ID_H264 :
        !std::strcmp(argv[1], "av1") ? AV_CODEC_ID_AV1 :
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
                if (!decoder.open(false)) { status = 5; break; }
            } else decoder.reset();
            const FrameHeader retry{header.timestamp, 0, generation, 0, 0, 0, 0};
            if (std::fwrite(&retry, sizeof(retry), 1, stdout) != 1 || std::fflush(stdout) != 0) break;
        }
        av_packet_unref(packet);
    }
    av_packet_free(&packet);
    return status;
}
#endif
