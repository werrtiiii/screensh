const fs = require('node:fs');
const path = require('node:path');

const ffmpegResources = require('./ffmpeg-runtime.cjs').ffmpegFiles.map(name => 'ffmpeg/' + name);
const directWebrtcResources = [...ffmpegResources, 'screensh-direct-webrtc.exe', 'screensh-direct-publisher.exe', 'screensh-direct-webrtc-NOTICE.md'];
const requiredResources = ['easytier-core.exe', 'easytier-core-no-tun.exe', 'easytier-cli.exe', 'mediamtx.exe', 'wintun.dll', 'Packet.dll', 'screensh-process-audio.exe', 'lolping-hook-helper.exe', 'screensh-direct-decoder.exe', 'screensh-shared-texture.node', ...directWebrtcResources];

function collectResources(directory) {
  const files = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
  files.push(...ffmpegResources.filter(name => fs.existsSync(path.join(directory,name))));
  for (const required of requiredResources) {
    const actual = files.find(file => file.toLowerCase() === required.toLowerCase());
    if (!actual || fs.statSync(path.join(directory, actual)).size === 0) {
      throw new Error('Missing or empty native dependency: ' + path.join(directory, required));
    }
  }
  // Include companion DLLs/drivers, but not the unused res/mediamtx.yml.
  return files.filter(file => requiredResources.some(required => required.toLowerCase() === file.toLowerCase())
    || /\.(dll|sys)$/i.test(file)).sort();
}

module.exports = { collectResources, requiredResources, directWebrtcResources };
