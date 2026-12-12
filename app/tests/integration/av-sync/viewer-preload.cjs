// 复用真实产品 preload.js（含 electronAPI、sharedTexture 和 native-direct-port），额外暴露轻量同步时钟与事件上报接口。
require('../../../preload.js');
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('avSyncApi', {
  clockNow: () => ipcRenderer.sendSync('av-sync-clock-ping'),
  reportEvent: ev => ipcRenderer.send('av-sync-event', ev),
  onCommand: cb => {
    const fn = (_event, cmd) => cb(cmd);
    ipcRenderer.on('av-sync-command', fn);
    return () => ipcRenderer.removeListener('av-sync-command', fn);
  },
});
