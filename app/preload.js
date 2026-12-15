const { contextBridge, ipcRenderer, sharedTexture } = require('electron');
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+': (?:(?:[A-Za-z_$][\w$]*)?Error: )?/;
function cleanIpcError(error) {
  if (!error || typeof error !== 'object' || typeof error.message !== 'string') return error;
  const message = error.message.replace(IPC_ERROR_PREFIX, '');
  if (!message || message === error.message) return error;
  try {
    error.message = message;
    if (error.message === message) return error;
  } catch {}
  const copy = new Error(message, 'cause' in error ? { cause: error.cause } : undefined);
  copy.name = error.name;
  if (error.stack) copy.stack = error.stack;
  for (const key of Object.keys(error)) copy[key] = error[key];
  return copy;
}
const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args).catch(error => { throw cleanIpcError(error); });
sharedTexture?.setSharedTextureReceiver(async ({ importedSharedTexture }, id, generation, due, decodedAtMs, sourceUs) => {
  let frame;
  try {
    frame=importedSharedTexture.getVideoFrame();
    window.postMessage({type:'screensh-native-direct-texture',id,generation,due,decodedAtMs,sourceUs,frame},'*',[frame]);
  } finally { frame?.close(); importedSharedTexture.release(); }
});
let windowState;
ipcRenderer.on('window-state', (_event, state) => { windowState = state; });
contextBridge.exposeInMainWorld('electronAPI', {
  nativeTitlebarGlass: process.argv.includes('--screensh-native-glass'),
  onWindowState: callback => {
    if (windowState) callback(windowState);
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('window-state', handler);
    return () => ipcRenderer.removeListener('window-state', handler);
  },
  confirmStartup:()=>invoke('confirm-startup'),
  openWebLink: url => invoke('open-web-link',url),
  downloadChatFile: url => invoke('download-chat-file',url),
  getLolPing: id => invoke('lolping-get', id),
  saveLolPing: (id, config) => invoke('lolping-save', id, config),
  syncLolPing: context => invoke('lolping-sync', context),
  previewLolPing: (kind,id) => invoke('lolping-preview',kind,id),
  suspendLolPingInput: on => invoke('lolping-input-suspend',on),
  onLolPingStatus: callback => { const fn = (_event, data) => callback(data); ipcRenderer.on('lolping-status', fn); return () => ipcRenderer.removeListener('lolping-status', fn); },
  voiceDevices: () => invoke('voice-devices'),
  voiceStart: deviceId => invoke('voice-start', deviceId),
  voiceStop: () => invoke('voice-stop'),
  setVoiceTiming: active => invoke('set-voice-timing',active),
  accompanimentStart: sourceId => invoke('accompaniment-start', sourceId),
  accompanimentStop: () => invoke('accompaniment-stop'),
  accompanimentSources: () => invoke('accompaniment-sources'),
  onAccompanimentPCM: callback => { const handler = (_event, data) => callback(data); ipcRenderer.on('accompaniment-pcm', handler); return () => ipcRenderer.removeListener('accompaniment-pcm', handler); },
  onAccompanimentError: callback => { const handler = (_event, message) => callback(message); ipcRenderer.on('accompaniment-error', handler); return () => ipcRenderer.removeListener('accompaniment-error', handler); },
  onVoiceError: callback => { const fn = (_event, message) => callback(message); ipcRenderer.on('voice-error', fn); return () => ipcRenderer.removeListener('voice-error', fn); },
  setMemberSidebarCollapsed: collapsed => ipcRenderer.send('window-members-sidebar', collapsed),
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  startEasyTier: (roomId, peers, network) => invoke('start-easytier', roomId, peers, network),
  getTunnelMode: () => invoke('get-tunnel-mode'),
  openTunnelScope: ip => invoke('open-tunnel-scope',ip),
  canUseNativeDirectRelay: ()=>invoke('can-use-native-direct-relay'),
  openNativeDirectWatch: config=>invoke('open-native-direct-watch',config),
  openNativeDirectRelay: config=>invoke('open-native-direct-relay',config),
  answerNativeDirectRelay: config=>invoke('answer-native-direct-relay',config),
  closeNativeDirectRelay: id=>invoke('close-native-direct-relay',id),
  onNativeDirectRelayEnded: callback=>{
    const listener=(_event,value)=>callback(value);
    ipcRenderer.on('native-direct-relay-ended',listener);
    return ()=>ipcRenderer.removeListener('native-direct-relay-ended',listener);
  },
  closeNativeDirectWatch: id=>invoke('close-native-direct-watch',id),
  onNativeDirectEnded: callback=>{
    const listener=(_event,value)=>callback(value);
    ipcRenderer.on('native-direct-ended',listener);
    return ()=>ipcRenderer.removeListener('native-direct-ended',listener);
  },
  forwardTunnelPort: (id,protocol,port) => invoke('forward-tunnel-port',id,protocol,port),
  exposeTunnelPort: (id,host,port) => invoke('expose-tunnel-port',id,host,port),
  closeTunnelScope: id => invoke('close-tunnel-scope',id),
  testEasyTierPeer: peer => invoke('test-easytier-peer', peer),
  getEasyTierSettings: () => invoke('get-easytier-settings'),
  setEasyTierSettings: settings => invoke('set-easytier-settings',settings),
  pingMember: ip => invoke('ping-member', ip),
  getMemberRoutes: () => invoke('get-member-routes'),
  tryEnableIpv6: () => invoke('try-enable-ipv6'),
  getSavedServerPassword: (url, id) => invoke('get-saved-server-password', url, id),
  saveServerPassword: (url, id, password) => invoke('save-server-password', url, id, password),
  getLoginStartup: () => invoke('get-login-startup'),
  setLoginStartup: enabled => invoke('set-login-startup', enabled),
  checkForUpdate: () => invoke('check-for-update'),
  getUpdateSettings: () => invoke('get-update-settings'),
  setAutoUpdate: enabled => invoke('set-auto-update',enabled),
  getUpdateAcceleration: () => invoke('get-update-acceleration'),
  setUpdateAcceleration: value => invoke('set-update-acceleration',value),
  testUpdateAcceleration: customUrl => invoke('test-update-acceleration',customUrl),
  onUpdateState: callback => {const listener=(_event,state)=>callback(state);ipcRenderer.on('update-state',listener);return ()=>ipcRenderer.removeListener('update-state',listener);},
  downloadAndInstallUpdate: () => invoke('download-and-install-update'),
  getHardwareAcceleration: () => invoke('get-hardware-acceleration'),
  getVideoDiagnostics: () => invoke('get-video-diagnostics'),
  setHardwareAcceleration: enabled => invoke('set-hardware-acceleration', enabled),
  onUpdateProgress: callback => {
    const listener = (_event, percent) => callback(percent);
    ipcRenderer.on('update-progress', listener);
    return () => ipcRenderer.removeListener('update-progress', listener);
  },
  getScreens: previewType => invoke('get-screens', previewType),
  prewarmScreens: () => ipcRenderer.send('prewarm-screens'),
  checkVideoEncoder: encoder => invoke('check-video-encoder',encoder),
  getEncoderRecommendations: () => invoke('get-encoder-recommendations'),
  getExternalObsSettings: () => invoke('get-external-obs-settings'),
  connectExternalObs: settings => invoke('connect-external-obs',settings),
  inspectExternalObs: () => invoke('inspect-external-obs'),
  onShareEnded: callback => {const listener=(_event,message)=>callback(message);ipcRenderer.on('share-ended',listener);return ()=>ipcRenderer.removeListener('share-ended',listener);},
  startSharing: config => invoke('start-sharing', config),
  answerDirectShare: payload => invoke('direct-share-local-answer', payload),
  onDirectShareOffer: callback => { ipcRenderer.on('direct-share-local-offer', (_event, offer) => callback(offer)); },
  onDirectShareEnded: callback => { ipcRenderer.on('direct-share-local-ended', (_event, id) => callback(id)); },
  onDirectShareEncoderFallback: callback => { ipcRenderer.on('direct-share-encoder-fallback', () => callback()); },
  stopDirectShareOutput: id => invoke('stop-direct-share-output',id),
  startWebShareWhip: payload => invoke('start-web-share-whip', payload),
  stopWebShareWhip: () => invoke('stop-web-share-whip'),
  requestWebShareKeyframe: () => invoke('request-web-share-keyframe'),
  onWebShareWhipEnded: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('web-share-whip-ended', listener);
    return () => ipcRenderer.removeListener('web-share-whip-ended', listener);
  },
  startLocalSharePreview: (id,config) => invoke('start-local-share-preview',id,config),
  openLocalScenePreview: (id,config) => invoke('open-local-scene-preview',id,config),
  closeLocalScenePreview: id => invoke('close-local-scene-preview',id),
  answerLocalSharePreview: payload => invoke('answer-local-share-preview',payload),
  stopLocalSharePreview: id => invoke('stop-local-share-preview',id),
  onLocalSharePreview: (onOffer,onEnded) => {
    const offer = (_event,value) => onOffer(value), ended = (_event,value) => onEnded(value);
    ipcRenderer.on('local-preview-offer',offer); ipcRenderer.on('local-preview-ended',ended);
    return () => { ipcRenderer.removeListener('local-preview-offer',offer); ipcRenderer.removeListener('local-preview-ended',ended); };
  },
  stopSharing: () => invoke('stop-sharing'),
  updateDirectShareBitrate: bitrate => invoke('update-direct-share-bitrate',bitrate),
  leaveRuntime: () => invoke('leave-runtime'),
  onRuntimeError: callback => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('runtime-error', listener);
    return () => ipcRenderer.removeListener('runtime-error', listener);
  },
});
ipcRenderer.on('native-direct-port',(event,id)=>{
  window.postMessage({type:'screensh-native-direct-port',id},'*',event.ports);
});
