// screensh-direct-publisher.exe entry point.
#include "prelude.hpp"
#include "control-channel.hpp"
#include "../common/sdp-util.hpp"
#include "string-util.hpp"
#include "stereo-opus-encoder.hpp"
#include "passthrough-video.hpp"
#include "bitrate-hub.hpp"
#include "video-encoder.hpp"
#include "audio-capture.hpp"
#include "preview-pipe.hpp"
#include "hdr-info.hpp"
#include "capture-dxgi.hpp"
#include "capture-wgc.hpp"
#include "hdr-tone-mapper.hpp"
#include "gpu-encoder.hpp"
#include "udp-fec-server.hpp"
#include "peer-observers.hpp"
#include "obs-whip-ingress.hpp"
#include "viewer-peer.hpp"
#include "source-enum.hpp"
#include "self-test.hpp"

using namespace screensh_direct;

int main(int argc, char** argv) {
    if (argc == 3 && std::strcmp(argv[1], "--probe-encoder") == 0) {
        ComPtr<ID3D11Device> device;
        ComPtr<ID3D11DeviceContext> context;
        if (!createD3D11(nullptr, device, context)) return 2;
        GpuEncoder probe;
        std::string error;
        if (!probe.init(device.Get(), context.Get(), argv[2], 1280, 720, 30, 2500, true, error)) {
            std::fprintf(stderr, "%s\n", error.c_str());
            return 3;
        }
        std::puts(probe.actualEncoder().c_str());
        return 0;
    }
    if (argc == 2 && std::strcmp(argv[1], "--list-encoders") == 0) {
        for (auto name : {"h264_nvenc","hevc_nvenc","av1_nvenc","h264_amf","hevc_amf","av1_amf",
                          "h264_qsv","hevc_qsv","av1_qsv","h264_mf","hevc_mf","libx264"})
            if (avcodec_find_encoder_by_name(name)) std::puts(name);
        return 0;
    }
    if (argc == 2 && std::strcmp(argv[1], "--list-sources") == 0) {
        return listSourcesJson();
    }
    if (argc == 2 && std::strcmp(argv[1], "--self-test") == 0) {
        return runPublisherSelfTest();
    }
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    av_log_set_level(AV_LOG_ERROR);
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    WinsockInitializer winsock;
    if (winsock.error()) return 3;

    ControlOut out;
    auto readMessage = [&]() -> std::optional<std::string> {
        uint32_t len = 0;
        if (std::fread(&len, sizeof(len), 1, stdin) != 1 || !len || len > kMaxControlBytes) return std::nullopt;
        std::string msg(len, '\0');
        if (std::fread(msg.data(), len, 1, stdin) != 1) return std::nullopt;
        return msg;
    };

    auto startMsg = readMessage();
    if (!startMsg || jsonGetString(*startMsg, "type") != "start") return 2;

    const std::string sourceType = jsonGetString(*startMsg, "sourceType").value_or("screen");
    const std::string sourceId = jsonGetString(*startMsg, "sourceId").value_or("");
    const int64_t sourceHwndNum = jsonGetInt(*startMsg, "sourceHwnd").value_or(0);
    const std::string captureMethod = jsonGetString(*startMsg, "captureMethod").value_or("auto");
    std::string videoEncoder = jsonGetString(*startMsg, "videoEncoder").value_or("nvenc");
    const int reqW = static_cast<int>(jsonGetInt(*startMsg, "width").value_or(0));
    const int reqH = static_cast<int>(jsonGetInt(*startMsg, "height").value_or(0));
    const int fps = static_cast<int>(std::clamp<int64_t>(jsonGetInt(*startMsg, "frameRate").value_or(60), 15, 240));
    const int bitrate = static_cast<int>(std::clamp<int64_t>(jsonGetInt(*startMsg, "bitrate").value_or(4000), 300, 50000));
    const bool dynamicBitrate = jsonGetBool(*startMsg, "dynamicBitrate", true);
    const bool shareAudio = jsonGetBool(*startMsg, "shareAudio", false);
    const int audioBitrate = static_cast<int>(std::clamp<int64_t>(jsonGetInt(*startMsg, "audioBitrate").value_or(128), 32, 320));
    const std::string previewPipeName = jsonGetString(*startMsg, "previewPipe").value_or("");
    const std::string previewToken = jsonGetString(*startMsg, "previewToken").value_or("");
    const std::string previewGpu = jsonGetString(*startMsg, "previewGpu").value_or("");

    auto sendFallback = [&](const std::string& reason) {
        out.send("{\"type\":\"fallback\",\"reason\":\"" + jsonEscape(reason) + "\"}");
    };

    const bool obsMode = (sourceType == "obs");
    const bool effectiveShareAudio = obsMode ? true : shareAudio;

    // 1. Resolve capture target & D3D11 device (skipped for external OBS WHIP mode)
    ComPtr<IDXGIAdapter1> adapter;
    ComPtr<IDXGIOutput1> output;
    HMONITOR monitor = nullptr;
    HWND targetHwnd = nullptr;
    DWORD targetPid = 0;
    uint32_t srcW = 1920, srcH = 1080;

    ComPtr<ID3D11Device> d3dDevice;
    ComPtr<ID3D11DeviceContext> d3dCtx;
    std::unique_ptr<CaptureSource> capture;
    GpuEncoder encoder;

    auto prepareVideo = [&]() -> std::string {
        if (sourceType == "window") {
            if (sourceHwndNum > 0) {
                HWND candidate = reinterpret_cast<HWND>(static_cast<uintptr_t>(sourceHwndNum));
                if (isCapturableWindow(candidate)) {
                    targetHwnd = candidate;
                    targetPid = resolveWindowPid(targetHwnd);
                }
            }
            if (!targetHwnd) targetHwnd = findObsWindow(sourceId, targetPid);
            if (!targetHwnd) { return "无法定位目标窗口"; }
            RECT r{};
            if (IsIconic(targetHwnd)) {
                WINDOWPLACEMENT wp{sizeof(wp)};
                if (GetWindowPlacement(targetHwnd, &wp)) r = wp.rcNormalPosition;
            } else if (DwmGetWindowAttribute(targetHwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)) != S_OK) {
                GetWindowRect(targetHwnd, &r);
            }
            srcW = static_cast<uint32_t>(std::max<LONG>(2, r.right - r.left));
            srcH = static_cast<uint32_t>(std::max<LONG>(2, r.bottom - r.top));
            monitor = MonitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST);
            ComPtr<IDXGIOutput1> tmpOut;
            HMONITOR tmpMon = nullptr;
            uint32_t mw = 0, mh = 0;
            findMonitorAdapter("", adapter, tmpOut, tmpMon, mw, mh, monitor);
        } else if (sourceType == "screen") {
            if (!findMonitorAdapter(sourceId, adapter, output, monitor, srcW, srcH)) {
                return "无法定位显示器";
            }
        } else {
            return "不支持的采集源类型";
        }

        if (!createD3D11(adapter.Get(), d3dDevice, d3dCtx)) {
            return "无法创建 D3D11 设备";
        }

        HMONITOR activeMon = (sourceType == "window" && targetHwnd)
            ? MonitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST)
            : monitor;
        MonitorHdrInfo hdrInfo = queryMonitorHdrInfo(activeMon);
        if (sourceType == "screen" && captureMethod == "dxgi") {
            auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
            bool isHdr = false;
            if (dxgi->init(isHdr)) {
                dxgi->setHdrMode(hdrInfo.isHdr || isHdr, hdrInfo.sdrWhiteScale);
                hdrInfo.isHdr = hdrInfo.isHdr || isHdr;
                capture = std::move(dxgi);
            }
        }
        if (!capture) {
            auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
            if (wgc->init(sourceType == "window" ? targetHwnd : nullptr, sourceType == "screen" ? monitor : nullptr, hdrInfo.isHdr)) {
                capture = std::move(wgc);
            } else if (sourceType == "screen" && output) {
                auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
                bool isHdr = false;
                if (dxgi->init(isHdr)) {
                    dxgi->setHdrMode(hdrInfo.isHdr || isHdr, hdrInfo.sdrWhiteScale);
                    hdrInfo.isHdr = hdrInfo.isHdr || isHdr;
                    capture = std::move(dxgi);
                }
            } else if (!(sourceType == "window" && targetHwnd && IsIconic(targetHwnd))) {
                return "原生画面采集初始化失败";
            }
        }
        if (!capture && sourceType == "screen") return "显示器采集初始化失败";
        std::fprintf(stderr, "[NativePub] capture=%s hdr=%d sdrWhiteScale=%.2f\n",
            capture ? capture->backendName() : "none", hdrInfo.isHdr ? 1 : 0, hdrInfo.sdrWhiteScale);

        uint32_t encW = std::max<uint32_t>(2, srcW & ~1u);
        uint32_t encH = std::max<uint32_t>(2, srcH & ~1u);
        if (reqW > 0 && reqH > 0 && srcW > 0 && srcH > 0) {
            // Fit source aspect ratio inside reqW x reqH without baking black bars into the stream.
            const double scale = std::min(1.0, std::min(static_cast<double>(reqW) / srcW, static_cast<double>(reqH) / srcH));
            encW = std::max<uint32_t>(2, static_cast<uint32_t>(std::lround(srcW * scale)) & ~1u);
            encH = std::max<uint32_t>(2, static_cast<uint32_t>(std::lround(srcH * scale)) & ~1u);
        }

        std::string encErr;
        if (!encoder.init(d3dDevice.Get(), d3dCtx.Get(), videoEncoder, encW, encH, fps, bitrate, dynamicBitrate, encErr)) {
            return encErr;
        }
        return {};
    };
    if (!obsMode) {
        const auto error = prepareVideo();
        if (!error.empty()) { sendFallback(error); return 0; }
    }
    const auto codec = obsMode ? kVideoCodecH264 : encoder.codecType();

    KeyframeHub keyHub;
    BweBitrateHub bweHub(obsMode ? bitrate : encoder.bitrateKbps(),
                         [&](int kbps) { if (!obsMode) encoder.updateBitrate(kbps); });
    UdpFecServer udpServer(keyHub, bweHub,
        codec,
        [&]() { return obsMode ? bitrate : encoder.bitrateKbps(); },
        effectiveShareAudio, audioBitrate);
    if (obsMode) udpServer.setObsMode(true);
    udpServer.start();

    // 2. Create audio ring for shared audio (WASAPI capture in native mode, on-demand Opus decode in OBS mode)
    std::shared_ptr<AudioRing> audioRing;
    std::unique_ptr<WasapiCaptureThread> wasapi;
    if (effectiveShareAudio) {
        audioRing = std::make_shared<AudioRing>();
    }
    if (!obsMode && shareAudio) {
        wasapi = std::make_unique<WasapiCaptureThread>(audioRing, sourceType == "window" ? targetPid : 0,
            [&](const float* pcm, size_t samples) { udpServer.pushAudioPcmFloat(pcm, samples); });
        if (!wasapi->start()) {
            sendFallback("原生共享音频初始化失败");
            return 0;
        }
    }

    // 3. Create libwebrtc PeerConnectionFactory
    auto network = Thread::CreateWithSocketServer(), worker = Thread::Create(), signaling = Thread::Create();
    if (!network->Start() || !worker->Start() || !signaling->Start()) return 3;

    std::atomic<bool> running{true};
    std::atomic<uint64_t> capturedFrames{0};
    std::atomic<uint64_t> encodedFrames{0};
    std::atomic<uint32_t> obsWidth{static_cast<uint32_t>(reqW > 0 ? reqW : 1920)};
    std::atomic<uint32_t> obsHeight{static_cast<uint32_t>(reqH > 0 ? reqH : 1080)};
    std::atomic<int> activeWebrtcPeers{0};
    std::atomic<uint64_t> webrtcInitEpoch{0};
    ObsReferenceWhite obsReferenceWhite;
    auto videoSource = make_ref_counted<PublisherVideoTrackSource>();

    class LowLatencyFieldTrials final : public FieldTrialsView {
    public:
        std::string Lookup(absl::string_view key) const override {
            if (key == "WebRTC-Video-Pacing") return "factor:2.5,max_delay:20ms";
            if (key == "WebRTC-Pacer-KeyframeFlushing") return "Enabled";
            if (key == "WebRTC-Pacer-FastRetransmissions") return "Enabled";
            if (key == "WebRTC-FrameDropper") return "Disabled";
            if (key == "WebRTC-FlexFEC-03-Advertised") return "Enabled";
            if (key == "WebRTC-FlexFEC-03") return "Enabled";
            return {};
        }
        std::unique_ptr<FieldTrialsView> CreateCopy() const override {
            return std::make_unique<LowLatencyFieldTrials>();
        }
    };

    PeerConnectionFactoryDependencies deps;
    // Avoid libwebrtc's default 1.1x strict screenshare pacing (which stretches multi-packet frames to 60ms+ at 30fps/low bitrate).
    deps.env = CreateEnvironment(std::make_unique<LowLatencyFieldTrials>());
    deps.network_thread = network.get();
    deps.worker_thread = worker.get();
    deps.signaling_thread = signaling.get();
    deps.adm = TestAudioDeviceModule::Create(*deps.env,
        audioRing ? std::make_unique<WasapiAudioCapturer>(audioRing) : nullptr,
        obsMode ? TestAudioDeviceModule::CreateDiscardRenderer(48000, 2) : nullptr);
    deps.audio_encoder_factory = CreateAudioEncoderFactory<StereoOpusEncoder>();
    deps.audio_decoder_factory = CreateAudioDecoderFactory<AudioDecoderOpus>();
    deps.video_encoder_factory = std::make_unique<PublisherVideoEncoderFactory>(
        keyHub, bweHub,
        [&]() { return obsMode ? udpServer.codecType() : codec; },
        &webrtcInitEpoch);
    if (obsMode) {
        deps.video_decoder_factory = std::make_unique<PassthroughVideoDecoderFactory>(
            keyHub, udpServer, encodedFrames, obsWidth, obsHeight,
            videoSource, activeWebrtcPeers, webrtcInitEpoch, obsReferenceWhite);
    }
    EnableMedia(deps);

    auto factory = CreateModularPeerConnectionFactory(std::move(deps));
    if (!factory) { sendFallback("libwebrtc 工厂初始化失败"); return 0; }
    PeerConnectionFactoryInterface::Options options;
    options.network_ignore_mask = 0;
    factory->SetOptions(options);

    scoped_refptr<VideoTrackInterface> videoTrack;
    scoped_refptr<AudioTrackInterface> audioTrack;
    signaling->BlockingCall([&] {
        videoTrack = factory->CreateVideoTrack(videoSource, "screensh-video");
        if (effectiveShareAudio) {
            AudioOptions aopts;
            aopts.echo_cancellation = false;
            aopts.auto_gain_control = false;
            aopts.noise_suppression = false;
            aopts.highpass_filter = false;
            aopts.stereo_swapping = false;
            auto audioSource = factory->CreateAudioSource(aopts);
            audioTrack = factory->CreateAudioTrack("screensh-audio", audioSource.get());
        }
    });

    std::unique_ptr<ObsWhipIngress> whipIngress;

    if (obsMode) {
        whipIngress = std::make_unique<ObsWhipIngress>(
            factory.get(), signaling.get(), udpServer, out, reqW, reqH, bitrate, obsWidth, obsHeight,
            audioRing, activeWebrtcPeers);
        std::string whipUrl;
        if (!whipIngress->start(whipUrl)) {
            sendFallback("无法启动本地 WHIP 接收服务");
            return 0;
        }
        out.send("{\"type\":\"whipReady\",\"whipUrl\":\"" + jsonEscape(whipUrl) + "\"}");
    } else {
        out.send("{\"type\":\"ready\",\"width\":" + std::to_string(encoder.width()) +
            ",\"height\":" + std::to_string(encoder.height()) +
            ",\"bitrate\":" + std::to_string(encoder.bitrateKbps()) +
            ",\"actualEncoder\":\"" + jsonEscape(encoder.actualEncoder()) +
            "\",\"captureBackend\":\"" + jsonEscape(capture ? capture->backendName() : "wgc") + "\"}");
    }

    struct HighResTimerScope {
        HighResTimerScope() { timeBeginPeriod(1); }
        ~HighResTimerScope() { timeEndPeriod(1); }
    } highResTimer;

    // 4. Decoupled capture thread + GPU encode/fan-out thread (3-slot triple-buffered mailbox)
    // Keep the PeerConnections and audio thread alive across D3D generations.
    // Only the control thread may replace the device, after both users have joined.
    std::atomic<bool> rebuild{false}, software{false};
    std::thread captureThread, encodeThread;
    PreviewPipe previewPipe(previewPipeName, previewToken, previewGpu);

    constexpr uint32_t kBlackW = 320, kBlackH = 180;
    ComPtr<ID3D11Texture2D> blackTex;
    auto createBlackTexture = [&] {
        if (!d3dDevice) return;
        std::vector<uint32_t> blackPixels(kBlackW * kBlackH, 0xFF000000u);
        D3D11_TEXTURE2D_DESC bdesc{};
        bdesc.Width = kBlackW;
        bdesc.Height = kBlackH;
        bdesc.MipLevels = 1;
        bdesc.ArraySize = 1;
        bdesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        bdesc.SampleDesc.Count = 1;
        bdesc.Usage = D3D11_USAGE_DEFAULT;
        bdesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
        D3D11_SUBRESOURCE_DATA binit{};
        binit.pSysMem = blackPixels.data();
        binit.SysMemPitch = kBlackW * 4;
        d3dDevice->CreateTexture2D(&bdesc, &binit, &blackTex);
    };

    struct FrameSlot {
        ComPtr<ID3D11Texture2D> tex;
        uint32_t texW = 0, texH = 0;
        uint32_t w = 0, h = 0;
        DXGI_FORMAT format = DXGI_FORMAT_UNKNOWN;
        int64_t capturedAtUs = 0;
    };
    struct FrameMailbox {
        std::mutex mu;
        std::condition_variable cv;
        FrameSlot slots[3];
        int latestIdx = -1;
        int readingIdx = -1;
        uint64_t seq = 0;
        bool black = false;
        bool needImmediateBlack = false;

        void publish(ID3D11Device* dev, ID3D11DeviceContext* ctx, ID3D11Texture2D* src, uint32_t w, uint32_t h) {
            D3D11_TEXTURE2D_DESC desc{};
            src->GetDesc(&desc);
            int writeIdx = -1;
            {
                std::lock_guard lock(mu);
                for (int i = 0; i < 3; ++i) {
                    if (i != latestIdx && i != readingIdx) { writeIdx = i; break; }
                }
            }
            if (writeIdx < 0) return;
            auto& slot = slots[writeIdx];
            if (!slot.tex || slot.texW != desc.Width || slot.texH != desc.Height || slot.format != desc.Format) {
                D3D11_TEXTURE2D_DESC cdesc = desc;
                cdesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
                cdesc.MiscFlags = 0;
                cdesc.Usage = D3D11_USAGE_DEFAULT;
                cdesc.CPUAccessFlags = 0;
                slot.tex.Reset();
                if (FAILED(dev->CreateTexture2D(&cdesc, nullptr, &slot.tex))) return;
                slot.texW = desc.Width;
                slot.texH = desc.Height;
                slot.format = desc.Format;
            }
            ctx->CopyResource(slot.tex.Get(), src);
            {
                std::lock_guard lock(mu);
                slot.w = w;
                slot.h = h;
                slot.capturedAtUs = TimeMicros();
                latestIdx = writeIdx;
                black = false;
                ++seq;
            }
            cv.notify_one();
        }

        void setBlack(bool immediate) {
            {
                std::lock_guard lock(mu);
                black = true;
                if (immediate) needImmediateBlack = true;
                ++seq;
            }
            cv.notify_one();
        }

        void notifyAll() { cv.notify_all(); }
    } mailbox;

    const auto isWindowUnavailable = [](HWND hwnd) -> bool {
        if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
        DWORD cloaked = 0;
        if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return true;
        return false;
    };

    const int acquireWaitMs = std::clamp(1000 / fps, 4, 16);

    auto queryOutputFrameIntervalUs = [&](IDXGIOutput* out) -> double {
        double intervalUs = 1000000.0 / static_cast<double>(fps);
        if (!out) return intervalUs;
        DXGI_OUTPUT_DESC outDesc{};
        if (FAILED(out->GetDesc(&outDesc))) return intervalUs;
        const UINT modeW = static_cast<UINT>(outDesc.DesktopCoordinates.right - outDesc.DesktopCoordinates.left);
        const UINT modeH = static_cast<UINT>(outDesc.DesktopCoordinates.bottom - outDesc.DesktopCoordinates.top);
        UINT numModes = 0;
        if (SUCCEEDED(out->GetDisplayModeList(DXGI_FORMAT_B8G8R8A8_UNORM, 0, &numModes, nullptr)) && numModes > 0) {
            std::vector<DXGI_MODE_DESC> modes(numModes);
            if (SUCCEEDED(out->GetDisplayModeList(DXGI_FORMAT_B8G8R8A8_UNORM, 0, &numModes, modes.data()))) {
                double bestDiff = 1e9;
                for (UINT i = 0; i < numModes; ++i) {
                    if (modes[i].Width == modeW && modes[i].Height == modeH &&
                        modes[i].RefreshRate.Numerator > 0 && modes[i].RefreshRate.Denominator > 0) {
                        const double hz = static_cast<double>(modes[i].RefreshRate.Numerator) /
                            static_cast<double>(modes[i].RefreshRate.Denominator);
                        const double diff = std::abs(hz - static_cast<double>(fps));
                        if (diff < bestDiff && diff <= 1.5) {
                            bestDiff = diff;
                            intervalUs = 1000000.0 * static_cast<double>(modes[i].RefreshRate.Denominator) /
                                static_cast<double>(modes[i].RefreshRate.Numerator);
                        }
                    }
                }
                if (bestDiff <= 1.5) return intervalUs;
            }
        }
        DEVMODEW dm{};
        dm.dmSize = sizeof(dm);
        if (EnumDisplaySettingsW(outDesc.DeviceName, ENUM_CURRENT_SETTINGS, &dm) && dm.dmDisplayFrequency > 1) {
            const double hz = static_cast<double>(dm.dmDisplayFrequency);
            if (std::abs(hz - static_cast<double>(fps)) <= 1.5) {
                intervalUs = 1000000.0 / hz;
            }
        }
        return intervalUs;
    };
    const double frameIntervalUs = queryOutputFrameIntervalUs(output.Get());

    std::atomic<float> sdrWhiteScale{1.0f};
    auto captureLoop = [&](MonitorHdrInfo initHdr) {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED);
        ComPtr<IDXGIFactory1> dxgiFactory;
        CreateDXGIFactory1(IID_PPV_ARGS(&dxgiFactory));
        int64_t lastTopologyCheckUs = TimeMicros();
        bool lastHdrActive = initHdr.isHdr;
        float lastSdrScale = initHdr.sdrWhiteScale;
        bool windowHidden = (sourceType == "window") && isWindowUnavailable(targetHwnd);
        if (windowHidden) mailbox.setBlack(true);
        int64_t restoredAtUs = 0;
        bool gotFrameSinceRestore = true;
        int64_t lastRebindCheckUs = 0;
        int64_t lastDxgiPublishUs = 0;
        int screenErrCount = 0;
        const int64_t capMinIntervalUs = static_cast<int64_t>(frameIntervalUs * 0.75);

        while (running && !rebuild) {
            if (FAILED(d3dDevice->GetDeviceRemovedReason())) {
                rebuild = true;
                break;
            }
            const int64_t loopNowUs = TimeMicros();
            if ((loopNowUs - lastTopologyCheckUs) >= 1000000) {
                lastTopologyCheckUs = loopNowUs;
                if (sourceType == "screen" && dxgiFactory && !dxgiFactory->IsCurrent()) {
                    dxgiFactory.Reset();
                    CreateDXGIFactory1(IID_PPV_ARGS(&dxgiFactory));
                    ComPtr<IDXGIAdapter1> newAdapter;
                    ComPtr<IDXGIOutput1> newOutput;
                    HMONITOR newMon = nullptr;
                    uint32_t nw = 0, nh = 0;
                    if (findMonitorAdapter(sourceId, newAdapter, newOutput, newMon, nw, nh)) {
                        output = newOutput;
                        monitor = newMon;
                    }
                    if (capture && std::strcmp(capture->backendName(), "dxgi") == 0 && output) {
                        capture.reset();
                        auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
                        bool isHdr = false;
                        if (dxgi->init(isHdr)) {
                            dxgi->setHdrMode(lastHdrActive || isHdr, lastSdrScale);
                            capture = std::move(dxgi);
                            keyHub.requestImmediate();
                        }
                    }
                }
                HMONITOR curMon = (sourceType == "window" && targetHwnd)
                    ? MonitorFromWindow(targetHwnd, MONITOR_DEFAULTTONEAREST)
                    : monitor;
                const MonitorHdrInfo curHdr = queryMonitorHdrInfo(curMon);
                sdrWhiteScale.store(curHdr.sdrWhiteScale, std::memory_order_relaxed);
                if (curHdr.isHdr != lastHdrActive || std::abs(curHdr.sdrWhiteScale - lastSdrScale) > 0.01f) {
                    lastHdrActive = curHdr.isHdr;
                    lastSdrScale = curHdr.sdrWhiteScale;
                    if (capture) capture->setHdrMode(lastHdrActive, lastSdrScale);
                    std::fprintf(stderr, "[NativePub] hdr_update hdr=%d sdrWhiteScale=%.2f\n",
                        lastHdrActive ? 1 : 0, lastSdrScale);
                }
            }
            if (sourceType == "window") {
                const bool nowHidden = isWindowUnavailable(targetHwnd);
                if (nowHidden) {
                    if (!windowHidden) {
                        windowHidden = true;
                        mailbox.setBlack(true);
                    }
                    if (capture) {
                        ComPtr<ID3D11Texture2D> staleTex;
                        uint32_t staleW = 0, staleH = 0;
                        if (capture->acquire(staleTex, staleW, staleH, 0) == CaptureStatus::ok) {
                            capture->releaseFrame();
                        }
                    }
                    const int64_t nowUs = TimeMicros();
                    if ((!targetHwnd || !IsWindow(targetHwnd)) && (nowUs - lastRebindCheckUs) >= 400000) {
                        lastRebindCheckUs = nowUs;
                        DWORD newPid = 0;
                        HWND reopened = findObsWindow(sourceId, newPid);
                        if (reopened && !isWindowUnavailable(reopened)) {
                            targetHwnd = reopened;
                            capture.reset();
                            auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                            if (wgc->init(targetHwnd, nullptr, lastHdrActive)) capture = std::move(wgc);
                            if (shareAudio && audioRing && newPid && newPid != targetPid) {
                                targetPid = newPid;
                                if (wasapi) wasapi->stop();
                                wasapi = std::make_unique<WasapiCaptureThread>(audioRing, targetPid,
                                    [&](const float* pcm, size_t samples) { udpServer.pushAudioPcmFloat(pcm, samples); });
                                wasapi->start();
                            }
                            continue;
                        }
                    }
                    Sleep(16);
                    continue;
                }
                if (windowHidden) {
                    windowHidden = false;
                    restoredAtUs = TimeMicros();
                    gotFrameSinceRestore = false;
                    keyHub.requestImmediate();
                }
            }

            ComPtr<ID3D11Texture2D> tex;
            uint32_t fw = 0, fh = 0;
            const auto status = capture ? capture->acquire(tex, fw, fh, acquireWaitMs) : CaptureStatus::error;
            if (status == CaptureStatus::hdrFallback) {
                capture.reset();
                auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                if (wgc->init(sourceType == "window" ? targetHwnd : nullptr, sourceType == "screen" ? monitor : nullptr, lastHdrActive)) {
                    capture = std::move(wgc);
                    keyHub.requestImmediate();
                    continue;
                }
                rebuild = true;
                mailbox.notifyAll();
                break;
            }
            if (sourceType == "window") {
                if (status == CaptureStatus::ok && tex) {
                    gotFrameSinceRestore = true;
                } else if (status == CaptureStatus::error || (!gotFrameSinceRestore && (TimeMicros() - restoredAtUs) >= 250000)) {
                    restoredAtUs = TimeMicros();
                    capture.reset();
                    auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                    if (wgc->init(targetHwnd, nullptr, lastHdrActive)) {
                        capture = std::move(wgc);
                        keyHub.requestImmediate();
                    }
                    continue;
                }
            } else if (status == CaptureStatus::error) {
                ++screenErrCount;
                Sleep(std::min(200, 30 * screenErrCount));
                capture.reset();
                syncThreadDesktop();
                ComPtr<IDXGIAdapter1> newAdapter;
                ComPtr<IDXGIOutput1> newOutput;
                HMONITOR newMon = nullptr;
                uint32_t nw = 0, nh = 0;
                if (findMonitorAdapter(sourceId, newAdapter, newOutput, newMon, nw, nh)) {
                    output = newOutput;
                    monitor = newMon;
                }
                if (screenErrCount <= 3 && captureMethod == "dxgi" && output) {
                    auto dxgi = std::make_unique<DxgiCapture>(d3dDevice, d3dCtx, output);
                    bool isHdr = false;
                    if (dxgi->init(isHdr)) {
                        dxgi->setHdrMode(lastHdrActive || isHdr, lastSdrScale);
                        capture = std::move(dxgi);
                        keyHub.requestImmediate();
                        continue;
                    }
                }
                if (monitor) {
                    auto wgc = std::make_unique<WgcCapture>(d3dDevice, d3dCtx);
                    if (wgc->init(nullptr, monitor, lastHdrActive)) {
                        capture = std::move(wgc);
                        keyHub.requestImmediate();
                        continue;
                    }
                }
                continue;
            }
            if (status == CaptureStatus::ok && tex) {
                screenErrCount = 0;
                capturedFrames.fetch_add(1, std::memory_order_relaxed);
                const bool isDxgi = capture && std::strcmp(capture->backendName(), "dxgi") == 0;
                const int64_t nowCapUs = TimeMicros();
                if (!isDxgi || (nowCapUs - lastDxgiPublishUs) >= capMinIntervalUs) {
                    lastDxgiPublishUs = nowCapUs;
                    mailbox.publish(d3dDevice.Get(), d3dCtx.Get(), tex.Get(), fw, fh);
                }
                capture->releaseFrame();
            }
        }
        SetThreadExecutionState(ES_CONTINUOUS);
    };

    auto encodeLoop = [&] {
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        const double minIntervalUs = frameIntervalUs;
        constexpr int64_t kIdleHeartbeatUs = 200000; // 5 fps keepalive for minimized/static sources
        int64_t lastEncodeUs = 0;
        double nextTargetUs = 0.0;
        int64_t rateWindowStartUs = TimeMicros();
        uint64_t rateWindowBytes = 0;
        uint64_t diagLastCap = 0, diagLastEnc = 0;
        int64_t diagLastUs = TimeMicros();
        int64_t diagEncUsSum = 0;
        uint32_t diagEncCnt = 0;
        int64_t diagProcMinUs = INT64_MAX;
        int64_t diagProcMaxUs = 0;
        int64_t diagProcUsSum = 0;
        uint32_t diagProcCnt = 0;
        uint64_t lastEncodedSeq = 0;
        std::vector<uint8_t> encodedBytes;
        HdrToneMapper hdrToneMapper;
        int failures = 0;

        while (running && !rebuild) {
            if (udpServer.congestionBacklog()) {
                Sleep(2);
                continue;
            }
            ComPtr<ID3D11Texture2D> srcTex;
            uint32_t sw = 0, sh = 0;
            int64_t frameCapturedAtUs = 0;
            bool isNew = false;
            bool isBlack = false;
            bool immediateBlack = false;
            bool requestedKey = false;
            bool paceWait = false;
            int acquiredIdx = -1;
            {
                std::unique_lock lock(mailbox.mu);
                mailbox.cv.wait_for(lock, std::chrono::milliseconds(acquireWaitMs), [&] {
                    return !running || mailbox.seq != lastEncodedSeq || mailbox.needImmediateBlack;
                });
                if (!running) break;
                const int64_t nowCheckUs = TimeMicros();
                isBlack = mailbox.black;
                immediateBlack = mailbox.needImmediateBlack;
                requestedKey = keyHub.consume();
                if (isBlack) {
                    const bool needKeyNow = immediateBlack || requestedKey || (nowCheckUs - lastEncodeUs) >= kIdleHeartbeatUs;
                    if (needKeyNow && blackTex) {
                        mailbox.needImmediateBlack = false;
                        lastEncodedSeq = mailbox.seq;
                        srcTex = blackTex;
                        sw = kBlackW;
                        sh = kBlackH;
                    }
                } else if (mailbox.latestIdx >= 0) {
                    isNew = (mailbox.seq != lastEncodedSeq);
                    const bool elapsedOk = (static_cast<double>(nowCheckUs) + minIntervalUs * 0.25) >= nextTargetUs;
                    const bool heartbeatDue = !isNew && (nowCheckUs - lastEncodeUs) >= kIdleHeartbeatUs;
                    if ((isNew && elapsedOk) || heartbeatDue || requestedKey) {
                        acquiredIdx = mailbox.latestIdx;
                        mailbox.readingIdx = acquiredIdx;
                        lastEncodedSeq = mailbox.seq;
                        srcTex = mailbox.slots[acquiredIdx].tex;
                        sw = mailbox.slots[acquiredIdx].w;
                        sh = mailbox.slots[acquiredIdx].h;
                        frameCapturedAtUs = mailbox.slots[acquiredIdx].capturedAtUs;
                    } else if (isNew && !elapsedOk) {
                        paceWait = true;
                    }
                }
            }
            if (!srcTex || !sw || !sh) {
                if (paceWait) Sleep(1);
                continue;
            }

            const int64_t nowUs = TimeMicros();
            const bool needKey = requestedKey || immediateBlack;
            if (!isBlack && acquiredIdx >= 0) {
                const DXGI_FORMAT srcFmt = mailbox.slots[acquiredIdx].format;
                if (srcFmt == DXGI_FORMAT_R16G16B16A16_FLOAT || srcFmt == DXGI_FORMAT_R10G10B10A2_UNORM) {
                    if (ID3D11Texture2D* mapped = hdrToneMapper.convert(
                            d3dDevice.Get(), d3dCtx.Get(), srcTex.Get(), srcFmt, sw, sh,
                            sdrWhiteScale.load(std::memory_order_relaxed))) {
                        srcTex = mapped;
                    }
                }
            }
            previewPipe.publish(d3dDevice.Get(), d3dCtx.Get(), srcTex.Get(), sw, sh, nowUs);
            bool isKey = false;
            const int64_t pts90k = (nowUs * 9) / 100;
            const int64_t encStartUs = TimeMicros();
            const bool ok = encoder.encode(srcTex.Get(), sw, sh, pts90k, needKey, encodedBytes, isKey);
            const int64_t encDoneUs = TimeMicros();
            diagEncUsSum += (encDoneUs - encStartUs);
            diagEncCnt++;
            const int64_t procUs = frameCapturedAtUs > 0 ? (encDoneUs - frameCapturedAtUs) : (encDoneUs - encStartUs);
            if (procUs < diagProcMinUs) diagProcMinUs = procUs;
            if (procUs > diagProcMaxUs) diagProcMaxUs = procUs;
            diagProcUsSum += procUs;
            diagProcCnt++;
            if (acquiredIdx >= 0) {
                std::lock_guard lock(mailbox.mu);
                mailbox.readingIdx = -1;
            }
            if (!ok || encodedBytes.empty()) {
                // A few delayed packets are normal during hardware encoder startup.
                if (++failures >= 15) {
                    software = codec == kVideoCodecH264;
                    rebuild = true;
                }
                continue;
            }
            failures = 0;

            lastEncodeUs = nowUs;
            if (isNew && !isBlack) {
                const double nowD = static_cast<double>(nowUs);
                nextTargetUs = (nextTargetUs <= 0.0 || nowD - nextTargetUs > minIntervalUs)
                    ? (nowD + minIntervalUs)
                    : (nextTargetUs + minIntervalUs);
            }
            if (!isBlack) {
                rateWindowBytes += encodedBytes.size();
                const int64_t windowElapsedUs = nowUs - rateWindowStartUs;
                if (windowElapsedUs >= 500000) {
                    const int sentKbps = static_cast<int>((rateWindowBytes * 8000ULL) / static_cast<uint64_t>(windowElapsedUs));
                    bweHub.updateActualSentKbps(sentKbps);
                    rateWindowStartUs = nowUs;
                    rateWindowBytes = 0;
                }
            }
            encodedFrames.fetch_add(1, std::memory_order_relaxed);
            if (nowUs - diagLastUs >= 1000000) {
                const double dt = (nowUs - diagLastUs) / 1000000.0;
                const uint64_t curCap = capturedFrames.load(std::memory_order_relaxed);
                const uint64_t curEnc = encodedFrames.load(std::memory_order_relaxed);
                const double capFps = (curCap - diagLastCap) / dt;
                const double encFps = (curEnc - diagLastEnc) / dt;
                const double avgEncMs = diagEncCnt ? (diagEncUsSum / 1000.0 / diagEncCnt) : 0.0;
                const double procMinMs = diagProcCnt ? (diagProcMinUs / 1000.0) : 0.0;
                const double procMaxMs = diagProcCnt ? (diagProcMaxUs / 1000.0) : 0.0;
                const double procAvgMs = diagProcCnt ? (diagProcUsSum / 1000.0 / diagProcCnt) : 0.0;
                char dbuf[256];
                std::snprintf(dbuf, sizeof(dbuf), "%s %.0f->%.0f/%dfps %.1fms %s proc=%.2f/%.2f/%.2f",
                    capture ? capture->backendName() : "none", capFps,
                    encFps, fps, avgEncMs, encoder.actualEncoder().c_str(),
                    procMinMs, procMaxMs, procAvgMs);
                udpServer.setSenderDiag(dbuf);
                diagLastCap = curCap; diagLastEnc = curEnc; diagLastUs = nowUs;
                diagEncUsSum = 0; diagEncCnt = 0;
                diagProcMinUs = INT64_MAX; diagProcMaxUs = 0; diagProcUsSum = 0; diagProcCnt = 0;
            }
            udpServer.sendVideoFrame(encodedBytes.data(), encodedBytes.size(), static_cast<uint64_t>(nowUs), isKey);
            if (activeWebrtcPeers.load(std::memory_order_relaxed) > 0) {
                auto payload = EncodedImageBuffer::Create(encodedBytes.data(), encodedBytes.size());
                auto buf = make_ref_counted<EncodedPassthroughBuffer>(
                    std::move(payload),
                    isKey ? VideoFrameType::kVideoFrameKey : VideoFrameType::kVideoFrameDelta,
                    encoder.width(), encoder.height());
                auto frame = VideoFrame::Builder()
                    .set_video_frame_buffer(std::move(buf))
                    .set_timestamp_us(nowUs)
                    .build();
                videoSource->push(frame);
            }
        }
    };

    auto startVideo = [&] {
        if (obsMode) return;
        createBlackTexture();
        const auto hdr = queryMonitorHdrInfo(monitor);
        sdrWhiteScale.store(hdr.sdrWhiteScale, std::memory_order_relaxed);
        captureThread = std::thread(captureLoop, hdr);
        encodeThread = std::thread(encodeLoop);
    };
    auto joinVideo = [&] {
        mailbox.notifyAll();
        if (captureThread.joinable()) captureThread.join();
        if (encodeThread.joinable()) encodeThread.join();
    };
    startVideo();
    int attempts = 0;
    int64_t lastReset = 0;
    auto recoverVideo = [&] {
        joinVideo();
        const auto now = TimeMillis();
        if (now - lastReset > 30000) attempts = 0;
        lastReset = now;
        if (++attempts > 3) {
            sendFallback("显卡或编码器连续重建失败");
            running = false;
            return;
        }
        if (software || (attempts > 1 && codec == kVideoCodecH264)) videoEncoder = "x264";
        previewPipe.close();
        for (auto& slot : mailbox.slots) slot = {};
        mailbox.latestIdx = mailbox.readingIdx = -1;
        mailbox.black = mailbox.needImmediateBlack = false;
        blackTex.Reset();
        capture.reset();
        encoder.close();
        d3dCtx.Reset();
        d3dDevice.Reset();
        output.Reset();
        adapter.Reset();
        monitor = nullptr;
        const auto error = prepareVideo();
        if (!error.empty()) {
            std::fprintf(stderr, "[NativePub] rebuild failed: %s\n", error.c_str());
            return; // next stats tick retries
        }
        std::fprintf(stderr, "[NativePub] device/encoder rebuilt, encoder=%s\n", encoder.actualEncoder().c_str());
        out.send("{\"type\":\"rebuilt\",\"actualEncoder\":\"" + jsonEscape(encoder.actualEncoder()) + "\"}");
        keyHub.requestImmediate();
        rebuild = false;
        startVideo();
    };

    // 5. Signaling control loop on stdin
    std::map<std::string, std::unique_ptr<ViewerPeer>> peers;
    auto closePeerOnSignaling = [&](const std::string& id, const std::string& reason) {
        udpServer.removePeer(id);
        auto it = peers.find(id);
        if (it == peers.end()) return;
        it->second->stop();
        peers.erase(it);
        if (!reason.empty()) {
            out.send("{\"type\":\"peerEnded\",\"peerId\":\"" + jsonEscape(id) +
                "\",\"message\":\"" + jsonEscape(reason) + "\"}");
        }
    };

    while (running) {
        auto msg = readMessage();
        if (!msg) break;
        const std::string type = jsonGetString(*msg, "type").value_or("");
        if (type == "stop") break;
        if (type == "rebuildVideo" && !obsMode) {
            software = codec == kVideoCodecH264 && jsonGetBool(*msg, "software", false);
            rebuild = true;
            recoverVideo();
        } else if (type == "updateBitrate") {
            if (auto kbps = jsonGetInt(*msg, "bitrate")) bweHub.setUserTarget(static_cast<int>(*kbps));
        } else if (type == "checkFirstFrame") {
            const auto id = jsonGetString(*msg, "peerId").value_or("");
            signaling->PostTask([&, id] {
                auto it = peers.find(id);
                if (it == peers.end() || !it->second->pc) return;
                auto pc = it->second->pc;
                if (pc->peer_connection_state() == PeerConnectionInterface::PeerConnectionState::kConnected)
                    pc->GetStats(make_ref_counted<FirstFrameStats>(out, id).get());
            });
        } else if (type == "stats") {
            if (rebuild) recoverVideo();
            out.send("{\"type\":\"stats\",\"encodedFrames\":" + std::to_string(encodedFrames.load()) +
                ",\"configuredBitrate\":" + std::to_string(obsMode ? bitrate : encoder.bitrateKbps()) + "}");
        } else if (type == "obsReference" && obsMode) {
            obsReferenceWhite.setSource(jsonGetString(*msg, "monitorId").value_or(""),
                static_cast<int>(std::clamp<int64_t>(jsonGetInt(*msg, "sdrWhite").value_or(0), 0, 10000)));
        } else if (type == "requestKeyframe") {
            keyHub.requestImmediate();
        } else if (type == "openPeer") {
            const std::string peerId = jsonGetString(*msg, "peerId").value_or("");
            const bool loopback = jsonGetBool(*msg, "loopback", false);
            if (peerId.empty()) continue;
            signaling->PostTask([&, peerId, loopback] {
                closePeerOnSignaling(peerId, "");
                auto postFail = [&](std::string id, std::string reason) {
                    signaling->PostTask([&, id = std::move(id), reason = std::move(reason)] {
                        closePeerOnSignaling(id, reason);
                    });
                };
                const uint32_t udpSid = udpServer.port() ? udpServer.registerPeer(peerId) : 0;
                auto peer = std::make_unique<ViewerPeer>(peerId, loopback, out, postFail,
                    udpSid, udpServer.port(), udpServer.isAv1(), udpServer.hasAudio(), udpServer.isHevc(),
                    &activeWebrtcPeers);
                PeerConnectionInterface::RTCConfiguration config;
                config.bundle_policy = PeerConnectionInterface::kBundlePolicyMaxBundle;
                config.tcp_candidate_policy = PeerConnectionInterface::kTcpCandidatePolicyDisabled;
                auto res = factory->CreatePeerConnectionOrError(config, PeerConnectionDependencies(peer.get()));
                if (!res.ok()) {
                    udpServer.removePeer(peerId);
                    out.send("{\"type\":\"peerEnded\",\"peerId\":\"" + jsonEscape(peerId) +
                        "\",\"message\":\"" + jsonEscape(res.error().message()) + "\"}");
                    return;
                }
                peer->pc = res.MoveValue();
                BitrateSettings br;
                br.min_bitrate_bps = 300000;
                br.start_bitrate_bps = std::max(bitrate * 1000, 2000000);
                br.max_bitrate_bps = std::max(bitrate * 1000 * 2, 30000000);
                peer->pc->SetBitrate(br);
                RtpTransceiverInit vinit;
                vinit.direction = RtpTransceiverDirection::kSendOnly;
                RtpEncodingParameters vparam;
                vparam.active = true;
                vparam.max_framerate = static_cast<double>(fps);
                vparam.max_bitrate_bps = std::max(bitrate * 1000 * 2, 25000000);
                vinit.send_encodings.push_back(vparam);
                auto vtrans = videoTrack ? peer->pc->AddTransceiver(videoTrack, vinit) : RTCErrorOr<scoped_refptr<RtpTransceiverInterface>>(RTCError::OK());
                if (videoTrack) {
                    peer->markWebrtcActive();
                    if (vtrans.ok() && vtrans.value()->sender()) {
                        RtpParameters params = vtrans.value()->sender()->GetParameters();
                        params.degradation_preference = DegradationPreference::MAINTAIN_FRAMERATE_AND_RESOLUTION;
                        vtrans.value()->sender()->SetParameters(params);
                    }
                }
                if (audioTrack) {
                    RtpTransceiverInit ainit;
                    ainit.direction = RtpTransceiverDirection::kSendOnly;
                    RtpEncodingParameters aparam;
                    aparam.active = true;
                    aparam.network_priority = Priority::kHigh;
                    aparam.bitrate_priority = 4.0;
                    ainit.send_encodings.push_back(aparam);
                    peer->pc->AddTransceiver(audioTrack, ainit);
                }
                auto pcRef = peer->pc;
                peers[peerId] = std::move(peer);
                auto observer = make_ref_counted<PeerCreateOffer>(pcRef,
                    [postFail, peerId](std::string err) { postFail(peerId, std::move(err)); });
                pcRef->CreateOffer(observer.get(), {});
            });
        } else if (type == "answerPeer") {
            const std::string peerId = jsonGetString(*msg, "peerId").value_or("");
            const std::string sdp = jsonGetString(*msg, "sdp").value_or("");
            if (peerId.empty() || sdp.empty()) continue;
            signaling->PostTask([&, peerId, sdp] {
                auto it = peers.find(peerId);
                if (it == peers.end()) return;
                const auto udpInfo = screensh_udpfec::parseSdpUdpFec(sdp);
                if (udpInfo.enabled && udpServer.port()) {
                    it->second->switchToUdpFec();
                    udpServer.activatePeer(peerId, udpInfo.endpoints);
                    return;
                }
                if (!it->second->pc) return;
                SdpParseError err;
                auto answer = CreateSessionDescription(SdpType::kAnswer, sdp, &err);
                if (!answer) { closePeerOnSignaling(peerId, err.description); return; }
                it->second->pc->SetRemoteDescription(std::move(answer), make_ref_counted<PeerSetDesc>(
                    [&, peerId](std::string msg) {
                        signaling->PostTask([&, peerId, msg = std::move(msg)] { closePeerOnSignaling(peerId, msg); });
                    },
                    [&]() { keyHub.requestImmediate(); }));
            });
        } else if (type == "closePeer") {
            const std::string peerId = jsonGetString(*msg, "peerId").value_or("");
            if (peerId.empty()) continue;
            signaling->PostTask([&, peerId] { closePeerOnSignaling(peerId, ""); });
        }
    }

    running = false;
    joinVideo();
    if (whipIngress) whipIngress->stop();
    if (wasapi) wasapi->stop();
    previewPipe.close();
    signaling->BlockingCall([&] {
        for (auto& [_, p] : peers) p->stop();
        peers.clear();
        audioTrack = nullptr;
        videoTrack = nullptr;
    });
    udpServer.stop();
    encoder.close();
    capture.reset();
    factory = nullptr;
    return 0;
}
