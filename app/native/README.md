# Windows 直连接收器

Windows x64 的频道直连和本机预览使用同一个 `screensh-direct-webrtc.exe`。原生 libwebrtc 负责 ICE、RTP/RTCP、接收缓冲和播放调度。视频接入现有 FFmpeg 解码器，Opus 由 NetEQ 解码，输出交给应用现有的 GPU 纹理和 PCM 播放桥。

发行包使用 `app/res` 中通过 Git LFS 保存的接收器。更新接收器时，在 Windows x64 上准备带 C++ 工作负载的 VS 2022 Build Tools、Windows SDK、depot_tools 和同步过依赖的 [WebRTC m144 源码](https://github.com/webrtc-sdk/webrtc/tree/b1800a61db8320af5c14456c13622d8b85b1ed39)。将源码目录设置为 `SCREENSH_WEBRTC_SOURCE`。默认目录是 `app/.runtime-probe/libwebrtc-m144/src`。

在已配置 VS 与 depot_tools 的终端中，从 `app` 运行下列命令。`SCREENSH_MSVC_LIB` 和 `SCREENSH_WEBRTC_PYTHON` 可分别指定 `lib.exe` 和 Python 的绝对路径。

```powershell
npm run build:direct-decoder
npm run build:direct-webrtc
```

WebRTC 构建目录为 `out/screensh`。该目录使用以下 GN 参数。

```gn
is_debug = false
is_component_build = false
target_cpu = "x64"
symbol_level = 0
rtc_include_tests = false
rtc_build_examples = false
rtc_build_tools = false
rtc_enable_protobuf = false
```

构建更新接收器和依赖许可清单。安装包及便携包检查这两项资源，并在 OBS 运行库目录下启动接收器自检。

## OBS 发送端与逐帧诊断

将 `app/patches/obs-direct-low-latency.patch` 应用到 OBS Studio 31.1.2 源码根目录。构建 `obs-nvenc`、`obs-ffmpeg`、`obs-webrtc` 和 `libobs-winrt` 的 x64 目标。把前三个 DLL 复制到 `obs-studio-node/obs-plugins/64bit`，把 `libobs-winrt.dll` 复制到 `obs-studio-node`。设置 `SCREENSH_NVENC_TIGHT_VBV=0` 可以关闭约 1.5 帧容量的 VBV，同时保留低延迟取包。

运行直连延迟集成测试时，设置 `SCREENSH_TRACE=1` 可输出逐帧诊断。用 OBS `source_dts_us` 匹配时间最接近的 WGC `video_ns`，再用 PTS 关联 NVENC 和 WHIP。`first_rtp_send` 记录限速队列把该帧首个 RTP 包交给传输层的时刻。用 RTP 时间戳关联接收端组帧和 FFmpeg 输出，再用 `frame_id` 关联 Electron 向合成器提交画面的时刻。分机测试计算发送到组帧的单向耗时时需要同步两台机器的时钟。若需要测量显示器实际出光时间，需另行使用相机或光电传感器。

## 外部 OBS 的 HDR 亮度

OBS 按绝对亮度采集 HDR 桌面，接收端需要知道主播的 SDR 白点才能还原亮度。客户端通过 OBS WebSocket 只读查询当前场景中面积最大的显示器采集，`screensh-direct-publisher.exe` 每秒读取该显示器的 Windows SDR 白点，再写入码流（HEVC user data SEI、AV1 T.35 元数据，格式见 `common/hdr-tone-map.hpp`）。旧版接收端会忽略该元数据。码流中没有白点时，接收端使用 203 尼特。

修改色调映射后，从 `app` 运行 `node tests/integration/check-hdr-tone-map.cjs`。脚本用 10-bit PQ 和 HLG 色块码流检查 GPU、读回和软件解码三条路径，`--decoder` 可指定旧版解码器源码（单文件） 输出对照数据。`SCREENSH_VERIFY_HDR_LUMA=1` 会输出接收端实际使用的白点和亮度统计。

## 本机原始画面

`npm run build:obs-scene-preview` 将插件编译到随包 OBS 的插件目录。观看自己的内置共享时，开启「原始画面」会订阅 OBS 已渲染的场景纹理，经 Electron 共享纹理桥送入同一个视频轨道播放器。本机订阅与远端编码输出共用采集场景，各自独立结束。原始预览使用 D3D11 共享纹理。

## 源码布局

`native/` 下按模块拆分，每个头文件只负责一件事，入口 `main.cpp` 按顺序包含它们并编成一个可执行文件。

- `common/`：两端共用，`udp-fec.hpp`（UDP + Reed-Solomon FEC 与拥塞控制）、`hdr-tone-map.hpp`（HDR 色调映射与白点元数据）、`sdp-util.hpp`（`filterLoopbackSdp`）。
- `publisher/`：`screensh-direct-publisher.exe`。采集（`capture-dxgi.hpp`、`capture-wgc.hpp`）、HDR（`hdr-info.hpp`、`hdr-tone-mapper.hpp`）、编码（`gpu-encoder.hpp`、`video-encoder.hpp`、`bitrate-hub.hpp`）、声音采集（`audio-capture.hpp`）、UDP-FEC 服务端（`udp-fec-server.hpp`）、OBS WHIP 入口（`obs-whip-ingress.hpp`）、观众连接（`viewer-peer.hpp`）、自测和 `main.cpp`。
- `receiver/`：`screensh-direct-webrtc.exe`。解码（`direct-decoder.hpp`、`native-decoder.hpp`、`native-presenter.hpp`）、分流转发（`relay-bridge.hpp`、`relay-peer.hpp`）、声音（`audio-ring-buffer.hpp`、`wasapi-renderer.hpp`）、统计、自测和 `main.cpp`。
- `receiver/direct-decoder-main.cpp` 与同目录的 `decoder-protocol.hpp`、`direct-decoder.hpp` 同时编成独立的 `screensh-direct-decoder.exe`（`npm run build:direct-decoder`）。

`scripts/build-direct-webrtc.cjs` 把 `common`、`publisher`、`receiver` 三个目录原样复制进 WebRTC 源码树的 `screensh/`，GN 目标见 `direct-webrtc.BUILD.gn`。
