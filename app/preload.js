const { contextBridge, ipcRenderer, sharedTexture } = require('electron');
sharedTexture?.setSharedTextureReceiver(async ({ importedSharedTexture }, id, generation, due, decodedAtMs, sourceUs) => {
  let frame;
  try {
    frame=importedSharedTexture.getVideoFrame();
    window.postMessage({type:'screensh-native-direct-texture',id,generation,due,decodedAtMs,sourceUs,frame},'*',[frame]);
  } finally { frame?.close(); importedSharedTexture.release(); }
});
contextBridge.exposeInMainWorld('electronAPI', {
  nativeTitlebarGlass: process.argv.includes('--screensh-native-glass'),
  onWindowState: callback => { const handler = (_event, state) => callback(state); ipcRenderer.on('window-state', handler); return () => ipcRenderer.removeListener('window-state', handler); },
  confirmStartup:()=>ipcRenderer.invoke('confirm-startup'),
  openWebLink: url => ipcRenderer.invoke('open-web-link',url),
  downloadChatFile: url => ipcRenderer.invoke('download-chat-file',url),
  getLolPing: id => ipcRenderer.invoke('lolping-get', id),
  saveLolPing: (id, config) => ipcRenderer.invoke('lolping-save', id, config),
  syncLolPing: context => ipcRenderer.invoke('lolping-sync', context),
  previewLolPing: (kind,id) => ipcRenderer.invoke('lolping-preview',kind,id),
  suspendLolPingInput: on => ipcRenderer.invoke('lolping-input-suspend',on),
  onLolPingStatus: callback => { const fn = (_event, data) => callback(data); ipcRenderer.on('lolping-status', fn); return () => ipcRenderer.removeListener('lolping-status', fn); },
  voiceDevices: () => ipcRenderer.invoke('voice-devices'),
  voiceStart: deviceId => ipcRenderer.invoke('voice-start', deviceId),
  voiceStop: () => ipcRenderer.invoke('voice-stop'),
  setVoiceTiming: active => ipcRenderer.invoke('set-voice-timing',active),
  accompanimentStart: sourceId => ipcRenderer.invoke('accompaniment-start', sourceId),
  accompanimentStop: () => ipcRenderer.invoke('accompaniment-stop'),
  accompanimentSources: () => ipcRenderer.invoke('accompaniment-sources'),
  onAccompanimentPCM: callback => { const handler = (_event, data) => callback(data); ipcRenderer.on('accompaniment-pcm', handler); return () => ipcRenderer.removeListener('accompaniment-pcm', handler); },
  onAccompanimentError: callback => { const handler = (_event, message) => callback(message); ipcRenderer.on('accompaniment-error', handler); return () => ipcRenderer.removeListener('accompaniment-error', handler); },
  onVoiceError: callback => { const fn = (_event, message) => callback(message); ipcRenderer.on('voice-error', fn); return () => ipcRenderer.removeListener('voice-error', fn); },
  setMemberSidebarCollapsed: collapsed => ipcRenderer.send('window-members-sidebar', collapsed),
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  startEasyTier: (roomId, peers, network) => ipcRenderer.invoke('start-easytier', roomId, peers, network),
  getTunnelMode: () => ipcRenderer.invoke('get-tunnel-mode'),
  openTunnelScope: ip => ipcRenderer.invoke('open-tunnel-scope',ip),
  canUseNativeDirectRelay: ()=>ipcRenderer.invoke('can-use-native-direct-relay'),
  openNativeDirectWatch: config=>ipcRenderer.invoke('open-native-direct-watch',config),
  openNativeDirectRelay: config=>ipcRenderer.invoke('open-native-direct-relay',config),
  answerNativeDirectRelay: config=>ipcRenderer.invoke('answer-native-direct-relay',config),
  closeNativeDirectRelay: id=>ipcRenderer.invoke('close-native-direct-relay',id),
  onNativeDirectRelayEnded: callback=>{
    const listener=(_event,value)=>callback(value);
    ipcRenderer.on('native-direct-relay-ended',listener);
    return ()=>ipcRenderer.removeListener('native-direct-relay-ended',listener);
  },
  closeNativeDirectWatch: id=>ipcRenderer.invoke('close-native-direct-watch',id),
  onNativeDirectEnded: callback=>{
    const listener=(_event,value)=>callback(value);
    ipcRenderer.on('native-direct-ended',listener);
    return ()=>ipcRenderer.removeListener('native-direct-ended',listener);
  },
  forwardTunnelPort: (id,protocol,port) => ipcRenderer.invoke('forward-tunnel-port',id,protocol,port),
  exposeTunnelPort: (id,host,port) => ipcRenderer.invoke('expose-tunnel-port',id,host,port),
  closeTunnelScope: id => ipcRenderer.invoke('close-tunnel-scope',id),
  testEasyTierPeer: peer => ipcRenderer.invoke('test-easytier-peer', peer),
  getEasyTierSettings: () => ipcRenderer.invoke('get-easytier-settings'),
  setEasyTierSettings: settings => ipcRenderer.invoke('set-easytier-settings',settings),
  pingMember: ip => ipcRenderer.invoke('ping-member', ip),
  getMemberRoutes: () => ipcRenderer.invoke('get-member-routes'),
  tryEnableIpv6: () => ipcRenderer.invoke('try-enable-ipv6'),
  getSavedServerPassword: (url, id) => ipcRenderer.invoke('get-saved-server-password', url, id),
  saveServerPassword: (url, id, password) => ipcRenderer.invoke('save-server-password', url, id, password),
  getLoginStartup: () => ipcRenderer.invoke('get-login-startup'),
  setLoginStartup: enabled => ipcRenderer.invoke('set-login-startup', enabled),
  checkForUpdate: () => ipcRenderer.invoke('check-for-update'),
  getUpdateSettings: () => ipcRenderer.invoke('get-update-settings'),
  setAutoUpdate: enabled => ipcRenderer.invoke('set-auto-update',enabled),
  getUpdateAcceleration: () => ipcRenderer.invoke('get-update-acceleration'),
  setUpdateAcceleration: value => ipcRenderer.invoke('set-update-acceleration',value),
  testUpdateAcceleration: customUrl => ipcRenderer.invoke('test-update-acceleration',customUrl),
  onUpdateState: callback => {const listener=(_event,state)=>callback(state);ipcRenderer.on('update-state',listener);return ()=>ipcRenderer.removeListener('update-state',listener);},
  downloadAndInstallUpdate: () => ipcRenderer.invoke('download-and-install-update'),
  getHardwareAcceleration: () => ipcRenderer.invoke('get-hardware-acceleration'),
  getVideoDiagnostics: () => ipcRenderer.invoke('get-video-diagnostics'),
  setHardwareAcceleration: enabled => ipcRenderer.invoke('set-hardware-acceleration', enabled),
  onUpdateProgress: callback => {
    const listener = (_event, percent) => callback(percent);
    ipcRenderer.on('update-progress', listener);
    return () => ipcRenderer.removeListener('update-progress', listener);
  },
  getScreens: previewType => ipcRenderer.invoke('get-screens', previewType),
  prewarmScreens: () => ipcRenderer.send('prewarm-screens'),
  checkVideoEncoder: encoder => ipcRenderer.invoke('check-video-encoder',encoder),
  getEncoderRecommendations: () => ipcRenderer.invoke('get-encoder-recommendations'),
  getExternalObsSettings: () => ipcRenderer.invoke('get-external-obs-settings'),
  connectExternalObs: settings => ipcRenderer.invoke('connect-external-obs',settings),
  inspectExternalObs: () => ipcRenderer.invoke('inspect-external-obs'),
  onShareEnded: callback => {const listener=(_event,message)=>callback(message);ipcRenderer.on('share-ended',listener);return ()=>ipcRenderer.removeListener('share-ended',listener);},
  startSharing: config => ipcRenderer.invoke('start-sharing', config),
  answerDirectShare: payload => ipcRenderer.invoke('direct-share-local-answer', payload),
  onDirectShareOffer: callback => { ipcRenderer.on('direct-share-local-offer', (_event, offer) => callback(offer)); },
  onDirectShareEnded: callback => { ipcRenderer.on('direct-share-local-ended', (_event, id) => callback(id)); },
  onDirectShareEncoderFallback: callback => { ipcRenderer.on('direct-share-encoder-fallback', () => callback()); },
  stopDirectShareOutput: id => ipcRenderer.invoke('stop-direct-share-output',id),
  startWebShareWhip: payload => ipcRenderer.invoke('start-web-share-whip', payload),
  stopWebShareWhip: () => ipcRenderer.invoke('stop-web-share-whip'),
  requestWebShareKeyframe: () => ipcRenderer.invoke('request-web-share-keyframe'),
  onWebShareWhipEnded: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('web-share-whip-ended', listener);
    return () => ipcRenderer.removeListener('web-share-whip-ended', listener);
  },
  startLocalSharePreview: (id,config) => ipcRenderer.invoke('start-local-share-preview',id,config),
  openLocalScenePreview: (id,config) => ipcRenderer.invoke('open-local-scene-preview',id,config),
  closeLocalScenePreview: id => ipcRenderer.invoke('close-local-scene-preview',id),
  answerLocalSharePreview: payload => ipcRenderer.invoke('answer-local-share-preview',payload),
  stopLocalSharePreview: id => ipcRenderer.invoke('stop-local-share-preview',id),
  onLocalSharePreview: (onOffer,onEnded) => {
    const offer = (_event,value) => onOffer(value), ended = (_event,value) => onEnded(value);
    ipcRenderer.on('local-preview-offer',offer); ipcRenderer.on('local-preview-ended',ended);
    return () => { ipcRenderer.removeListener('local-preview-offer',offer); ipcRenderer.removeListener('local-preview-ended',ended); };
  },
  stopSharing: () => ipcRenderer.invoke('stop-sharing'),
  updateDirectShareBitrate: bitrate => ipcRenderer.invoke('update-direct-share-bitrate',bitrate),
  leaveRuntime: () => ipcRenderer.invoke('leave-runtime'),
  onRuntimeError: callback => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('runtime-error', listener);
    return () => ipcRenderer.removeListener('runtime-error', listener);
  },
});
ipcRenderer.on('native-direct-port',(event,id)=>{
  window.postMessage({type:'screensh-native-direct-port',id},'*',event.ports);
});
