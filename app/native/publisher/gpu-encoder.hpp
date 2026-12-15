#pragma once
// D3D11 VideoProcessor and FFmpeg hardware encoder.
#include "prelude.hpp"

namespace screensh_direct {

// --- GPU D3D11 VideoProcessor (BGRA -> NV12) + FFmpeg Zero-Copy HW Encoder ---
class GpuEncoder {
public:
    ~GpuEncoder() { close(); }

    bool init(ID3D11Device* device, ID3D11DeviceContext* ctx, const std::string& requestedEncoder,
              uint32_t width, uint32_t height, int fps, int bitrateKbps, bool dynamicBitrate, std::string& outError) {
        device_ = device;
        ctx_ = ctx;
        width_ = width - (width % 2);
        height_ = height - (height % 2);
        fps_ = std::max(15, fps);
        bitrateKbps_ = std::max(300, bitrateKbps);
        targetBitrateKbps_ = bitrateKbps_;
        dynamicBitrate_ = dynamicBitrate;

        if (FAILED(device_->QueryInterface(IID_PPV_ARGS(&videoDevice_))) ||
            FAILED(ctx_->QueryInterface(IID_PPV_ARGS(&videoCtx_)))) {
            outError = "D3D11 VideoDevice unavailable";
            return false;
        }

        std::vector<std::string> candidates;
        if (requestedEncoder == "nvenc") { candidates = {"h264_nvenc", "h264_mf", "libx264"}; codecType_ = kVideoCodecH264; }
        else if (requestedEncoder == "nvenc-av1") { candidates = {"av1_nvenc"}; codecType_ = kVideoCodecAV1; }
        else if (requestedEncoder == "amf") { candidates = {"h264_amf", "h264_mf", "libx264"}; codecType_ = kVideoCodecH264; }
        else if (requestedEncoder == "amf-av1") { candidates = {"av1_amf"}; codecType_ = kVideoCodecAV1; }
        else if (requestedEncoder == "qsv") { candidates = {"h264_qsv", "libx264"}; codecType_ = kVideoCodecH264; }
        else if (requestedEncoder == "qsv-av1") { candidates = {"av1_qsv"}; codecType_ = kVideoCodecAV1; }
        else if (requestedEncoder == "nvenc-hevc") { candidates = {"hevc_nvenc", "hevc_mf"}; codecType_ = kVideoCodecH265; }
        else if (requestedEncoder == "amf-hevc") { candidates = {"hevc_amf", "hevc_mf"}; codecType_ = kVideoCodecH265; }
        else if (requestedEncoder == "qsv-hevc") { candidates = {"hevc_qsv", "hevc_mf"}; codecType_ = kVideoCodecH265; }
        else if (requestedEncoder == "x264") { candidates = {"libx264"}; codecType_ = kVideoCodecH264; }
        else {
            outError = "Unknown encoder: " + requestedEncoder;
            return false;
        }

        UINT adapterVendorId = 0;
        ComPtr<IDXGIDevice> dxgiDev;
        ComPtr<IDXGIAdapter> dxgiAdapter;
        if (SUCCEEDED(device_->QueryInterface(IID_PPV_ARGS(&dxgiDev))) &&
            SUCCEEDED(dxgiDev->GetAdapter(&dxgiAdapter))) {
            DXGI_ADAPTER_DESC adesc{};
            if (SUCCEEDED(dxgiAdapter->GetDesc(&adesc))) adapterVendorId = adesc.VendorId;
        }

        std::string lastErr;
        for (const auto& name : candidates) {
            const bool isNvenc = name.find("nvenc") != std::string::npos;
            const bool isAmf = name.find("amf") != std::string::npos;
            const bool isQsv = name.find("qsv") != std::string::npos;
            const bool sameGpu = (isNvenc && adapterVendorId == 0x10DE) ||
                (isAmf && adapterVendorId == 0x1002) ||
                (isQsv && adapterVendorId == 0x8086);
            if (sameGpu && tryOpenEncoder(name, true, lastErr)) return true;
            if (isQsv) {
                if (!avcodec_find_encoder_by_name(name.c_str())) lastErr = "FFmpeg encoder not registered: " + name;
                else if (!sameGpu) lastErr = "QSV requires Intel capture adapter";
                std::fprintf(stderr, "[NativePub] %s\n", lastErr.c_str());
                continue;
            }
            // Cross-GPU laptops (e.g. RTX dGPU + Radeon iGPU) or zero-copy init failure: feed CPU NV12 to the HW encoder.
            if (tryOpenEncoder(name, false, lastErr)) return true;
            std::fprintf(stderr, "[NativePub] %s\n", lastErr.c_str());
        }
        outError = lastErr.empty() ? ("No available encoder for " + requestedEncoder) : lastErr;
        return false;
    }

    void updateBitrate(int kbps) {
        targetBitrateKbps_.store(std::clamp(kbps, 300, 50000), std::memory_order_relaxed);
    }

    bool encode(ID3D11Texture2D* srcTex, uint32_t srcW, uint32_t srcH, int64_t pts90k, bool keyframe,
                std::vector<uint8_t>& outBytes, bool& outIsKey) {
        std::lock_guard lock(mutex_);
        if (!encCtx_ || !ensureProcessor(srcW, srcH)) return false;
        const auto nowMs = TimeMillis();
        const int target = bitrateKbps();
        if (actualEncoder_.find("nvenc") != std::string::npos) {
            if (target != bitrateKbps_) {
                bitrateKbps_ = target;
                setRateControl();
            }
        } else if (std::abs(target - bitrateKbps_) * 100 >= bitrateKbps_ * 5 &&
                   nowMs - lastReopenMs_ >= 500) {
            keyframe = reopenEncoder(target, nowMs) || keyframe;
        }

        auto encodeOnce = [&](bool reqKey) -> bool {
            ID3D11Texture2D* dstTex = nullptr;
            UINT dstSub = 0;
            AVFrame* mappedD3dFrame = nullptr;
            if (!useCpuNv12_) {
                av_frame_unref(frame_);
                if (av_hwframe_get_buffer(hwFramesRef_, frame_, 0) < 0) return false;
                if (useQsvZeroCopy_) {
                    mappedD3dFrame = av_frame_alloc();
                    if (!mappedD3dFrame) return false;
                    mappedD3dFrame->format = AV_PIX_FMT_D3D11;
                    if (av_hwframe_map(mappedD3dFrame, frame_, AV_HWFRAME_MAP_WRITE | AV_HWFRAME_MAP_DIRECT) < 0) {
                        av_frame_free(&mappedD3dFrame);
                        return false;
                    }
                    dstTex = reinterpret_cast<ID3D11Texture2D*>(mappedD3dFrame->data[0]);
                    dstSub = static_cast<UINT>(reinterpret_cast<uintptr_t>(mappedD3dFrame->data[1]));
                } else {
                    dstTex = reinterpret_cast<ID3D11Texture2D*>(frame_->data[0]);
                    dstSub = static_cast<UINT>(reinterpret_cast<uintptr_t>(frame_->data[1]));
                }
            } else {
                dstTex = cpuGpuNv12_.Get();
                dstSub = 0;
            }

            D3D11_TEXTURE2D_DESC srcDesc{};
            srcTex->GetDesc(&srcDesc);

            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inDesc{};
            inDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
            inDesc.Texture2D.MipSlice = 0;
            inDesc.Texture2D.ArraySlice = 0;
            ComPtr<ID3D11VideoProcessorInputView> inView;
            if (FAILED(videoDevice_->CreateVideoProcessorInputView(srcTex, vpEnum_.Get(), &inDesc, &inView))) {
                if (mappedD3dFrame) av_frame_free(&mappedD3dFrame);
                return false;
            }

            D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outDesc{};
            outDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
            outDesc.Texture2D.MipSlice = 0;
            D3D11_TEXTURE2D_DESC dstTexDesc{};
            dstTex->GetDesc(&dstTexDesc);
            if (dstTexDesc.ArraySize > 1) {
                outDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2DARRAY;
                outDesc.Texture2DArray.MipSlice = 0;
                outDesc.Texture2DArray.FirstArraySlice = dstSub;
                outDesc.Texture2DArray.ArraySize = 1;
            }
            ComPtr<ID3D11VideoProcessorOutputView> outView;
            if (FAILED(videoDevice_->CreateVideoProcessorOutputView(dstTex, vpEnum_.Get(), &outDesc, &outView))) {
                if (mappedD3dFrame) av_frame_free(&mappedD3dFrame);
                return false;
            }

            // Fit aspect ratio cleanly into output canvas
            const double scale = std::min(static_cast<double>(width_) / srcW, static_cast<double>(height_) / srcH);
            const LONG dstW = std::max<LONG>(2, static_cast<LONG>(std::lround(srcW * scale)));
            const LONG dstH = std::max<LONG>(2, static_cast<LONG>(std::lround(srcH * scale)));
            const LONG dstX = (static_cast<LONG>(width_) - dstW) / 2;
            const LONG dstY = (static_cast<LONG>(height_) - dstH) / 2;
            RECT srcRect{0, 0, static_cast<LONG>(srcW), static_cast<LONG>(srcH)};
            RECT dstRect{dstX, dstY, dstX + dstW, dstY + dstH};
            RECT targetRect{0, 0, static_cast<LONG>(width_), static_cast<LONG>(height_)};

            videoCtx_->VideoProcessorSetStreamSourceRect(vp_.Get(), 0, TRUE, &srcRect);
            videoCtx_->VideoProcessorSetStreamDestRect(vp_.Get(), 0, TRUE, &dstRect);
            videoCtx_->VideoProcessorSetOutputTargetRect(vp_.Get(), TRUE, &targetRect);
            D3D11_VIDEO_COLOR bg{};
            bg.RGBA = {0.f, 0.f, 0.f, 1.f};
            videoCtx_->VideoProcessorSetOutputBackgroundColor(vp_.Get(), FALSE, &bg);
            const bool isHdrSrc = (srcDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT ||
                                   srcDesc.Format == DXGI_FORMAT_R10G10B10A2_UNORM);
            ComPtr<ID3D11VideoContext1> videoCtx1;
            if (isHdrSrc && SUCCEEDED(videoCtx_.As(&videoCtx1))) {
                const DXGI_COLOR_SPACE_TYPE inCs = (srcDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)
                    ? DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709
                    : DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
                videoCtx1->VideoProcessorSetStreamColorSpace1(vp_.Get(), 0, inCs);
                videoCtx1->VideoProcessorSetOutputColorSpace1(vp_.Get(), DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
            } else {
                D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs{};
                outCs.YCbCr_Matrix = 1; // BT.709
                outCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
                videoCtx_->VideoProcessorSetOutputColorSpace(vp_.Get(), &outCs);
            }

            D3D11_VIDEO_PROCESSOR_STREAM stream{};
            stream.Enable = TRUE;
            stream.pInputSurface = inView.Get();
            const HRESULT bltHr = videoCtx_->VideoProcessorBlt(vp_.Get(), outView.Get(), 0, 1, &stream);
            if (mappedD3dFrame) av_frame_free(&mappedD3dFrame);
            if (FAILED(bltHr)) return false;

            int sendRc = -1;
            if (!useCpuNv12_) {
                frame_->pts = pts90k;
                frame_->pict_type = reqKey ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
                if (reqKey) frame_->flags |= AV_FRAME_FLAG_KEY;
                else frame_->flags &= ~AV_FRAME_FLAG_KEY;
                sendRc = avcodec_send_frame(encCtx_, frame_);
            } else {
                ctx_->CopyResource(cpuStagingNv12_.Get(), cpuGpuNv12_.Get());
                D3D11_MAPPED_SUBRESOURCE mapped{};
                if (FAILED(ctx_->Map(cpuStagingNv12_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
                const uint8_t* srcY = static_cast<const uint8_t*>(mapped.pData);
                const uint8_t* srcUV = srcY + static_cast<size_t>(mapped.RowPitch) * height_;
                uint8_t* outY = cpuNv12Buf_.data();
                uint8_t* outUV = outY + static_cast<size_t>(width_) * height_;
                for (uint32_t y = 0; y < height_; ++y) {
                    std::memcpy(outY + y * width_, srcY + y * mapped.RowPitch, width_);
                }
                for (uint32_t y = 0; y < height_ / 2; ++y) {
                    std::memcpy(outUV + y * width_, srcUV + y * mapped.RowPitch, width_);
                }
                ctx_->Unmap(cpuStagingNv12_.Get(), 0);

                av_frame_unref(frame_);
                frame_->format = AV_PIX_FMT_NV12;
                frame_->width = static_cast<int>(width_);
                frame_->height = static_cast<int>(height_);
                frame_->data[0] = outY;
                frame_->data[1] = outUV;
                frame_->linesize[0] = static_cast<int>(width_);
                frame_->linesize[1] = static_cast<int>(width_);
                frame_->pts = pts90k;
                frame_->pict_type = reqKey ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
                if (reqKey) frame_->flags |= AV_FRAME_FLAG_KEY;
                else frame_->flags &= ~AV_FRAME_FLAG_KEY;
                sendRc = avcodec_send_frame(encCtx_, frame_);
            }
            if (sendRc < 0) return false;
            av_packet_unref(pkt_);
            const int rc = avcodec_receive_packet(encCtx_, pkt_);
            if (rc < 0 || !pkt_->size) return false;
            outIsKey = (pkt_->flags & AV_PKT_FLAG_KEY) != 0;
            outBytes.clear();
            if (outIsKey && actualEncoder_ == "hevc_mf" && encCtx_->extradata_size > 0) {
                unsigned parameterSets = 0;
                for (const auto& nal : H265::FindNaluIndices(pkt_->data, pkt_->size)) {
                    if (!nal.payload_size) continue;
                    const auto type = H265::ParseNaluType(pkt_->data[nal.payload_start_offset]);
                    if (type >= H265::kVps && type <= H265::kPps) parameterSets |= 1u << (type - H265::kVps);
                }
                if (parameterSets != 7) {
                    outBytes.assign(encCtx_->extradata, encCtx_->extradata + encCtx_->extradata_size);
                }
            }
            outBytes.insert(outBytes.end(), pkt_->data, pkt_->data + pkt_->size);
            return true;
        };

        if (!encodeOnce(keyframe)) return false;
        if (keyframe && !outIsKey && actualEncoder_.find("amf") != std::string::npos &&
            nowMs - lastReopenMs_ >= 500 && reopenEncoder(target, nowMs)) {
            return encodeOnce(true);
        }
        return true;
    }

    VideoCodecType codecType() const { return codecType_; }
    const std::string& actualEncoder() const { return actualEncoder_; }
    bool isZeroCopy() const { return !useCpuNv12_; }
    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    int bitrateKbps() const { return targetBitrateKbps_.load(std::memory_order_relaxed); }

    void close() {
        std::lock_guard lock(mutex_);
        releaseEncoderState();
        vp_.Reset();
        vpEnum_.Reset();
        videoCtx_.Reset();
        videoDevice_.Reset();
    }

private:
    void setRateControl(bool isSoftware = false) {
        encCtx_->bit_rate = static_cast<int64_t>(bitrateKbps_) * 1000;
        encCtx_->rc_max_rate = encCtx_->bit_rate;
        encCtx_->rc_min_rate = dynamicBitrate_ ? 0 : encCtx_->bit_rate;
        const int64_t fps = std::max(fps_, 1);
        if (dynamicBitrate_) {
            encCtx_->rc_buffer_size = static_cast<int>(std::max<int64_t>(encCtx_->bit_rate * 2 / fps, 64000));
        } else if (isSoftware || actualEncoder_ == "libx264") {
            encCtx_->rc_buffer_size = static_cast<int>(std::max<int64_t>(encCtx_->bit_rate * 3 / (2 * fps), 48000));
        } else {
            encCtx_->rc_buffer_size = static_cast<int>(std::max<int64_t>(encCtx_->bit_rate / fps, 32000));
        }
    }

    bool reopenEncoder(int kbps, int64_t nowMs) {
        lastReopenMs_ = nowMs;
        GpuEncoder replacement;
        replacement.device_ = device_;
        replacement.ctx_ = ctx_;
        replacement.width_ = width_;
        replacement.height_ = height_;
        replacement.fps_ = fps_;
        replacement.bitrateKbps_ = kbps;
        replacement.dynamicBitrate_ = dynamicBitrate_;
        replacement.codecType_ = codecType_;
        std::string error;
        if (!replacement.tryOpenEncoder(actualEncoder_, !useCpuNv12_, error)) return false;
        // Keep the active codec and its buffers until the replacement opens successfully.
        std::swap(encCtx_, replacement.encCtx_);
        std::swap(hwDeviceRef_, replacement.hwDeviceRef_);
        std::swap(hwFramesRef_, replacement.hwFramesRef_);
        std::swap(frame_, replacement.frame_);
        std::swap(pkt_, replacement.pkt_);
        std::swap(cpuGpuNv12_, replacement.cpuGpuNv12_);
        std::swap(cpuStagingNv12_, replacement.cpuStagingNv12_);
        cpuNv12Buf_.swap(replacement.cpuNv12Buf_);
        bitrateKbps_ = kbps;
        return true;
    }

    void releaseEncoderState() {
        av_packet_free(&pkt_);
        av_frame_free(&frame_);
        avcodec_free_context(&encCtx_);
        av_buffer_unref(&hwFramesRef_);
        av_buffer_unref(&hwDeviceRef_);
        cpuGpuNv12_.Reset();
        cpuStagingNv12_.Reset();
        cpuNv12Buf_.clear();
        useCpuNv12_ = false;
        useQsvZeroCopy_ = false;
    }

    bool tryOpenEncoder(const std::string& ffName, bool useD3d11ZeroCopy, std::string& outError,
                        bool enableIntraRefresh = true) {
        releaseEncoderState();
        const AVCodec* codec = avcodec_find_encoder_by_name(ffName.c_str());
        if (!codec) {
            outError = "FFmpeg encoder not found: " + ffName;
            return false;
        }
        useCpuNv12_ = !useD3d11ZeroCopy;
        useQsvZeroCopy_ = useD3d11ZeroCopy && (ffName.find("qsv") != std::string::npos);

        if (!useCpuNv12_) {
            AVBufferRef* d3dDevRef = av_hwdevice_ctx_alloc(AV_HWDEVICE_TYPE_D3D11VA);
            if (!d3dDevRef) { outError = "av_hwdevice_ctx_alloc failed"; return false; }
            auto* devCtx = reinterpret_cast<AVHWDeviceContext*>(d3dDevRef->data);
            auto* d3dDevCtx = static_cast<AVD3D11VADeviceContext*>(devCtx->hwctx);
            d3dDevCtx->device = device_;
            device_->AddRef();
            if (av_hwdevice_ctx_init(d3dDevRef) < 0) {
                av_buffer_unref(&d3dDevRef);
                outError = "av_hwdevice_ctx_init failed";
                releaseEncoderState();
                return false;
            }
            if (useQsvZeroCopy_) {
                if (av_hwdevice_ctx_create_derived(&hwDeviceRef_, AV_HWDEVICE_TYPE_QSV, d3dDevRef, 0) < 0) {
                    av_buffer_unref(&d3dDevRef);
                    outError = "av_hwdevice_ctx_create_derived(QSV) failed";
                    releaseEncoderState();
                    return false;
                }
                av_buffer_unref(&d3dDevRef);
            } else {
                hwDeviceRef_ = d3dDevRef;
            }
            hwFramesRef_ = av_hwframe_ctx_alloc(hwDeviceRef_);
            if (!hwFramesRef_) { outError = "av_hwframe_ctx_alloc failed"; releaseEncoderState(); return false; }
            auto* framesCtx = reinterpret_cast<AVHWFramesContext*>(hwFramesRef_->data);
            framesCtx->format = useQsvZeroCopy_ ? AV_PIX_FMT_QSV : AV_PIX_FMT_D3D11;
            framesCtx->sw_format = AV_PIX_FMT_NV12;
            framesCtx->width = static_cast<int>(width_);
            framesCtx->height = static_cast<int>(height_);
            framesCtx->initial_pool_size = 4;
            if (!useQsvZeroCopy_) {
                auto* d3dFrames = static_cast<AVD3D11VAFramesContext*>(framesCtx->hwctx);
                d3dFrames->BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            }
            if (av_hwframe_ctx_init(hwFramesRef_) < 0) {
                outError = "av_hwframe_ctx_init failed";
                releaseEncoderState();
                return false;
            }
        } else {
            D3D11_TEXTURE2D_DESC gdesc{};
            gdesc.Width = width_;
            gdesc.Height = height_;
            gdesc.MipLevels = 1;
            gdesc.ArraySize = 1;
            gdesc.Format = DXGI_FORMAT_NV12;
            gdesc.SampleDesc.Count = 1;
            gdesc.Usage = D3D11_USAGE_DEFAULT;
            gdesc.BindFlags = D3D11_BIND_RENDER_TARGET;
            D3D11_TEXTURE2D_DESC sdesc = gdesc;
            sdesc.Usage = D3D11_USAGE_STAGING;
            sdesc.BindFlags = 0;
            sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            if (FAILED(device_->CreateTexture2D(&gdesc, nullptr, &cpuGpuNv12_)) ||
                FAILED(device_->CreateTexture2D(&sdesc, nullptr, &cpuStagingNv12_))) {
                outError = "Failed to allocate CPU NV12 staging textures";
                releaseEncoderState();
                return false;
            }
            cpuNv12Buf_.resize(static_cast<size_t>(width_) * height_ * 3 / 2);
        }

        encCtx_ = avcodec_alloc_context3(codec);
        if (!encCtx_) { outError = "avcodec_alloc_context3 failed"; releaseEncoderState(); return false; }
        encCtx_->width = static_cast<int>(width_);
        encCtx_->height = static_cast<int>(height_);
        encCtx_->time_base = {1, 90000};
        encCtx_->framerate = {fps_, 1};
        encCtx_->pix_fmt = useCpuNv12_ ? AV_PIX_FMT_NV12 : (useQsvZeroCopy_ ? AV_PIX_FMT_QSV : AV_PIX_FMT_D3D11);
        if (!useCpuNv12_) encCtx_->hw_frames_ctx = av_buffer_ref(hwFramesRef_);
        encCtx_->color_range = AVCOL_RANGE_MPEG;
        encCtx_->colorspace = AVCOL_SPC_BT709;
        encCtx_->color_primaries = AVCOL_PRI_BT709;
        encCtx_->color_trc = AVCOL_TRC_BT709;
        setRateControl(ffName == "libx264");
        if (codecType_ == kVideoCodecH265) encCtx_->profile = AV_PROFILE_HEVC_MAIN;
        encCtx_->gop_size = INT_MAX;
        encCtx_->max_b_frames = 0;

        bool intraRefresh = false;
        if (ffName.find("nvenc") != std::string::npos) {
            av_opt_set(encCtx_->priv_data, "preset", "p1", 0);
            av_opt_set(encCtx_->priv_data, "tune", "ull", 0);
            if (dynamicBitrate_) {
                av_opt_set(encCtx_->priv_data, "rc", "vbr", 0);
                av_opt_set_int(encCtx_->priv_data, "cq", 22, 0);
            } else {
                av_opt_set(encCtx_->priv_data, "rc", "cbr", 0);
            }
            av_opt_set(encCtx_->priv_data, "multipass", "disabled", 0);
            av_opt_set_int(encCtx_->priv_data, "spatial-aq", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "zerolatency", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "rc-lookahead", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "delay", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "forced-idr", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "repeat-headers", 1, 0);
            if (codecType_ == kVideoCodecH264) av_opt_set(encCtx_->priv_data, "profile", "high", 0);
            if (codecType_ == kVideoCodecH265) av_opt_set(encCtx_->priv_data, "profile", "main", 0);
            if (!dynamicBitrate_ && enableIntraRefresh && codecType_ != kVideoCodecAV1) {
                intraRefresh = av_opt_set_int(encCtx_->priv_data, "intra-refresh", 1, 0) >= 0;
                if (intraRefresh) encCtx_->gop_size = fps_ * 2;
            }
        } else if (ffName.find("qsv") != std::string::npos) {
            av_opt_set(encCtx_->priv_data, "preset", "veryfast", 0);
            av_opt_set_int(encCtx_->priv_data, "async_depth", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "look_ahead", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "forced_idr", 1, 0);
            if (codecType_ == kVideoCodecH264) av_opt_set(encCtx_->priv_data, "profile", "high", 0);
            if (codecType_ == kVideoCodecH265) av_opt_set(encCtx_->priv_data, "profile", "main", 0);
        } else if (ffName.find("amf") != std::string::npos) {
            av_opt_set(encCtx_->priv_data, "usage", "ultralowlatency", 0);
            av_opt_set(encCtx_->priv_data, "quality", "speed", 0);
            av_opt_set(encCtx_->priv_data, "rc", dynamicBitrate_ ? "vbr_latency" : "cbr", 0);
            av_opt_set(encCtx_->priv_data, "header_insertion_mode", codecType_ == kVideoCodecAV1 ? "gop" : "idr", 0);
            av_opt_set_int(encCtx_->priv_data, "forced_idr", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "async_depth", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "latency", 1, 0);
            av_opt_set_int(encCtx_->priv_data, "filler_data", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "skip_frame", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "frame_skipping", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "vbaq", 0, 0);
            av_opt_set_int(encCtx_->priv_data, "enforce_hrd", 1, 0);
            if (codecType_ == kVideoCodecH265) av_opt_set(encCtx_->priv_data, "profile", "main", 0);
        } else if (ffName == "h264_mf" || ffName == "hevc_mf") {
            av_opt_set(encCtx_->priv_data, "rate_control", dynamicBitrate_ ? "vbr" : "cbr", 0);
            av_opt_set_int(encCtx_->priv_data, "scenario", 4, 0);
            av_opt_set_int(encCtx_->priv_data, "hw_encoding", 1, 0);
        } else if (ffName == "libx264") {
            const int cores = static_cast<int>(std::thread::hardware_concurrency());
            encCtx_->thread_count = std::clamp(cores > 0 ? cores / 2 : 4, 2, 8);
            av_opt_set(encCtx_->priv_data, "preset", "superfast", 0);
            av_opt_set(encCtx_->priv_data, "tune", "zerolatency", 0);
            av_opt_set(encCtx_->priv_data, "profile", "high", 0);
            if (dynamicBitrate_) av_opt_set_int(encCtx_->priv_data, "crf", 22, 0);
            av_opt_set(encCtx_->priv_data, "x264-params", "sliced-threads=1:repeat-headers=1", 0);
        }

        if (avcodec_open2(encCtx_, codec, nullptr) < 0) {
            if (intraRefresh) return tryOpenEncoder(ffName, useD3d11ZeroCopy, outError, false);
            outError = "avcodec_open2 failed for " + ffName;
            releaseEncoderState();
            return false;
        }
        frame_ = av_frame_alloc();
        pkt_ = av_packet_alloc();
        if (!frame_ || !pkt_) {
            outError = "Failed to allocate AVFrame/AVPacket";
            releaseEncoderState();
            return false;
        }
        actualEncoder_ = ffName;
        return true;
    }
    bool ensureProcessor(uint32_t srcW, uint32_t srcH) {
        if (vp_ && vpSrcW_ == srcW && vpSrcH_ == srcH) return true;
        vp_.Reset();
        vpEnum_.Reset();
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc{};
        desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        desc.InputWidth = srcW;
        desc.InputHeight = srcH;
        desc.OutputWidth = width_;
        desc.OutputHeight = height_;
        desc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
        if (FAILED(videoDevice_->CreateVideoProcessorEnumerator(&desc, &vpEnum_)) ||
            FAILED(videoDevice_->CreateVideoProcessor(vpEnum_.Get(), 0, &vp_))) return false;
        vpSrcW_ = srcW;
        vpSrcH_ = srcH;
        return true;
    }

    std::mutex mutex_;
    ID3D11Device* device_ = nullptr;
    ID3D11DeviceContext* ctx_ = nullptr;
    ComPtr<ID3D11VideoDevice> videoDevice_;
    ComPtr<ID3D11VideoContext> videoCtx_;
    ComPtr<ID3D11VideoProcessorEnumerator> vpEnum_;
    ComPtr<ID3D11VideoProcessor> vp_;
    uint32_t vpSrcW_ = 0, vpSrcH_ = 0;
    uint32_t width_ = 1280, height_ = 720;
    int fps_ = 60, bitrateKbps_ = 4000;
    bool dynamicBitrate_ = true;
    std::atomic<int> targetBitrateKbps_{4000};
    VideoCodecType codecType_ = kVideoCodecH264;
    std::string actualEncoder_;
    AVBufferRef* hwDeviceRef_ = nullptr;
    AVBufferRef* hwFramesRef_ = nullptr;
    AVCodecContext* encCtx_ = nullptr;
    AVFrame* frame_ = nullptr;
    AVPacket* pkt_ = nullptr;
    bool useCpuNv12_ = false;
    bool useQsvZeroCopy_ = false;
    ComPtr<ID3D11Texture2D> cpuGpuNv12_;
    ComPtr<ID3D11Texture2D> cpuStagingNv12_;
    std::vector<uint8_t> cpuNv12Buf_;
    int64_t lastReopenMs_ = 0;
};

} // namespace screensh_direct
