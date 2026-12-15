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
    'avcodec_find_encoder_by_name', 'avcodec_flush_buffers', 'avcodec_free_context', 'avcodec_open2',
    'avcodec_receive_frame', 'avcodec_receive_packet', 'avcodec_send_frame', 'avcodec_send_packet',
    'av_new_packet', 'av_packet_alloc', 'av_packet_free', 'av_packet_unref'],
  'avutil-59': ['av_buffer_ref', 'av_buffer_unref', 'av_frame_alloc', 'av_frame_free', 'av_frame_unref',
    'av_hwdevice_ctx_alloc', 'av_hwdevice_ctx_create', 'av_hwdevice_ctx_create_derived', 'av_hwdevice_ctx_init',
    'av_hwframe_ctx_alloc', 'av_hwframe_ctx_init', 'av_hwframe_get_buffer', 'av_hwframe_map', 'av_hwframe_transfer_data',
    'av_image_copy_to_buffer', 'av_image_get_buffer_size', 'av_log_set_level', 'av_opt_set', 'av_opt_set_int'],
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
  require('./ffmpeg-runtime.cjs').stageFfmpeg(app);
  if (!fs.existsSync(source)) throw Error('WebRTC m144 source not found. Set SCREENSH_WEBRTC_SOURCE to the synced checkout.');
  if (run('git', ['rev-parse', 'HEAD'], true) !== revision) throw Error(`Expected WebRTC revision ${revision}`);
  if (!fs.existsSync(path.join(ffmpeg, 'libavutil', 'avconfig.h'))) throw Error('Build the FFmpeg direct decoder first');
  fs.mkdirSync(target, { recursive:true });
  for (const [input, output] of [
    ['direct-webrtc.BUILD.gn', 'BUILD.gn'],
  ]) fs.copyFileSync(path.join(app, 'native', input), path.join(target, output));
  // Source folders keep their layout so the relative #include paths resolve.
  for (const folder of ['common', 'publisher', 'receiver']) {
    fs.rmSync(path.join(target, folder), { recursive:true, force:true });
    fs.cpSync(path.join(app, 'native', folder), path.join(target, folder), { recursive:true });
  }
  for (const name of ['libavcodec', 'libavutil']) {
    fs.cpSync(path.join(ffmpeg, name), path.join(target, 'ffmpeg', name), { recursive:true,
      filter: file => fs.statSync(file).isDirectory() || file.endsWith('.h') });
  }
  // The static library normally exposes only WebRTC's own link test.
  const rootBuild = path.join(source, 'BUILD.gn');
  const gn = fs.readFileSync(rootBuild, 'utf8');
  const visibility = '      "//:webrtc_lib_link_test",';
  const receiver = '      "//screensh:screensh-direct-webrtc",';
  const publisher = '      "//screensh:screensh-direct-publisher",';
  let updatedGn = gn;
  if (!updatedGn.includes(receiver)) {
    if (!updatedGn.includes(visibility)) throw Error('Cannot locate WebRTC library visibility');
    updatedGn = updatedGn.replace(visibility, visibility + '\n' + receiver);
  }
  if (!updatedGn.includes(publisher)) {
    updatedGn = updatedGn.replace(receiver, receiver + '\n' + publisher);
  }
  if (updatedGn !== gn) fs.writeFileSync(rootBuild, updatedGn);
  const rtpReceiver = path.join(source, 'video', 'rtp_video_stream_receiver2.cc');
  const timingSourcePath = path.join(source, 'modules', 'video_coding', 'timing', 'timing.cc');
  const timingSource = fs.readFileSync(timingSourcePath, 'utf8');
  if (timingSource.includes('max_playout_delay_(TimeDelta::Seconds(10))')) {
    fs.writeFileSync(timingSourcePath, timingSource.replace('max_playout_delay_(TimeDelta::Seconds(10))', 'max_playout_delay_(TimeDelta::Zero())'));
  }
  const delayManagerPath = path.join(source, 'modules', 'audio_coding', 'neteq', 'delay_manager.cc');
  const delayManagerSource = fs.readFileSync(delayManagerPath, 'utf8');
  if (delayManagerSource.includes('constexpr int kStartDelayMs = 80;')) {
    fs.writeFileSync(delayManagerPath, delayManagerSource.replace('constexpr int kStartDelayMs = 80;', 'constexpr int kStartDelayMs = 20;'));
  }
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
  const gnArgs = path.join(source, out, 'args.gn');
  fs.mkdirSync(path.dirname(gnArgs), { recursive:true });
  const currentArgs = fs.existsSync(gnArgs) ? fs.readFileSync(gnArgs, 'utf8') : '';
  const hevcArgs = currentArgs.replace(/^([ \t]*rtc_use_h265[ \t]*=[ \t]*)false\b/m, '$1true');
  const updatedArgs = /^\s*rtc_use_h265\s*=\s*true\b/m.test(hevcArgs)
    ? hevcArgs : hevcArgs + '\nrtc_use_h265 = true\n';
  if (updatedArgs !== currentArgs) fs.writeFileSync(gnArgs, updatedArgs);
  run(gnExecutable, ['gen', out, '--root-target=' + label]);
  run(path.join(source, 'third_party/ninja/ninja.exe'), ['-C', out, '-j', '6', 'screensh-direct-webrtc', 'screensh-direct-publisher']);
  buildNotice();
  fs.copyFileSync(path.join(source, out, 'screensh-direct-webrtc.exe'), path.join(app, 'res', 'screensh-direct-webrtc.exe'));
  fs.copyFileSync(path.join(source, out, 'screensh-direct-publisher.exe'), path.join(app, 'res', 'screensh-direct-publisher.exe'));
  console.log('DIRECT_WEBRTC_BUILT');
}

try { build(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
