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

## 本机原始画面

`npm run build:obs-scene-preview` 将插件编译到随包 OBS 的插件目录。观看自己的内置共享时，开启「原始画面」会订阅 OBS 已渲染的场景纹理，经 Electron 共享纹理桥送入同一个视频轨道播放器。本机订阅与远端编码输出共用采集场景，各自独立结束。原始预览使用 D3D11 共享纹理。
