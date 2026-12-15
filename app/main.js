const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, safeStorage, desktopCapturer, utilityProcess, MessageChannelMain } = require('electron');
const { shell } = require('electron');
ipcMain.handle('download-chat-file',(event,value)=>{
  requireMainWindow(event);const url=new URL(value);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!/^\/chat-files\/[a-f0-9-]{36}$/.test(url.pathname))throw Error('无效的聊天文件地址');
  event.sender.downloadURL(url.href);
});
ipcMain.handle('open-web-link',async (_event,value)=>{
  if(typeof value!=='string'||value.length>2048)throw new Error('无效的网页地址');
  const url=new URL(value);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('仅支持 HTTP 或 HTTPS 网页地址');
  await shell.openExternal(url.href);
});
const { desktopSources, attachCapturePreviews } = require('./main/capture-sources');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { isIPv4 } = require('net');
const { randomInt, randomUUID } = require('crypto');
const { ManagedProcess } = require('./main/managed-process');
const {createWindowState,setMemberSidebarCollapsed,MIN_WINDOW_WIDTH,COMPACT_WINDOW_WIDTH,MIN_WINDOW_HEIGHT}=require('./main/window-state.cjs');
let localStoragePaths;
function reportStartupError(error){
  const message=error?.message||String(error);let log='';
  try{const directory=path.join(localStoragePaths?.root||app.getPath('userData'),'logs');fs.mkdirSync(directory,{recursive:true});log=path.join(directory,'startup.log');fs.appendFileSync(log,`${new Date().toISOString()} ${String(error?.stack||message).slice(0,6000)}\n`);}
  catch{}
  console.error('[Startup]',message);require('electron').dialog.showErrorBox('ScreenSh 启动失败',message+(log?'\n\n启动日志：'+log:''));app.exit(1);
}
if(typeof app.setPath==='function'&&typeof app.getName==='function'){
  try{localStoragePaths=require('./main/local-storage.cjs').configureLocalStorage(app,{developmentDir:__dirname,legacyUpdates:path.join(require('electron-updater/out/AppAdapter').getAppCacheDir(),'screensh-updater')});}
  catch(error){reportStartupError(error);throw error;}
}
let easytierSettings;
async function getEasyTierSettings(){const {normalizeEasyTierSettings}=await import('./renderer/easytier-options.mjs');return easytierSettings ||= require('./main/easytier-settings.cjs').createEasyTierSettings({file:path.join(app.getPath('userData'),'easytier-settings.json'),normalize:normalizeEasyTierSettings});}
const { ScreenObsRuntime:ObsEngine } = require('./main/screen-obs-runtime.cjs');
const renderingConfigPath = path.join(app.getPath('userData'), 'rendering.json');
let hardwareAccelerationEnabled = true;
try {
  const config = JSON.parse(fs.readFileSync(renderingConfigPath, 'utf8'));
  hardwareAccelerationEnabled = config.hardwareAcceleration !== false;
} catch {}

// Hardware acceleration is enabled by default; an explicit opt-out uses
// software rendering on Windows installations with GPU runtime issues.
if (!hardwareAccelerationEnabled && typeof app.disableHardwareAcceleration === 'function') app.disableHardwareAcceleration();
if (!hardwareAccelerationEnabled && app.commandLine?.appendSwitch) {
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
}
let updater = null;
function getUpdater() {
  if (!updater) {
    updater = new (require('./main/portable-updater.cjs').PortableUpdater)();
    if(localStoragePaths?.hasLock)require('./main/local-storage.cjs').configureUpdateStorage(updater,localStoragePaths.updates);
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
  }
  return updater;
}

let mainWindow, obs, virtualIp, generation = 0, quitting = false;
let trayController, quitReady = false, quitPromise;
let shareStart = null, shareStop = null, shareCleanup = null, runtimeLeave = null;
let directOutputs;
const resource = name => path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, "./res"), name);
const audioTiming=require('./main/audio-timing.cjs').createAudioTiming({exe:resource('screensh-media-udp.exe'),getProcesses:()=>app.getAppMetrics()});
ipcMain.handle('set-voice-timing',(event,active)=>{requireMainWindow(event);return audioTiming.setActive(active);});
let lolping;
function getLolPing() {
  if (!lolping) {
    const { LolPingRuntime } = require('./lolping/runtime.cjs');
    lolping = new LolPingRuntime({ file: path.join(app.getPath('userData'), 'lolping.json'), helper: resource('lolping-hook-helper.exe'),
      transportFactory:options=>new (require('./lolping/easytier.cjs').EasyTierLolPing)({...options,forwarder:tunnelForwarder}),
      send: (channel, data) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data); } });
  }
  return lolping;
}
function requireMainWindow(event) { if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('无效的窗口'); }
ipcMain.handle('lolping-get', (event, serverId) => { requireMainWindow(event); return getLolPing().get(serverId); });
ipcMain.handle('lolping-save', (event, serverId, config) => { requireMainWindow(event); return getLolPing().save(serverId, config); });
ipcMain.handle('lolping-sync', (event, context) => { requireMainWindow(event); return context ? getLolPing().sync({ ...context, virtualIp, noTun:!!easytierRpc?.noTun }) : lolping?.stop(); });
ipcMain.handle('lolping-preview', (event, kind, id) => { requireMainWindow(event); return getLolPing().preview(kind,id); });
ipcMain.handle('lolping-input-suspend', (event, on) => { requireMainWindow(event); getLolPing().suspendInput(on); });
function failure(message) {
  console.error(message);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('runtime-error', message);
}
const easytierFirewall = require('./main/easytier-firewall.cjs').createEasyTierFirewall({
  installRoot: app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname,
  backupDirectory: path.join(localStoragePaths?.root || app.getPath('userData'), 'logs', 'firewall'),
});
const easytier = new ManagedProcess('EasyTier', message => { failure(message); void easytierFirewall.cleanup(); });
async function stopEasyTier() {
  try { await easytier.stop(); }
  finally { await easytierFirewall.cleanup(); }
}
const mediamtx = new ManagedProcess('MediaMTX', failure);
const externalObsSettings=require('./main/external-obs-settings.cjs').createExternalObsSettings({file:path.join(app.getPath('userData'),'external-obs.json'),safeStorage});
const externalObs=new (require('./main/external-obs.cjs').ExternalObs)({
  getCredentials:()=>externalObsSettings.credentials(),
  recoveryFile:path.join(app.getPath('userData'),'external-obs-recovery.json'),
  onEnded:notice=>{
    mainWindow?.webContents.send('share-ended',notice);void stopShare().catch(error=>mainWindow?.webContents.send('share-ended',{...notice,message:error.message}));
  },
});
let externalObsSettingsRevision=0;
ipcMain.handle('get-external-obs-settings',event=>{requireMainWindow(event);return externalObsSettings.get();});
ipcMain.handle('connect-external-obs',async(event,value)=>{
  requireMainWindow(event);if(shareStart||externalObs.active)throw Error('请先停止共享再修改 OBS 连接');
  const revision=++externalObsSettingsRevision,credentials=externalObsSettings.credentials(value),status=await externalObs.inspect(credentials);
  if(revision!==externalObsSettingsRevision||shareStart||externalObs.active)throw Error('OBS 连接检查已取消');externalObsSettings.save(credentials);return status;
});
ipcMain.handle('inspect-external-obs',event=>{requireMainWindow(event);return externalObs.inspect();});
let sharePacer=null;
let relayPublisher=null;
const peerTester = require('./main/peer-test').createPeerTester(resource('easytier-core.exe'));
const memberPinger = require('./main/member-ping.cjs').createMemberPinger();
ipcMain.handle('ping-member', (event, ip) => {requireMainWindow(event);return memberLatency.ping(ip);});
let easytierRpc=null;
const {allocateRpcPortal,createMemberRoutes}=require('./main/member-routes.cjs');
const memberRoutes=createMemberRoutes({exe:resource('easytier-cli.exe'),getContext:()=>easytier.child?.exitCode===null&&virtualIp?easytierRpc:null});
const tunnelForwarder=require('./main/tunnel-forwarder.cjs').createTunnelForwarder({exe:resource('easytier-cli.exe'),getContext:()=>easytier.child?.exitCode===null&&virtualIp?easytierRpc:null});
const {createNativeDirectWatch,canUseNativeDirectRelay}=require('./main/native-direct-watch.cjs');
const nativeDirectWatch=createNativeDirectWatch({utilityProcess,MessageChannelMain,forwarder:tunnelForwarder,readRoutes:()=>memberRoutes.read()});
ipcMain.handle('can-use-native-direct-relay',()=>canUseNativeDirectRelay());
ipcMain.handle('open-native-direct-watch',(event,{id,sdp,host,relayTransport,fromRelay,initialGain}={})=>{
  requireMainWindow(event);
  const {isPrivateVirtualIp}=require('./main/virtual-address.cjs');
  const local=host==='127.0.0.1'&&directOutputs?.isLocal(id);
  if(process.platform!=='win32'||runtimeLeave||quitting||!virtualIp||(!local&&!isPrivateVirtualIp(host))||
    typeof id!=='string'||!(/^[a-f0-9-]{36}$/i.test(id))||typeof sdp!=='string'||sdp.length>65536)throw Error('原生直连不可用');
  return nativeDirectWatch.open({id,sdp,host,initialGain:Number.isFinite(initialGain)?initialGain:0,virtualIp:local?host:virtualIp,noTun:!local&&!!easytierRpc?.noTun,sender:event.sender,relayTransport:!local&&relayTransport===true,fromRelay:fromRelay===true});
});
const directMediaId=id=>typeof id==='string' && /^[a-f0-9-]{36}$/i.test(id);
ipcMain.handle('open-native-direct-relay',(event,{id,upstream,host}={})=>{
  requireMainWindow(event);
  if (process.platform!=='win32'||runtimeLeave||quitting||!virtualIp||!directMediaId(id)||!directMediaId(upstream)||
    !require('./main/virtual-address.cjs').isPrivateVirtualIp(host)) throw Error('直连分流不可用');
  return nativeDirectWatch.openRelay({id,upstream,host,virtualIp,noTun:!!easytierRpc?.noTun,sender:event.sender});
});
ipcMain.handle('answer-native-direct-relay',(event,{id,sdp}={})=>{
  requireMainWindow(event);
  if (!directMediaId(id)||typeof sdp!=='string'||sdp.length>65536) throw Error('无效的分流媒体描述');
  return nativeDirectWatch.answerRelay(id,sdp);
});
ipcMain.handle('close-native-direct-relay',(event,id)=>{
  requireMainWindow(event);
  if (directMediaId(id)) nativeDirectWatch.closeRelay(id);
});
ipcMain.handle('close-native-direct-watch',(event,id)=>{
  requireMainWindow(event);if(typeof id==='string')nativeDirectWatch.close(id);
});
const memberProbe=require('./main/member-probe.cjs').createMemberProbe({getContext:()=>easytier.child?.exitCode===null&&virtualIp?easytierRpc:null,forwarder:tunnelForwarder});
const memberLatency=require('./main/member-latency.cjs').createMemberLatency({getContext:()=>easytier.child?.exitCode===null&&virtualIp?easytierRpc:null,probe:memberProbe,pinger:memberPinger,routes:memberRoutes});
ipcMain.handle('get-tunnel-mode',event=>{requireMainWindow(event);return easytierRpc?.noTun?'no-tun':'tun';});
ipcMain.handle('open-tunnel-scope',(event,ip)=>{requireMainWindow(event);return tunnelForwarder.open(ip);});
ipcMain.handle('forward-tunnel-port',(event,id,protocol,port)=>{requireMainWindow(event);return tunnelForwarder.forward(id,protocol,port);});
ipcMain.handle('expose-tunnel-port',(event,id,host,port)=>{requireMainWindow(event);return tunnelForwarder.expose(id,host,port);});
ipcMain.handle('close-tunnel-scope',(event,id)=>{requireMainWindow(event);return tunnelForwarder.close(id);});
ipcMain.handle('get-member-routes',event=>{requireMainWindow(event);return memberRoutes.read();});
const savedPasswords = require('./main/saved-passwords.cjs').createSavedPasswords(path.join(app.getPath('userData'), 'server-passwords.json'), safeStorage);
const loginStartup = require('./main/login-startup.cjs').createLoginStartup({ exe: process.execPath, appPath: __dirname, packaged: app.isPackaged });
ipcMain.handle('get-saved-server-password', (_event, url, id) => savedPasswords.get(url, id));
ipcMain.handle('save-server-password', (_event, url, id, password) => savedPasswords.set(url, id, password));
ipcMain.handle('get-login-startup', () => loginStartup.get());
ipcMain.handle('set-login-startup', (_event, enabled) => loginStartup.set(enabled));
ipcMain.handle('get-hardware-acceleration', () => hardwareAccelerationEnabled);
ipcMain.handle('get-video-diagnostics', event => {
  requireMainWindow(event);
  return { hardwareDecodeAvailable: app.getGPUFeatureStatus().video_decode === 'enabled',
    publisher: obs?.stats?.() || null, udp: relayPublisher?.stats?.() || (sharePacer ? [sharePacer.stats()] : []) };
});
ipcMain.handle('set-hardware-acceleration', (_event, enabled) => {
  if (typeof enabled !== 'boolean') throw new Error('无效的硬件加速设置');
  fs.mkdirSync(path.dirname(renderingConfigPath), { recursive: true });
  fs.writeFileSync(renderingConfigPath + '.tmp', JSON.stringify({ hardwareAcceleration: enabled }, null, 2), { mode: 0o600 });
  fs.renameSync(renderingConfigPath + '.tmp', renderingConfigPath);
  hardwareAccelerationEnabled = enabled;
  return enabled;
});
ipcMain.handle('test-easytier-peer', (event, peer) => {requireMainWindow(event);return peerTester.test(peer);});
ipcMain.handle('get-easytier-settings',async event=>{requireMainWindow(event);return (await getEasyTierSettings()).get();});
ipcMain.handle('set-easytier-settings',async(event,value)=>{requireMainWindow(event);return (await getEasyTierSettings()).set(value);});
const ipv6Network=require('./main/ipv6-network.cjs').createIpv6Network({getEasyTierDisabled:async()=>(await getEasyTierSettings()).get().disableIpv6});
ipcMain.handle('try-enable-ipv6',event=>{requireMainWindow(event);return ipv6Network.run();});
const fetchUpdate=require('./main/update-fetch.cjs');
const updateAcceleration=require('./main/update-acceleration.cjs').createUpdateAcceleration({file:path.join(app.getPath('userData'),'update-acceleration.json'),repository:require('./update-config.json').repository,fetchFile:fetchUpdate});
ipcMain.handle('get-update-acceleration',event=>{requireMainWindow(event);return updateAcceleration.get();});
ipcMain.handle('set-update-acceleration',(event,value)=>{requireMainWindow(event);return updateAcceleration.set(value);});
ipcMain.handle('test-update-acceleration',(event,customUrl)=>{requireMainWindow(event);return updateAcceleration.test(customUrl);});
let updateWindow;
const updates = require('./main/auto-update.cjs').createAutoUpdate({
  file:path.join(app.getPath('userData'),'auto-update.json'), packaged:app.isPackaged, currentVersion:app.getVersion?.() || '', currentBuild:require('./package.json').screenshBuild, getUpdater,
  downloadSource:require('./main/update-source.cjs').createUpdateSource(require('./update-config.json'),fetchUpdate,{getAcceleration:()=>updateAcceleration.get()}),
  send:state=>{if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('update-state',state);updateWindow?.send(state);},
});
ipcMain.handle('get-update-settings', event => {requireMainWindow(event);return updates.get();});
let startupConfirmed;
ipcMain.handle('confirm-startup',event=>{requireMainWindow(event);return startupConfirmed||=(updates.confirmStartup());});
ipcMain.handle('set-auto-update', (event,enabled) => {requireMainWindow(event);return updates.set(enabled);});
ipcMain.handle('check-for-update', () => updates.check());
ipcMain.handle('download-and-install-update', async event => {
  requireMainWindow(event);
  if (!app.isPackaged) throw new Error('开发模式不能安装更新');
  updateWindow.open(true);
  return true;
});
const addresses = () => Object.values(os.networkInterfaces()).flat().filter(Boolean).map(i => i.address);
let voiceRuntime;
function getVoiceRuntime() {
  if (!voiceRuntime) {
    const { VoiceRuntime } = require('./main/voice-runtime.cjs');
    voiceRuntime = new VoiceRuntime(path.join(app.getPath('userData'), 'voice-obs'), resource('mediamtx.exe'), app.isPackaged ? resource('mediamtx.yml') : path.join(__dirname, "./mediamtx.yml"), message => mainWindow?.webContents.send('voice-error', message));
  }
  return voiceRuntime;
}
ipcMain.handle('voice-devices', () => getVoiceRuntime().devices());
ipcMain.handle('voice-start', (_event, deviceId) => {
  if (typeof deviceId !== 'string' || deviceId.length > 512) throw new Error('无效的麦克风');
  return getVoiceRuntime().start(deviceId);
});
ipcMain.handle('voice-stop', () => voiceRuntime?.stop());
let accompanimentRuntime;
let processAudio;
function getProcessAudio() {
  if (!processAudio) {
    const { ProcessAudio } = require('./main/process-audio.cjs');
    processAudio = new ProcessAudio(resource('screensh-process-audio.exe'), message => mainWindow?.webContents.send('accompaniment-pcm', message), message => mainWindow?.webContents.send('accompaniment-error', message));
  }
  return processAudio;
}
ipcMain.handle('accompaniment-sources', () => getProcessAudio().list());
ipcMain.handle('accompaniment-start', (_event, sourceId) => {
  if (typeof sourceId !== 'string' || !sourceId || sourceId.length > 8192) throw new Error('无效的伴奏音源');
  if (/^process:[1-9]\d{0,9}$/.test(sourceId)) return getProcessAudio().start(Number(sourceId.slice(8)));
  if (!accompanimentRuntime) {
    const { VoiceRuntime } = require('./main/voice-runtime.cjs');
    accompanimentRuntime = new VoiceRuntime(path.join(app.getPath('userData'), 'accompaniment-obs'), resource('mediamtx.exe'), app.isPackaged ? resource('mediamtx.yml') : path.join(__dirname, "./mediamtx.yml"), message => mainWindow?.webContents.send('accompaniment-error', message), { httpPort: 8891, icePort: 8191, sourceType: 'accompaniment' });
  }
  return accompanimentRuntime.start(sourceId);
});
ipcMain.handle('accompaniment-stop', () => Promise.all([accompanimentRuntime?.stop(), processAudio?.stop()]));
// Expose virtual adapter candidates for the channel voice mesh.
require('./main/realtime-policy.cjs').configureRealtimeScheduling(app.commandLine);

function createWindow() {
  Menu.setApplicationMenu(null);
  obs = new ObsEngine(path.join(app.getPath('userData'), 'obs'), (message,id) => {
    if (directOutputs?.active) directOutputs.fail(id,message);
    else failure(message);
  }, 'http://127.0.0.1:8889/live/whip', true);
  const nativeGlass = process.platform === 'win32' && Number(os.release().split('.')[2]) >= 22621;
  const windowState=createWindowState({file:path.join(app.getPath('userData'),'window-state.json'),screen});
  const savedWindow=windowState.read();
  const minWidth = savedWindow.bounds.width < MIN_WINDOW_WIDTH ? COMPACT_WINDOW_WIDTH : MIN_WINDOW_WIDTH;
  mainWindow = new BrowserWindow({ ...savedWindow.bounds, minWidth, minHeight: MIN_WINDOW_HEIGHT, frame: false,
    backgroundColor: nativeGlass ? '#00000000' : '#f6f7f9',
    ...(nativeGlass ? { backgroundMaterial: 'acrylic' } : {}),
    icon: path.join(__dirname, 'assets/branding/icon.png'),
    webPreferences: { preload: path.join(__dirname, "./preload.js"), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, devTools: !app.isPackaged, additionalArguments: nativeGlass ? ['--screensh-native-glass'] : [] },
  });
  // Reapply outer bounds: Windows frameless creation can add a few pixels.
  mainWindow.setBounds(savedWindow.bounds);
  windowState.track(mainWindow);
  require('./main/window-material.cjs').attachWindowMaterial(mainWindow, { nativeGlass });
  if(savedWindow.maximized)mainWindow.maximize();
  trayController?.attach(mainWindow);
  mainWindow.webContents.on('render-process-gone', () => { void lolping?.stop().catch(failure); });
  mainWindow.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) void lolping?.stop().catch(failure);
  });
  mainWindow.webContents.on('before-input-event', (event, input) => {
    const key = input.key.toLowerCase();
    const modifier = input.control || input.meta;
    if (['f5', 'f11', 'f12'].includes(key) ||
        (modifier && ['r', '+', '-', '=', '0'].includes(key)) ||
        (modifier && input.shift && ['i', 'j', 'c'].includes(key)) ||
        (input.alt && ['left', 'right'].includes(key))) event.preventDefault();
  });
  mainWindow.loadFile(path.join(__dirname, "./renderer/index.html"))?.catch(reportStartupError);
  if (!app.isPackaged && process.argv.includes('--dev')) mainWindow.webContents.openDevTools();
}

ipcMain.handle('start-easytier', async (_event, roomId, configuredPeers, network) => {
  if (runtimeLeave) await runtimeLeave;
  if (typeof roomId !== 'string' || !/^[\p{L}\p{N}_-]{1,64}$/u.test(roomId)) throw new Error('服务器标识格式不正确，无法加入服务器网络，请联系服主检查服务器设置');
  const { normalizePeers } = await import('./renderer/easytier-peers.mjs');
  const peers = normalizePeers(configuredPeers);
  const networkConfig=require('./main/network-config.cjs').normalizeClientNetwork(roomId,network);
  const useDhcp=networkConfig.dhcp;
  const {easyTierAdvancedArgs,EASYTIER_CONNECTION_ARGS}=await import('./renderer/easytier-options.mjs');
  const advancedConfig=(await getEasyTierSettings()).get(),advancedArgs=easyTierAdvancedArgs(advancedConfig);
  await memberProbe.stop();await tunnelForwarder.clear();
  easytierRpc=null;
  await stopEasyTier();
  virtualIp = null;
  // Optional LAN-only validation, without changing virtual adapters or contacting a relay.
  if (process.env.SCREENSH_LOCAL_IP) {
    const ip = process.env.SCREENSH_LOCAL_IP;
    if (!isIPv4(ip) || !addresses().includes(ip)) throw new Error('SCREENSH_LOCAL_IP 必须是本机网卡上的 IPv4 地址');
    return virtualIp = ip;
  }
  let ip;
  if(!useDhcp)do { ip = `10.144.${randomInt(1, 255)}.${randomInt(1, 255)}`; } while (addresses().includes(ip)||ip===networkConfig.relayHost);
  // The UDP-buffer diagnostic build is validated for no-TUN forwarding only.
  // Keep TUN on the original core and its existing Wintun loading behavior.
  const exe = resource(advancedConfig.noTun?'easytier-core-no-tun.exe':'easytier-core.exe');
  if (!fs.existsSync(exe)) throw new Error('缺少当前模式所需的 EasyTier 组件，请重新安装软件');
  if (!advancedConfig.noTun&&!fs.existsSync(resource('wintun.dll'))) {
    console.warn('[EasyTier] 缺少 Wintun：未在 app/res 找到 wintun.dll');
    throw new Error('缺少虚拟网卡组件，请重新安装软件');
  }
  try {
    easytierRpc={portal:await allocateRpcPortal(),instance:'screensh-'+randomUUID(),noTun:advancedConfig.noTun,virtualIp:ip};
    const context = easytierRpc;
    const needsRoutes = advancedConfig.noTun || useDhcp;
    const probeRoutes = needsRoutes && createMemberRoutes({
      exe: resource('easytier-cli.exe'), getContext: () => easytierRpc === context ? context : null,
      // The first RPC replies can be empty while the local address is being assigned.
      cacheMs: 0,
    });
    // Addresses span 10.144.0.0/16. Without a prefix EasyTier defaults to /24,
    // sending other members' virtual IPs through the physical default gateway.
    await easytier.start(exe, [...(useDhcp?['--dhcp']:['-i',`${ip}/16`]), '--network-name', networkConfig.name,
    '--network-secret', networkConfig.secret,
    '--rpc-portal',easytierRpc.portal,'--instance-name',easytierRpc.instance,
    ...(!advancedConfig.noTun ? ['--dev-name', easytierFirewall.interfaceName] : []),
    ...EASYTIER_CONNECTION_ARGS,...advancedArgs, '-p', ...peers], {
    cwd: path.dirname(exe),
    probeInterval: needsRoutes ? 200 : 100,
    probe: async () => {
      if (probeRoutes) {
        const { rows } = await probeRoutes.read();
        if (easytierRpc !== context || !easytier.child || easytier.child.killed || easytier.child.exitCode !== null) return false;
        const local = rows.find(row => row.route === '本机' && require('./main/virtual-address.cjs').isPrivateVirtualIp(row.ip));
        if (!local) return false;
        if (useDhcp) context.virtualIp = ip = local.ip;
        if (advancedConfig.noTun) return local.ip === ip;
      }
      return Object.values(os.networkInterfaces()).flat().some(i => i?.address === ip && (useDhcp || i.cidr === `${ip}/16`));
    },
    sensitiveValues:[networkConfig.secret],
    timeout: 20000,
  });
  } catch (error) {
    await stopEasyTier().catch(cleanupError => console.warn('[EasyTier cleanup]', cleanupError.message));
    easytierRpc=null;
    console.error('[EasyTier startup]', error);
    if (/Failed to create adapter|Access is denied|拒绝访问/i.test(error.message)) {
      throw new Error('EasyTier 无法创建虚拟网卡，请完全退出软件，右键选择“以管理员身份运行”后重试');
    }
    throw error;
  }
  virtualIp=ip;
  await memberProbe.start().catch(error=>console.warn('[Member probe]',error.message));
  return ip;
});

const capturePreviews=types=>desktopCapturer.getSources({types,thumbnailSize:{width:320,height:180},fetchWindowIcons:false});
const nativePublisher = require('./main/native-direct-publisher.cjs');
const legacyPublisher = nativePublisher.useLegacyPublisher();
const gpuVendorName = device => ({0x10de:'nvidia',0x1002:'amd',0x8086:'intel'})[Number(device?.vendorId)];
const platformSourceLister=require('./main/platform-sources.cjs').createPlatformSourceLister();
let cachedSources = null, cachedSourcesAt = 0, pendingSources = null;
const cachedPreviews = new Map(), pendingPreviews = new Map();
async function listFastSources(maxAgeMs = 1200) {
  const now = Date.now();
  if (cachedSources && now - cachedSourcesAt < maxAgeMs) return cachedSources;
  if (pendingSources) return pendingSources;
  const displays = screen.getAllDisplays();
  pendingSources = (async () => {
    try {
      const platformList = await platformSourceLister.list(displays);
      if (platformList.length) { cachedSources = platformList; cachedSourcesAt = Date.now(); return platformList; }
    } catch {}
    try {
      const { listNativeCaptureSources } = require('./main/native-direct-publisher.cjs');
      const nativeList = await listNativeCaptureSources(displays);
      if (nativeList.length) { cachedSources = nativeList; cachedSourcesAt = Date.now(); return nativeList; }
    } catch {}
    cachedSources = legacyPublisher ? await obs.sources(displays) : desktopSources(
      await desktopCapturer.getSources({types:['window','screen'],thumbnailSize:{width:0,height:0}}),
      displays, bounds => screen.dipToScreenRect(null,bounds));
    cachedSourcesAt = Date.now();
    return cachedSources;
  })().finally(() => { pendingSources = null; });
  return pendingSources;
}
async function getFastScreenPreviews(previewType, maxAgeMs = 2000) {
  const hit = cachedPreviews.get(previewType);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.items;
  if (pendingPreviews.has(previewType)) return pendingPreviews.get(previewType);
  const task = (async () => {
    const displays = screen.getAllDisplays();
    try {
      const fast = await platformSourceLister.previews(previewType, displays);
      const complete = previewType === 'screen'
        ? fast.length > 0 && fast.every(item => item.thumbnail)
        : fast.length === 0 || fast.some(item => item.thumbnail);
      if (complete) {
        cachedPreviews.set(previewType, { at: Date.now(), items: fast });
        return fast;
      }
    } catch {}
    const previews = capturePreviews([previewType]).catch(error => {
      console.warn('[Capture previews]', error.message);
      return [];
    });
    const sources = await listFastSources(3000);
    const attached = attachCapturePreviews(sources.filter(source => source.type === previewType), await previews);
    cachedPreviews.set(previewType, { at: Date.now(), items: attached });
    return attached;
  })().finally(() => { pendingPreviews.delete(previewType); });
  pendingPreviews.set(previewType, task);
  return task;
}
ipcMain.on('prewarm-screens', event => {
  if (event.sender !== mainWindow?.webContents) return;
  void listFastSources(2000).catch(() => {});
  void getFastScreenPreviews('window', 2500).catch(() => {});
});
ipcMain.handle('get-screens', async (event, previewType) => {
  requireMainWindow(event);
  if (previewType === undefined) return listFastSources(1200);
  if (previewType !== 'window' && previewType !== 'screen') throw Error('无效的共享预览类型');
  return getFastScreenPreviews(previewType, 1200);
});
ipcMain.handle('check-video-encoder', async (event,encoder) => {
  requireMainWindow(event);
  if (!require('./main/video-encoder').isVideoEncoder(encoder)) throw Error('视频编码器选项无效');
  if (!legacyPublisher) {
    try {
      if (!await nativePublisher.missingQsv(encoder)) return await nativePublisher.probeEncoder(encoder);
    } catch (error) { console.warn('[Encoder probe]', error.message); }
  }
  try { return await obs.checkVideoEncoder(encoder); }
  catch (error) {
    console.warn('[OBS encoder probe]',error.message);
    throw Error('当前设备不支持所选编码方式，请更换编码方式后重试');
  }
});
ipcMain.handle('get-encoder-recommendations', async event => {
  requireMainWindow(event);
  const all = ['nvenc', 'nvenc-av1', 'nvenc-hevc', 'amf', 'amf-av1', 'amf-hevc', 'qsv', 'qsv-av1', 'qsv-hevc', 'x264'];
  if (process.platform !== 'win32') return { available: ['x264'], recommended: 'x264', primaryVendor: '' };
  try {
    const registered = legacyPublisher ? all : await nativePublisher.registeredEncoders(all).catch(() => all);
    // OBS supplies the Intel variants missing from the bundled FFmpeg.
    const supported = all.filter(id => registered.includes(id) || nativePublisher.isQsv(id));
    const info = await app.getGPUInfo('basic');
    const devices = Array.isArray(info?.gpuDevice) ? info.gpuDevice : [];
    const vendors = [...new Set(devices.map(gpuVendorName).filter(Boolean))];
    if (!vendors.length) return { available: supported, recommended: 'x264', primaryVendor: '' };
    const primaryVendor = gpuVendorName(devices.find(d => d?.active && gpuVendorName(d))) || vendors[0];
    const orderedVendors = [primaryVendor, ...vendors.filter(v => v !== primaryVendor)];
    const byVendor = { nvidia: ['nvenc', 'nvenc-av1', 'nvenc-hevc'], amd: ['amf', 'amf-av1', 'amf-hevc'], intel: ['qsv', 'qsv-av1', 'qsv-hevc'] };
    const available = [...orderedVendors.flatMap(v => byVendor[v] || []), 'x264'].filter(id => supported.includes(id));
    const recommended = available[0] || 'x264';
    return { available, recommended, primaryVendor };
  } catch (error) {
    console.warn('[Encoder probe]',error.message);
    return { available: all, recommended: 'x264', primaryVendor: '' };
  }
});

function validateConfig(config) {
  if (!config || !((Number.isInteger(config.sourceId) && config.sourceId >= 0)
    || (typeof config.sourceId === 'string' && config.sourceId.length > 0 && config.sourceId.length <= 512))
    || !['screen', 'window', 'obs'].includes(config.sourceType || 'screen')
    || (config.sourceType === 'window' && typeof config.sourceId !== 'string')
    || !['auto', 'wgc', 'dxgi'].includes(config.captureMethod ?? 'auto')
    || !require('./main/video-encoder').isVideoEncoder(config.videoEncoder ?? 'x264')
    || !['auto', '1920x1080', '1280x720', '854x480'].includes(config.resolution)
    || ![15, 30, 60, 90, 120].includes(config.frameRate)
    || !Number.isInteger(config.maxBitrate) || (config.maxBitrate !== 0 && (config.maxBitrate < 100 || config.maxBitrate > 10000))
    || (config.dynamicBitrate !== undefined && typeof config.dynamicBitrate !== 'boolean')
    || ![32, 64, 128, 256].includes(config.audioBitrate) || typeof config.shareAudio !== 'boolean') throw new Error('共享设置无效');
}
function checkCleanup(results, labels) {
  const errors = results.flatMap((result, index) => result.status === 'rejected'
    ? [`${labels[index]}：${result.reason?.message || String(result.reason)}`] : []);
  if (errors.length) throw new Error(errors.join('；'));
}
function stopShareResources() {
  if (shareCleanup) return shareCleanup;
  const direct=directOutputs?.active;
  const externalDirect=!!(direct && (externalObs.active || directOutputs?.isExternalObsActive?.()));
  // Keep WHIP/UDP endpoints alive until publishers finish their DELETE/stop.
  // Every resource is still released even if one of the publishers fails.
  const publishersPromise = externalDirect
    ? Promise.resolve().then(async () => {
        const extResult = await Promise.allSettled([externalObs.stop()]);
        const directResults = await Promise.allSettled([localScenePreview?.close(), directOutputs?.stop()]);
        return [
          {
            status: 'fulfilled',
            value: checkCleanup(directResults, ['本机预览', '直连输出']),
          },
          extResult[0],
        ];
      }).catch(error => [
        { status: 'rejected', reason: error },
        { status: 'fulfilled', value: undefined },
      ])
    : Promise.allSettled([
        Promise.resolve().then(async()=>{
          const results = await Promise.allSettled([localScenePreview?.close(), directOutputs?.stop()]);
          if (!direct) await (obs?.stopAndWait ? obs.stopAndWait() : obs?.stop());
          checkCleanup(results, ['本机预览','直连输出']);
        }),
        Promise.resolve().then(()=>externalObs.stop()),
      ]);
  shareCleanup=publishersPromise.then(async publishers=>{
    const publisher=relayPublisher;relayPublisher=null;
    const resources=await Promise.allSettled([
      Promise.resolve().then(()=>{ if (!direct || mediamtx.child) return mediamtx.stop(); }),
      Promise.resolve().then(async()=>{const pacer=sharePacer;sharePacer=null;await pacer?.stop();}),
      Promise.resolve().then(()=>publisher?.close()),
    ]);
    checkCleanup([...publishers,...resources],['OBS','外部 OBS','MediaMTX','媒体 UDP','服务器转发']);
  }).finally(()=>{shareCleanup=null;});
  return shareCleanup;
}
function stopShare() {
  if (shareStop) return shareStop;
  generation++;
  // Cancel immediately, then drain the old start before allowing a new one.
  // The cancelled start must not call stopShare() and await itself.
  shareStop = Promise.allSettled([stopShareResources(), shareStart])
    .then(([cleanup]) => checkCleanup([cleanup], ['共享清理']))
    .finally(() => { shareStop = null; });
  return shareStop;
}
async function logPublisherFallback(event) {
  let gpuVendor = 'unknown';
  try {
    const {gpuDevice=[]} = await app.getGPUInfo('basic');
    gpuVendor = gpuVendorName(gpuDevice.find(d=>d.active)) || gpuDevice.map(gpuVendorName).find(Boolean) || gpuVendor;
  } catch {}
  const line = JSON.stringify({at:new Date().toISOString(),gpuVendor,...event});
  try {
    const directory = path.join(localStoragePaths?.root || app.getPath('userData'),'logs');
    fs.mkdirSync(directory,{recursive:true});
    fs.appendFileSync(path.join(directory,'publisher-fallback.log'),line+'\n');
  } catch { console.warn('[Publisher fallback]',line); }
}
function getDirectOutputs() {
  return directOutputs ||= require('./main/direct-share-outputs.cjs').createDirectShareOutputs(obs,(channel,payload)=>{
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel,payload);
  },tunnelForwarder,{legacy:legacyPublisher,logFallback:logPublisherFallback});
}
async function publishShare(config, url) {
  if (config.sourceType === 'obs') return externalObs.start(url);
  if (!legacyPublisher) {
    const current = generation;
    return getDirectOutputs().startWhip(config, url, message => {
      if (current !== generation) return;
      mainWindow?.webContents.send('share-ended', {native:true, message});
      void stopShare().catch(error => failure(error.message));
    });
  }
  obs.publishUrl = url;
  return obs.start(config);
}
ipcMain.handle('start-sharing', async (event, config) => {
  requireMainWindow(event);
  validateConfig(config);
  if (shareStop && config.directPeer) throw Error('共享正在停止');
  if (shareStop) await shareStop;
  if (runtimeLeave || quitting) throw new Error('正在退出，请稍候');
  if (!virtualIp) throw new Error('请先连接服务器');
  if (shareStart || directOutputs?.publishing || obs.outputs.has('main') || (!config.directPeer && externalObs.active)) throw new Error('共享正在启动或已启动');
  if (config.directPrepare && config.sourceType === 'obs') {
    if (directOutputs?.active) throw Error('请先停止直连共享');
    const current = ++generation;
    shareStart = (async () => {
      try {
        const result = await getDirectOutputs().prepareExternalObs(config, url => {
          if (current !== generation) throw Error('共享启动已取消');
          return externalObs.start(url, { onHdrReference: reference => directOutputs?.setObsHdrReference(reference) });
        });
        if (current !== generation) throw Error('共享启动已取消');
        return result;
      } catch (error) {
        if (current === generation) {
          try { await stopShareResources(); }
          catch (cleanupError) { throw new Error(`${error.message}；${cleanupError.message}`); }
        }
        throw error;
      }
    })().finally(() => { shareStart = null; });
    return shareStart;
  }
  if (config.directPeer) {
    const peer = config.directPeer;
    const { isPrivateVirtualIp } = require('./main/virtual-address.cjs');
    if (config.videoRelay || !isPrivateVirtualIp(peer.virtualIp) ||
      peer.virtualIp === virtualIp || typeof peer.id !== 'string' || !/^[a-f0-9-]{36}$/.test(peer.id)) throw Error('无效的直连会话');
    return getDirectOutputs().start({ peer, config, virtualIp, noTun:!!easytierRpc?.noTun });
  }
  if (directOutputs?.active) throw Error('请先停止直连共享');
  const current = ++generation;
  shareStart = (async () => {
    try {
      if(config.videoRelay){
        const publisher=await require('./main/relay-publisher.cjs').createRelayPublisher({relay:config.videoRelay,noTun:!!easytierRpc?.noTun,virtualIp,forwarder:tunnelForwarder,pacerExe:resource('screensh-media-udp.exe'),onFailure:failure});
        if(current!==generation){await publisher.close();throw Error('共享启动已取消');}
        relayPublisher=publisher;
        const result=await publishShare(config, publisher.url);
        if(current!==generation)throw Error('共享启动已取消');
        return result;
      }
      const exe = resource('mediamtx.exe');
      if(easytierRpc?.noTun){sharePacer=require('./main/media-udp-pacer.cjs').createMediaUdpPacer({port:8189,exe:resource('screensh-media-udp.exe'),onFailure:failure});await sharePacer.start();}
      await mediamtx.start(exe, [app.isPackaged ? resource('mediamtx.yml') : path.join(__dirname, "./mediamtx.yml")], {
        cwd: path.dirname(exe), ready: log => /\[WebRTC\] listener opened/.test(log),
        env: { ...process.env, MTX_RTSP: 'false', MTX_RTMP: 'false', MTX_HLS: 'false', MTX_SRT: 'false', MTX_API: 'false', MTX_METRICS: 'false', MTX_PPROF: 'false', MTX_PLAYBACK: 'false', MTX_WEBRTCADDITIONALHOSTS: easytierRpc?.noTun?`${virtualIp},127.0.0.1`:virtualIp,
          MTX_WEBRTCIPSFROMINTERFACES: 'false', MTX_WEBRTCLOCALUDPADDRESS: `${easytierRpc?.noTun?'127.0.0.2':virtualIp}:8189`,
          MTX_WEBRTCLOCALTCPADDRESS: `${easytierRpc?.noTun?'127.0.0.1':virtualIp}:8189` },
      });
      if (current !== generation) throw new Error('共享启动已取消');
      const result = await publishShare(config, 'http://127.0.0.1:8889/live/whip');
      if (current !== generation) throw new Error('共享启动已取消');
      await mediamtx.waitForOutput(/\[path live\] stream is available/);
      if (current !== generation) throw new Error('共享启动已取消');
      return result;
    } catch (error) {
      // An explicit stop owns cleanup when it has cancelled this generation.
      if (current === generation) {
        if(config.videoRelay&&relayPublisher?.startupError)error=relayPublisher.startupError;
        try { await stopShareResources(); }
        catch (cleanupError) { throw new Error(`${error.message}；${cleanupError.message}`); }
      }
      throw error;
    }
  })().finally(() => { shareStart = null; });
  return shareStart;
});
ipcMain.handle('stop-sharing', stopShare);
ipcMain.handle('direct-share-local-answer', (event, payload) => {
  requireMainWindow(event); directOutputs?.accept(payload || {});
});
ipcMain.handle('stop-direct-share-output', (event,id) => {
  requireMainWindow(event); return directOutputs?.stopOutput(id);
});
ipcMain.handle('start-web-share-whip', (event, payload) => {
  requireMainWindow(event);
  if (shareStop || !payload?.whipUrl || !payload?.token) {
    throw Error('当前无法启动网页分享推流');
  }
  return getDirectOutputs().startWebShareWhip(payload);
});
ipcMain.handle('stop-web-share-whip', event => {
  requireMainWindow(event);
  return directOutputs?.stopWebShareWhip?.();
});
ipcMain.handle('request-web-share-keyframe', event => {
  requireMainWindow(event);
  return directOutputs?.requestWebShareKeyframe?.() ?? false;
});
ipcMain.handle('update-direct-share-bitrate', (event, bitrate) => {
  requireMainWindow(event);
  if (!directOutputs?.active || shareStop || !Number.isInteger(bitrate) || bitrate < 100 || bitrate > 10000)
    throw Error('无法调整直连共享码率');
  return directOutputs.updateBitrate(bitrate);
});
let localScenePreview;
ipcMain.handle('open-local-scene-preview', (event, id, config) => {
  requireMainWindow(event); validateConfig(config);
  if (runtimeLeave || quitting || shareStop || !virtualIp || shareStart || externalObs.active ||
    config.sourceType === 'obs' || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw Error('无法订阅本机共享画面');
  localScenePreview ??= require('./main/local-scene-preview.cjs').createLocalScenePreview(
    legacyPublisher ? obs : getDirectOutputs());
  return localScenePreview.open({id,config,sender:event.sender});
});
ipcMain.handle('close-local-scene-preview', (event,id) => {
  requireMainWindow(event);
  if (typeof id === 'string') return localScenePreview?.close(id);
});
ipcMain.handle('start-local-share-preview', (event, id, config) => {
  requireMainWindow(event); validateConfig(config);
  if (runtimeLeave || quitting || shareStop || !virtualIp || shareStart || obs.outputs.has('main') ||
    (config.sourceType === 'obs' ? !directOutputs?.isNativeActive() : externalObs.active) ||
    typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw Error('无法启动本机预览');
  const loopback = '127.0.0.1';
  return getDirectOutputs().start({ peer:{id,virtualIp:loopback},config,virtualIp:loopback,local:true });
});
ipcMain.handle('answer-local-share-preview', (event, payload) => {
  requireMainWindow(event); directOutputs?.accept(payload || {});
});
ipcMain.handle('stop-local-share-preview', (event,id) => {
  requireMainWindow(event);
  if (typeof id === 'string') return directOutputs?.stopOutput(id);
});
function leaveRuntime() {
  if (runtimeLeave) return runtimeLeave;
  // Invalidate room access before any asynchronous cleanup can fail.
  nativeDirectWatch.close();
  const forwardCleanup=memberProbe.stop().then(()=>tunnelForwarder.clear());
  virtualIp = null;
  runtimeLeave = Promise.allSettled([
    Promise.resolve().then(() => lolping?.stop()),
    stopShare(),
    Promise.resolve().then(() => voiceRuntime?.stop()),
    audioTiming.setActive(false),
    Promise.resolve().then(() => Promise.all([accompanimentRuntime?.stop(), processAudio?.stop()])),
    forwardCleanup.then(() => stopEasyTier()),
  ]).then(results => checkCleanup(results, ['lolPing', '媒体', '语音', '语音计时', '伴奏', '虚拟网络']))
    .finally(() => { virtualIp = null; runtimeLeave = null; });
  return runtimeLeave;
}
ipcMain.handle('leave-runtime', leaveRuntime);

ipcMain.on('window-members-sidebar', (event, collapsed) => {
  if (event.sender === mainWindow?.webContents && typeof collapsed === 'boolean') {
    setMemberSidebarCollapsed(mainWindow, screen, collapsed);
  }
});
ipcMain.on('window-minimize', () => mainWindow?.minimize());
ipcMain.on('window-maximize', () => mainWindow?.isMaximized() ? mainWindow.unmaximize() : mainWindow?.maximize());
ipcMain.on('window-close', () => mainWindow?.close());
// Fixed media ports mean a second local instance cannot safely share simultaneously.
if (!(localStoragePaths?.hasLock??app.requestSingleInstanceLock())) app.quit();
else {
  app.on('second-instance', () => {updateWindow?.show();trayController?.show();});
  app.whenReady().then(async () => {
    if (localStoragePaths?.hasLock) {
      void easytierFirewall.pruneBackups();
      setTimeout(() => {
        void require('./main/storage-cleanup.cjs').clearLegacyCache(localStoragePaths.profile, require('electron').session.defaultSession);
      }, 10000).unref();
    }
    void externalObs.recoverPending().catch(() => {});
    updateWindow=require('./main/update-window.cjs').createUpdateWindow({BrowserWindow,ipcMain,updates,enter:enterMain,quit:()=>app.quit(),canQuit:()=>quitReady,install:async window=>{
      const theme=await window.webContents.executeJavaScript('document.documentElement.dataset.theme');const job=updates.beginInstall();
      const {launchInstaller}=require('./main/update-installer.cjs');
      await require('./main/update-handoff.cjs').createUpdateHandoff({launch:launchInstaller,launchSetup:require('./main/setup-fallback.cjs').launchSetupFallback,prepareSetup:version=>updates.prepareInstallerFallback(version),quit:()=>prepareQuit(()=>app.quit())})({...job,exe:app.getPath('exe'),theme,directory:app.getPath('temp')});
    }});
    if(app.isPackaged&&updates.get().enabled&&!process.argv.includes('--update-recovery')&&!process.argv.includes('--portable-updated'))updateWindow.open();else enterMain();
  }).catch?.(reportStartupError);
  app.on('activate', () => {updateWindow?.show();trayController?.show();});
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (quitReady) return;
    event.preventDefault(); updates.stop();
    void prepareQuit(() => app.quit());
  });
}
function enterMain(){
    if(mainWindow&&!mainWindow.isDestroyed()){trayController?.show();return;}
    const { createTrayController } = require('./main/tray-controller.cjs');
    trayController = createTrayController({ Tray, Menu, nativeImage }, { getWindow: () => mainWindow, canClose: () => quitReady, quit: () => app.quit() });
    createWindow();
    setTimeout(() => void platformSourceLister.warmup().catch(() => {}), 300).unref?.();
    // Keep startup responsive and retry deferred/locked old hosts each launch.
    try{
      const bin=path.dirname(require.resolve('obs-studio-node/package.json')).replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked');
      const {cleanupVoiceHosts}=require('./main/obs-host-path');
      void Promise.all(['obs','obs-preview','voice-obs','accompaniment-obs'].map(profile=>cleanupVoiceHosts(bin,path.join(app.getPath('userData'),profile))));
    }catch(error){console.warn('[OBS host cleanup]',error.message);}
}


function prepareQuit(exit) {
  if (quitPromise) return quitPromise;
  quitting = true;
  quitPromise = Promise.allSettled([leaveRuntime(), peerTester.stop()]).then(async () => {
    platformSourceLister.close();
    try { await obs?.shutdown(); } finally { trayController?.destroy(); quitReady = true; return await exit(); }
  });
  return quitPromise;
}
