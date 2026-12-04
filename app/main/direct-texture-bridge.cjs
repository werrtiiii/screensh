const path = require('node:path');
const fs = require('node:fs');
const { sharedTexture, app } = require('electron');

let cachedGpuId;
async function getActiveGpuAdapterId() {
  if (cachedGpuId !== undefined) return cachedGpuId;
  if (process.platform !== 'win32' || !app?.getGPUInfo) return cachedGpuId = '';
  try {
    const info = await app.getGPUInfo('basic');
    const devices = Array.isArray(info?.gpuDevice) ? info.gpuDevice : [];
    const active = devices.find(d => d?.active && d.vendorId && d.deviceId) ||
      devices.find(d => d?.vendorId && d.deviceId);
    if (active) {
      cachedGpuId = `${Number(active.vendorId).toString(16)}:${Number(active.deviceId).toString(16)}`;
      return cachedGpuId;
    }
  } catch {}
  return cachedGpuId = '';
}

function createDirectTextureBridge(sender) {
  if (process.platform !== 'win32' || !sharedTexture || !app?.isHardwareAccelerationEnabled()) return;
  const root = app.isPackaged ? process.resourcesPath : path.resolve(__dirname,'../res');
  const filename = path.join(root,'screensh-shared-texture.node');
  if (!fs.existsSync(filename)) return;
  let handles;
  try { handles=require(filename); }
  catch (error) { console.warn('[Direct texture]',error.message); return; }
  const ntHandle = Buffer.allocUnsafe(8);
  return async (id, unit, release) => {
    const { pid,handle,codedWidth,codedHeight }=unit.texture;
    const duplicate=handles.duplicate(pid,handle);
    ntHandle.writeBigUInt64LE(duplicate);
    const colors=unit.flags&4 ? 'bt709' : 'smpte170m';
    const pixelFormat=unit.texture.pixelFormat ?? 'nv12';
    let imported;
    try {
      imported=sharedTexture.importSharedTexture({textureInfo:{
        pixelFormat,handle:{ntHandle},codedSize:{width:codedWidth,height:codedHeight},
        visibleRect:{x:0,y:0,width:unit.width,height:unit.height},timestamp:unit.timestampUs,
        colorSpace:pixelFormat==='nv12'
          ? {primaries:colors,transfer:colors,matrix:colors,range:unit.flags&2?'full':'limited'}
          : {primaries:'bt709',transfer:'iec61966-2-1',matrix:'rgb',range:'full'},
      },allReferencesReleased:release});
    } finally { handles.close(duplicate); }
    try {
      await sharedTexture.sendSharedTexture({frame:sender.mainFrame,importedSharedTexture:imported},id,unit.generation,unit.due,unit.decodedAtMs,unit.sourceUs ?? null);
    } finally { imported.release(); }
  };
}

module.exports = { createDirectTextureBridge, getActiveGpuAdapterId };
