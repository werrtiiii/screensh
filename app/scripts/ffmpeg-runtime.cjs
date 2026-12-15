const fs = require('node:fs');
const path = require('node:path');
const ffmpegFiles = ['avcodec-61.dll','avutil-59.dll','swresample-5.dll','libx264-164.dll','zlib.dll'];

function stageFfmpeg(app) {
  // Use the pinned binaries already in the checkout, including transitive imports.
  const source = path.resolve(app, '../obs-studio-node');
  const runtime = path.join(app, 'res', 'ffmpeg');
  fs.mkdirSync(runtime, {recursive:true});
  for (const file of ffmpegFiles) {
    const src = path.join(source,file), dst = path.join(runtime,file);
    if (!fs.statSync(src).size) throw Error('Empty FFmpeg runtime: ' + file);
    if (!fs.existsSync(dst) || !fs.readFileSync(src).equals(fs.readFileSync(dst))) fs.copyFileSync(src,dst);
  }
  return runtime;
}
module.exports = {stageFfmpeg, ffmpegFiles};
