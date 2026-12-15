const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const app = path.resolve(__dirname, '..');
const sdk = path.join(app, '.runtime-probe', 'ffmpeg-sdk');
const version = '7.1.1';
const archive = path.join(sdk, `ffmpeg-${version}.tar.xz`);
const headers = path.join(sdk, `ffmpeg-${version}`);
const runtime = require('./ffmpeg-runtime.cjs').stageFfmpeg(app);
const output = path.join(app, 'res', 'screensh-direct-decoder.exe');
const source = path.join(app, 'native', 'receiver', 'direct-decoder-main.cpp');
const toneMapSource = path.join(app, 'native', 'common', 'hdr-tone-map.hpp');
const decoderHeaders = ['decoder-protocol.hpp', 'direct-decoder.hpp'].map(name => path.join(app, 'native', 'receiver', name));
const textureSource = path.join(app, 'native', 'shared-texture-handle.cpp');
const textureAddon = path.join(app, 'res', 'screensh-shared-texture.node');
const libraries = ['avcodec-61.dll', 'avutil-59.dll'].map(name => path.join(runtime, name));
const digest = '733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1';

async function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Windows x64 required');
  const inputs = [source, toneMapSource, ...decoderHeaders, textureSource, __filename, ...libraries];
  if ([output,textureAddon].every(binary=>fs.existsSync(binary) &&
    inputs.every(file=>fs.statSync(file).mtimeMs<=fs.statSync(binary).mtimeMs))) return;
  fs.mkdirSync(sdk, { recursive:true });
  if (!fs.existsSync(archive)) {
    const response = await fetch(`https://ffmpeg.org/releases/ffmpeg-${version}.tar.xz`, { signal:AbortSignal.timeout(60000) });
    if (!response.ok) throw Error(`FFmpeg source download failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('FFmpeg archive checksum mismatch');
    fs.writeFileSync(archive, bytes);
  }
  if (createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !== digest) throw Error('FFmpeg archive checksum mismatch');
  if (spawnSync('tar.exe', ['-xf', archive, '-C', sdk], { stdio:'inherit' }).status !== 0) throw Error('Cannot extract FFmpeg headers');
  // FFmpeg generates this public header at configure time. These two values
  // describe the Windows x64 target, not FFmpeg's optional build features.
  fs.writeFileSync(path.join(headers, 'libavutil', 'avconfig.h'), '#define AV_HAVE_BIGENDIAN 0\n#define AV_HAVE_FAST_UNALIGNED 1\n');
  const candidates = ['g++', 'C:/mingw64/bin/g++.exe', 'C:/msys64/mingw64/bin/g++.exe', 'C:/msys64/ucrt64/bin/g++.exe'];
  const compiler = candidates.find(exe => spawnSync(exe, ['--version'], { stdio:'ignore', windowsHide:true }).status === 0);
  if (!compiler) throw Error('Install MinGW-w64 to build the direct decoder');
  const pending = output + '.tmp';
  const result = spawnSync(compiler, ['-std=c++17', '-O2', '-static', '-D_WIN32_WINNT=0x0A00', '-I', headers, source, ...libraries, '-ldxguid', '-o', pending], { stdio:'inherit' });
  if (result.status !== 0) throw result.error || Error('Direct decoder build failed');
  fs.renameSync(pending, output);
  const addon = spawnSync(compiler, ['-std=c++17','-O2','-shared','-static','-DNAPI_VERSION=6',
    '-I',require('node-api-headers').include_dir,textureSource,'-o',textureAddon+'.tmp'],{stdio:'inherit'});
  if (addon.status !== 0) throw addon.error || Error('Shared texture addon build failed');
  fs.renameSync(textureAddon+'.tmp',textureAddon);
  console.log('DIRECT_DECODER_BUILT');
}

build().catch(error => { console.error(error.message); process.exitCode = 1; });
