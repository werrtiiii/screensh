const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const app = path.resolve(__dirname, '..');
const runtime = path.join(app, '.runtime-probe');
const source = path.resolve(process.env.SCREENSH_WEBRTC_SOURCE || path.join(runtime, 'libwebrtc-m144', 'src'));
const ffmpeg = path.join(runtime, 'ffmpeg-sdk', 'ffmpeg-7.1.1');
const target = path.join(source, 'screensh');
const out = 'out/screensh';
const revision = 'b1800a61db8320af5c14456c13622d8b85b1ed39';
const label = '//screensh:screensh-direct-webrtc';
const gnExecutable = path.join(source, 'buildtools/win/gn.exe');

const exportsByLibrary = {
  'avcodec-61': ['avcodec_alloc_context3', 'avcodec_find_decoder', 'avcodec_find_decoder_by_name',
    'avcodec_flush_buffers', 'avcodec_free_context', 'avcodec_open2', 'avcodec_receive_frame',
    'avcodec_send_packet', 'av_new_packet', 'av_packet_alloc', 'av_packet_free', 'av_packet_unref'],
  'avutil-59': ['av_frame_alloc', 'av_frame_free', 'av_frame_unref', 'av_hwdevice_ctx_create',
    'av_hwframe_transfer_data', 'av_image_copy_to_buffer', 'av_image_get_buffer_size', 'av_log_set_level'],
};

function run(file, args, capture = false) {
  const result = spawnSync(file, args, { cwd:source, encoding:'utf8',
    stdio:capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
  if (result.status !== 0) throw result.error || Error(`${file} exited with status ${result.status}`);
  return result.stdout?.trim();
}

function buildNotice() {
  // Use the pinned upstream license mapping and GN dependency graph together.
  const generate = `
import sys, subprocess
sys.path.insert(0, "tools_webrtc/libs")
from generate_licenses import LicenseBuilder
gn, label, target, out = sys.argv[1:]
LicenseBuilder._run_gn = staticmethod(lambda directory, name: subprocess.check_output(
    [gn, "desc", directory, name, "--all", "--format=json", "--root-target=" + label]).decode("utf-8"))
LicenseBuilder([out], [label]).generate_license_text(target)
`;
  run(process.env.SCREENSH_WEBRTC_PYTHON || 'python.exe', ['-X', 'utf8', '-c', generate,
    gnExecutable, label, target, out]);
  const license = fs.readFileSync(path.join(target, 'LICENSE.md'), 'utf8');
  const patents = fs.readFileSync(path.join(source, 'PATENTS'), 'utf8');
  fs.writeFileSync(path.join(app, 'res', 'screensh-direct-webrtc-NOTICE.md'),
    `WebRTC source revision: ${revision}\n\n${license}\n# WebRTC PATENTS\n\n\`\`\`\n${patents}\n\`\`\`\n`);
}

function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Windows x64 required');
  if (run('git', ['rev-parse', 'HEAD'], true) !== revision) throw Error(`Expected WebRTC revision ${revision}`);
  if (!fs.existsSync(path.join(ffmpeg, 'libavutil', 'avconfig.h'))) throw Error('Build the FFmpeg direct decoder first');
  fs.mkdirSync(target, { recursive:true });
  for (const [input, output] of [
    ['direct-webrtc.BUILD.gn', 'BUILD.gn'],
    ['direct-webrtc-receiver.cpp', 'direct-webrtc-receiver.cpp'],
    ['direct-decoder.cpp', 'direct-decoder.cpp'],
  ]) fs.copyFileSync(path.join(app, 'native', input), path.join(target, output));
  for (const name of ['libavcodec', 'libavutil']) {
    fs.cpSync(path.join(ffmpeg, name), path.join(target, 'ffmpeg', name), { recursive:true,
      filter: file => fs.statSync(file).isDirectory() || file.endsWith('.h') });
  }
  // The static library normally exposes only WebRTC's own link test.
  const rootBuild = path.join(source, 'BUILD.gn');
  const gn = fs.readFileSync(rootBuild, 'utf8');
  const visibility = '      "//:webrtc_lib_link_test",';
  const receiver = '      "//screensh:screensh-direct-webrtc",';
  if (!gn.includes(receiver)) {
    if (!gn.includes(visibility)) throw Error('Cannot locate WebRTC library visibility');
    fs.writeFileSync(rootBuild, gn.replace(visibility, visibility + '\n' + receiver));
  }
  const rtpReceiver = path.join(source, 'video', 'rtp_video_stream_receiver2.cc');
  const rtpSource = fs.readFileSync(rtpReceiver, 'utf8').replaceAll('\r\n', '\n');
  const assemblyHook = '  RTC_DCHECK(frame);\n\n  const std::optional<RTPVideoHeader::GenericDescriptorInfo>& descriptor';
  if (!rtpSource.includes('[ScreenSh TRACE] webrtc_assembled')) {
    if (!rtpSource.includes(assemblyHook)) throw Error('Cannot locate WebRTC frame assembly hook');
    fs.writeFileSync(rtpReceiver, rtpSource.replace('#include <cstddef>', '#include <chrono>\n#include <cstdlib>\n#include <cstddef>')
      .replace(assemblyHook, `  RTC_DCHECK(frame);
  static const bool screensh_trace = std::getenv("SCREENSH_TRACE") != nullptr;
  if (screensh_trace) {
    const auto now = std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    std::fprintf(stderr, "[ScreenSh TRACE] webrtc_assembled rtp=%u epoch_us=%lld\\n",
                 frame->RtpTimestamp(), static_cast<long long>(now));
  }

  const std::optional<RTPVideoHeader::GenericDescriptorInfo>& descriptor`));
  }
  for (const [dll, symbols] of Object.entries(exportsByLibrary)) {
    const name = dll.split('-')[0];
    const def = path.join(target, name + '.def');
    fs.writeFileSync(def, `LIBRARY ${dll}.dll\nEXPORTS\n${symbols.join('\n')}\n`);
    run(process.env.SCREENSH_MSVC_LIB || 'lib.exe',
      ['/nologo', '/machine:x64', `/def:${def}`, `/out:${path.join(target, name + '.lib')}`]);
  }
  run(gnExecutable, ['gen', out, '--root-target=' + label]);
  run(path.join(source, 'third_party/ninja/ninja.exe'), ['-C', out, '-j', '6', 'screensh-direct-webrtc']);
  buildNotice();
  fs.copyFileSync(path.join(source, out, 'screensh-direct-webrtc.exe'), path.join(app, 'res', 'screensh-direct-webrtc.exe'));
  console.log('DIRECT_WEBRTC_BUILT');
}

try { build(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
