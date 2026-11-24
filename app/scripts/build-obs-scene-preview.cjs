const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'native', 'obs-scene-preview.cpp');
const plugin = path.join(root, '..', 'obs-studio-node', 'obs-plugins', '64bit', 'screensh-scene-preview.dll');
const compilerPaths = ['g++', 'C:/mingw64/bin/g++.exe', 'C:/msys64/mingw64/bin/g++.exe',
  'C:/msys64/ucrt64/bin/g++.exe', 'C:/ProgramData/chocolatey/lib/mingw/tools/install/mingw64/bin/g++.exe'];

function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  const current = fs.statSync(plugin, {throwIfNoEntry:false});
  if (current && [source, __filename].every(file => fs.statSync(file).mtimeMs <= current.mtimeMs)) return;
  const compiler = compilerPaths.find(command =>
    spawnSync(command, ['--version'], {stdio:'ignore', windowsHide:true}).status === 0);
  if (!compiler) throw Error('Install MinGW-w64 to build the OBS scene preview plugin');
  const staged = plugin + '.tmp';
  const result = spawnSync(compiler, ['-std=c++17', '-O2', '-shared', '-static', source, '-ldxguid', '-o', staged],
    {stdio:'inherit', windowsHide:true});
  if (result.status !== 0) throw result.error || Error('OBS scene preview plugin build failed');
  fs.renameSync(staged, plugin);
  console.log('OBS_SCENE_PREVIEW_BUILT');
}

try { build(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
