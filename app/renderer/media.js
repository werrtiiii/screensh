import { state, $, $$, getIceServers } from './shared.js';
import { toast } from './toast.js';
import { socket, roomUsers,requestServer } from './signaling.js';
import { WhepSession } from './whep.mjs';
import { attachVideoStats } from './video-stats.mjs';
import { attachLivePlayback, attachWatchPresentation } from './live-playback.mjs';
import { watchNetwork } from './share-adaptation.mjs';
import { createMediaTunnel } from './media-tunnel.mjs';
import { createExternalObsPanel } from './external-obs-ui.mjs';
import { DirectWatchSession, reportDirectRoutes } from './direct-share-watch.mjs';
import { LocalScenePreview } from './local-scene-preview.mjs';

let session = null, sharingGeneration = 0;
let stoppingPromise = null;
let directShare = null;
let activeScreenConfig = null, rawPreviewEnabled = false;
let disposeStats = null, watchContext = null, retainWatchTimer = null;
let disposeLivePlayback = null, watchPresentation = null;
let sourceInventory = [], sourceTab = 'window', sourceRequest = 0;
let sourcesLoaded=false,sourcesLoading=false;
let sourceRefreshTimer = null;
const previewRequests = new Set();
let externalObsPanel,externalObsSessionId=null;
const sourceKinds = { window: '程序', screen: '屏幕', obs: '外部 OBS' };
function setShareSource(source = null) {
  state.selectedSourceId = source?.id ?? null;
  state.selectedSourceHwnd = source?.hwnd ?? null;
  if (source) state.selectedSourceType = source.type;
  const name = $('#shareSourceName');
  const kind = $('#shareSourceKind');
  const image = $('#shareSourceImage');
  name.textContent = source?.name || (source ? sourceKinds[source.type] : '请选择共享来源');
  name.title = source ? name.textContent : '';
  kind.textContent = source ? sourceKinds[source.type] : '';
  kind.hidden = !source;
  image.hidden = typeof source?.thumbnail !== 'string' || !source.thumbnail.startsWith('data:image/');
  image.onerror = () => { image.hidden = true; };
  if (image.hidden) image.removeAttribute('src');
  else image.src = source.thumbnail;
  const confirm = $('#btnConfirmShare');
  confirm.classList.toggle('hidden', !source);
  confirm.textContent = '确认共享';
}
function obsPanel() {
  return externalObsPanel ||= createExternalObsPanel({
    onReady: ({ scene, thumbnail }) => {
      if (sourceTab === 'obs' && !$('#screenPicker').classList.contains('hidden')) {
        setShareSource({ id: 'external-obs', type: 'obs', name: scene, thumbnail });
      }
    },
    onInvalid: () => { if (sourceTab === 'obs') setShareSource(); },
  });
}
export function escapeHtml(str) {
  const div = document.createElement('div'); div.textContent = str; return div.innerHTML;
}
function shareSettingsVisible() { return !$('#screenShareSettings').classList.contains('hidden'); }
function stopSourceRefresh() { clearInterval(sourceRefreshTimer);sourceRefreshTimer=null; }
function sourcePickerVisible() {
  return !$('#screenPicker').classList.contains('hidden') && !shareSettingsVisible();
}
function updateVisibleSources() {
  if (state.selectedSourceId != null && state.selectedSourceType !== 'obs') {
    setShareSource(sourceInventory.find(source => source.id === state.selectedSourceId && source.type === state.selectedSourceType));
  }
  if (sourceTab === 'obs') return;
  const list = $('#screenList');
  const visible = sourceInventory.filter(source => source.type === sourceTab);
  const items = [...list.querySelectorAll('.screen-item')];
  if (items.length !== visible.length || items.some((item, i) => item.dataset.sourceId !== String(visible[i].id) || item.title !== visible[i].name)) {
    const scroll = list.scrollTop;
    selectScreenSourceTab(sourceTab, false);
    list.scrollTop = scroll;
    return;
  }
  for (const [i, item] of items.entries()) {
    const thumbnail = visible[i].thumbnail;
    const preview = item.querySelector('.screen-preview');
    let image = preview.querySelector('img');
    if (!thumbnail) {
      if (image || preview.classList.contains('screen-preview-loading')) {
        preview.replaceChildren();
        preview.classList.remove('screen-preview-loading');
        preview.classList.add('unavailable');
        preview.textContent = '暂无预览';
      }
      continue;
    }
    if (!image) {
      preview.classList.remove('unavailable', 'screen-preview-loading');
      preview.textContent = '';
      image = document.createElement('img');
      image.alt = '';
      image.draggable = false;
      image.classList.add('screen-preview-ready');
      preview.append(image);
    }
    if (image.src !== thumbnail) image.src = thumbnail;
  }
}
async function refreshSourceList() {
  if (sourcesLoading || !sourcesLoaded) return;
  const request = sourceRequest;
  sourcesLoading = true;
  try {
    const sources = await window.electronAPI.getScreens();
    if (request !== sourceRequest || !sourcePickerVisible()) return;
    const previous = new Map(sourceInventory.map(source => [`${source.type}:${source.id}`, source]));
    sourceInventory = sources.map(source => {
      const type = source.type || 'screen';
      const old = previous.get(`${type}:${source.id}`);
      if (old?.name === source.name) return Object.assign(old, source, {type});
      return {...source, type};
    });
    updateVisibleSources();
  } catch (error) { console.warn('[Capture sources]', error.message); }
  finally { if (request === sourceRequest) sourcesLoading = false; }
}
async function refreshScreenPreviews() {
  const type = sourceTab;
  if (!sourcePickerVisible() || !sourcesLoaded || type === 'obs' || previewRequests.has(type)) return;
  const request = sourceRequest;
  previewRequests.add(type);
  try {
    const previews = await window.electronAPI.getScreens(type);
    if (request !== sourceRequest || !sourcePickerVisible()) return;
    const byId = new Map(previews.filter(source => (source.type || 'screen') === type).map(source => [source.id, source]));
    for (const source of sourceInventory) {
      if (source.type !== type) continue;
      const preview = byId.get(source.id);
      if (preview?.name === source.name && preview.thumbnail) source.thumbnail = preview.thumbnail;
      else delete source.thumbnail;
    }
    if (sourceTab === type) updateVisibleSources();
  } catch (error) { console.warn('[Capture previews]', error.message); }
  finally { previewRequests.delete(type); }
}
export async function loadScreenSources() {
  const request=++sourceRequest;
  const list = $('#screenList');
  sourceInventory=[];
  sourcesLoaded=false;
  setShareSource();
  list.innerHTML = `
    <div class="screen-loading-item"><span class="screen-preview screen-preview-loading"></span><span class="screen-source-name" role="status">正在获取共享来源…</span></div>
    <div class="screen-loading-item" aria-hidden="true"><span class="screen-preview screen-preview-loading"></span><span class="screen-source-name">&nbsp;</span></div>`;
  sourcesLoading=false;
  if(sourceTab==='obs'){selectScreenSourceTab(sourceTab);return;}
  sourcesLoading=true;
  const initialTab = sourceTab;
  const initialPreviews = window.electronAPI.getScreens(initialTab).catch(error => {
    console.warn('[Capture previews]', error.message);
    return null;
  });
  previewRequests.add(initialTab);
  try {
    const screens = await window.electronAPI.getScreens();
    if(request!==sourceRequest||$('#screenPicker').classList.contains('hidden'))return;
    sourceInventory=screens.map(source=>({...source,type:source.type||'screen'}));
    sourcesLoaded=true;
    if(sourceTab!=='obs'){
      if(!screens.some(s=>(s.type||'screen')===sourceTab)&&screens.length)sourceTab=screens[0].type||'screen';
      selectScreenSourceTab(sourceTab, sourceTab !== initialTab);
    }
    void initialPreviews.then(previews => {
      previewRequests.delete(initialTab);
      if(!previews || request!==sourceRequest || !sourcePickerVisible()) return;
      const byId = new Map(previews.filter(source => (source.type || 'screen') === initialTab).map(source => [source.id, source]));
      for (const source of sourceInventory) {
        if (source.type !== initialTab) continue;
        const preview = byId.get(source.id);
        if (preview?.name === source.name && preview.thumbnail) source.thumbnail = preview.thumbnail;
        else delete source.thumbnail;
      }
      if (sourceTab === initialTab) updateVisibleSources();
    });
  } catch (error) {
    previewRequests.delete(initialTab);
    if(request===sourceRequest)list.textContent = `读取共享源失败：${error.message}`;
  }
  finally{if(request===sourceRequest)sourcesLoading=false;}
}
export function selectScreenSourceTab(type, refreshPreviews = true) {
    sourceTab=type;
    if(state.selectedSourceType!==type)setShareSource();
    for(const button of document.querySelectorAll('[data-source-tab]')) {const active=button.dataset.sourceTab===type;button.classList.toggle('active',active);button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;}
    $('#screenList').classList.toggle('hidden',type==='obs'||shareSettingsVisible());$('#externalObsPanel').classList.toggle('hidden',type!=='obs');
    syncQuickPanel(type);
    if(type==='obs'){void obsPanel().open();return;}externalObsPanel?.hide();
    if (!sourcesLoaded) { if (!sourcesLoading) void loadScreenSources(); return; }
    const list=$('#screenList');list.replaceChildren();list.scrollTop=0;
    const screens=sourceInventory.filter(s=>(s.type||'screen')===type);
    for (const screen of screens) {
      const source = screen;
      const selected = state.selectedSourceId === source.id && state.selectedSourceType === source.type;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'screen-item';
      item.dataset.sourceId = String(source.id);
      item.setAttribute('aria-pressed', String(selected));
      item.classList.toggle('selected', selected);
      const preview=document.createElement('span');preview.className='screen-preview';
      const unavailable = () => {
        preview.classList.remove('screen-preview-loading');
        preview.classList.add('unavailable');
        preview.textContent = '暂无预览';
      };
      if (typeof source.thumbnail === 'string' && source.thumbnail.startsWith('data:image/')) {
        const image = document.createElement('img');
        image.alt = '';
        image.draggable = false;
        preview.classList.add('screen-preview-loading');
        image.onload = () => {
          preview.classList.remove('screen-preview-loading');
          image.classList.add('screen-preview-ready');
        };
        image.onerror = unavailable;
        preview.append(image);
        image.src = source.thumbnail;
      } else if (previewRequests.has(type)) {
        preview.classList.add('screen-preview-loading');
      } else unavailable();
      const label=document.createElement('span');label.className='screen-source-name';label.textContent=screen.name;item.title=screen.name;item.append(preview,label);
      item.onclick = () => {
        $$('.screen-item').forEach(el => {el.classList.remove('selected');el.setAttribute('aria-pressed','false');});
        item.classList.add('selected');item.setAttribute('aria-pressed','true');
        setShareSource(source);
      };
      item.ondblclick = () => {
        item.click();
        void startScreenCapture();
      };
      list.appendChild(item);
    }
    if (!screens.length) list.textContent = type==='window'?'没有可共享的程序窗口':'没有可共享的屏幕';
    if (refreshPreviews) void refreshScreenPreviews();
}
export function showShareSettings(visible) {
  $('#sourceDialogTitle').textContent = visible ? '屏幕共享设置' : '屏幕共享';
  $('#shareSourceTabs').classList.toggle('hidden', visible);
  $('#screenList').classList.toggle('hidden', visible || sourceTab === 'obs');
  $('#externalObsPanel').classList.toggle('hidden', visible || sourceTab !== 'obs');
  $('#screenShareSettings').classList.toggle('hidden', !visible);
  $('#btnBackShareSource').classList.toggle('hidden', !visible);
  $('#btnPickerAdvanced').setAttribute('aria-expanded', String(visible));
  $('#btnConfirmShare').textContent = '确认共享';
  document.dispatchEvent(new CustomEvent('share-settings-visibility', {detail: {visible}}));
  // The picker already shows the basic options; expand the rest right away.
  if (visible) for (const details of document.querySelectorAll('#screenShareSettings .share-advanced-settings')) details.open = true;
}
function syncQuickPanel(type) {
  $('#shareQuickPanel').dataset.shareKind = type;
  $('#screenShareSettings').dataset.shareKind = type;
  $('#pickerShareAudioLabel').textContent = type === 'screen' ? '共享系统声音' : '共享该程序的声音';
  $('#pickerAudioHint').textContent = type === 'screen' ? '共享电脑正在播放的全部声音。' : '只共享所选程序发出的声音。';
}
export function toggleShareSettings() {
  showShareSettings(!shareSettingsVisible());
}
export function confirmSharePicker(event) {
  if (event.detail > 1 || state.selectedSourceId == null || $('#screenPicker').classList.contains('hidden')) return;
  return startScreenCapture();
}
export function backToShareSource() {
  showShareSettings(false);
  void refreshSourceList();
  void refreshScreenPreviews();
  ($('.screen-item.selected') || $('#btnCancelPicker')).focus();
}
export function openScreenPicker() {
  if(!state.channelId)return toast('请先加入频道后再共享屏幕');
  if(state.startingShare||state.stoppingShare||state.leaving||state.switchingChannel||state.isSharing||state.shareCleanupFailed)return;
  if (shareSettingsVisible()) showShareSettings(false);
  $('#screenPicker').classList.remove('hidden');$('#btnCancelPicker').focus();void loadScreenSources();
  stopSourceRefresh();
  sourceRefreshTimer = setInterval(() => {
    if ($('#screenPicker').classList.contains('hidden')) { stopSourceRefresh(); return; }
    if (!sourcePickerVisible() || sourceTab === 'obs') return;
    void refreshSourceList();
    void refreshScreenPreviews();
  }, 2000);
}
export function closeScreenPicker() {
  stopSourceRefresh();sourceRequest++;
  $('#screenPicker').classList.add('hidden');
  if (shareSettingsVisible()) showShareSettings(false);
  externalObsPanel?.hide();
  setShareSource();
  for (const item of $$('.screen-item.selected')) {
    item.classList.remove('selected');
    item.setAttribute('aria-pressed', 'false');
  }
}
export function buildScreenConfig() {
  return {
    sourceId: state.selectedSourceId, sourceType: state.selectedSourceType,
    ...(state.selectedSourceHwnd ? { sourceHwnd: state.selectedSourceHwnd } : {}),
    resolution: state.resolution,
    frameRate: state.frameRate,
    captureMethod: state.captureMethod, videoEncoder: state.videoEncoder,
    maxBitrate: state.maxBitrate,
    dynamicBitrate: state.dynamicBitrate,
    shareAudio: state.shareAudio,
    audioBitrate: state.audioBitrate,
  };
}
function directCodecForEncoder(encoder) {
  if (encoder?.endsWith('-hevc')) return 'hevc';
  if (encoder?.endsWith('-av1')) return 'av1';
  return 'h264';
}
export async function startScreenCapture() {
  if (state.startingShare || state.stoppingShare || state.shareCleanupFailed || state.isSharing || state.leaving || state.switchingChannel) return;
  if (!socket?.connected || !state.roomId) return toast('请先连接服务器', 'error');
  if (!state.channelId) return toast('请先加入频道', 'error');
  if (state.selectedSourceId == null) return toast('请选择显示器或窗口', 'error');
  if (state.preferDirectShare && !state.directShareSupported) return toast('此服务器不支持仅直连，请更新服务端或关闭仅直连', 'error');
  $('#bitrateInput').dispatchEvent(new Event('change',{bubbles:true}));
  const current = ++sharingGeneration;externalObsSessionId=null;
  state.startingShare = true;state.pendingShareRelay=!state.preferDirectShare&&state.useServerRelay;updateSharingUI(false);
  try {
    const config = buildScreenConfig();
    if (state.preferDirectShare) {
      let directCodec = directCodecForEncoder(config.videoEncoder);
      let shareAudio = config.shareAudio;
      let preparedExternalObs = false;
      if (config.sourceType === 'obs') {
        const prep = await window.electronAPI.startSharing({ ...config, directPrepare: true });
        preparedExternalObs = true;
        if (current !== sharingGeneration || !state.roomId || !socket?.connected) {
          if (current === sharingGeneration) await stopSharing({ reportErrors: false });
          return;
        }
        externalObsSessionId = prep?.externalObsSessionId || null;
        directCodec = prep?.codec || 'h264';
        shareAudio = null;
      } else if (config.videoEncoder === 'qsv-av1') {
        try { await window.electronAPI.checkVideoEncoder(config.videoEncoder); }
        catch (error) {
          if (current === sharingGeneration) toast(`所选编码方式不可用：${error.message.replace(/^Error invoking remote method 'check-video-encoder': (?:Error: )?/, '')}`, 'error');
          return;
        }
      }
      if (current !== sharingGeneration || !state.roomId || !socket?.connected) {
        if (preparedExternalObs && current === sharingGeneration) await stopSharing({ reportErrors: false });
        return;
      }
      const pending = directShare = { config, socket, socketId:socket.id, channel:state.channelId, generation:current, peers:new Set(), failedOffline:new Set() };
      state.activeShareAudio = shareAudio;
      await requestServer('start-sharing', {
        directShare:true, directResume:true, shareAudio,
        directCodec, directCodecFallback:false, directRelayVersion:1,
      }, pending.socket);
      if (!directShareCurrent(pending)) {
        if (preparedExternalObs && current === sharingGeneration) await stopSharing({ reportErrors: false });
        return;
      }
      state.isSharing = true;
      const reportRoutes=()=>{
        if (state.directRelayVersion===1 && directShareCurrent(pending)) void reportDirectRoutes(pending.socket);
      };
      if (state.directRelayVersion===1) {
        pending.routeTimer=setInterval(reportRoutes,2000);
        reportRoutes();
      }
      $('#screenPicker').classList.add('hidden');
      stopSourceRefresh();
      if (state.autoPreview) void displayRemoteVideo(pending.socket.id);
      return;
    }
    if(!state.preferDirectShare && state.useServerRelay){
      if(!state.videoRelay?.ready)throw Error(state.videoRelay?.message||'服务器未启用视频转发');
      config.videoRelay=await requestServer('prepare-relay-share');
      if(current!==sharingGeneration||!state.roomId||!socket?.connected)return;
    }
    const result = await window.electronAPI.startSharing(config);
    if (current !== sharingGeneration || !state.roomId || !socket?.connected) return;
    const shareAudio = config.sourceType === 'obs' ? null : config.shareAudio;
    if(config.videoRelay){
      state.activeShareRelay={host:config.videoRelay.host,port:config.videoRelay.port,path:config.videoRelay.path,...(config.videoRelay.transport==='direct'?{transport:'direct',url:config.videoRelay.url}:{})};
      await requestServer('start-sharing',{relayPath:config.videoRelay.path,shareAudio});
      if(current!==sharingGeneration||!state.roomId||!socket?.connected)return;
    }
    state.activeShareAudio = shareAudio;
    activeScreenConfig = config.sourceType === 'obs' ? null : config;
    state.isSharing = true; updateSharingUI(true);
    externalObsSessionId=result?.externalObsSessionId||null;
    $('#screenPicker').classList.add('hidden');
    stopSourceRefresh();
    if(!config.videoRelay)socket.emit('start-sharing',{shareAudio});
    if (state.autoPreview) void displayRemoteVideo(socket.id);
  } catch (error) {
    if (current === sharingGeneration) {
      const message = error.message.replace(/^Error invoking remote method 'start-sharing': (?:Error: )?/, '');
      if (state.selectedSourceType === 'obs') externalObsPanel?.error(message);
      await stopSharing({reportErrors:false});
      if (shareSettingsVisible()) {
        showShareSettings(false);
        selectScreenSourceTab(sourceTab);
      }
      toast(message, 'error');
    }
  } finally { state.startingShare = false;state.pendingShareRelay=false;updateSharingUI(state.isSharing); }
}
function directShareCurrent(share) {
  return share && directShare === share && share.generation === sharingGeneration &&
    share.socket === socket && socket.connected && share.channel === state.channelId && !state.leaving && !state.switchingChannel;
}
export function hasDirectShare() { return !!directShare; }
export function restoreDirectShare(connection, me, saved) {
  const share=directShare;
  if (!share || !me?.directShare || !saved || share.channel!==me.channelId) return false;
  const previousId=share.socketId;
  share.socket=connection;
  share.socketId=connection.id;
  if (watchContext?.isSelf && watchContext.target===previousId) {
    watchContext.target=connection.id;
    state.watchingId=connection.id;
  }
  for (const id of share.peers) if (!saved.outputs.includes(id)) void receiveDirectShareEnded({id});
  for (const id of share.failedOffline) connection.emit('direct-share-end',{id},()=>{});
  share.failedOffline.clear();
  return true;
}
export function recoverDirectShareEncoder() {
  if (!directShareCurrent(directShare) || directCodecForEncoder(directShare.config.videoEncoder) === 'h264') return;
  void requestServer('direct-share-fallback-encoder',{},directShare.socket).catch(console.warn);
}
export async function receiveDirectShareCodecRequest(_payload, acknowledge) {
  if (typeof acknowledge === 'function') acknowledge({ ok:false });
}
export async function receiveDirectShareRequest({ id, viewer, virtualIp }) {
  const share = directShare;
  const guest = roomUsers.get(viewer);
  if (!directShareCurrent(share) || share.reconfiguring || share.peers.has(id) || !guest || guest.virtualIp !== virtualIp) return;
  share.peers.add(id);
  try {
    await window.electronAPI.startSharing({ ...share.config, directPeer:{ id, virtualIp } });
  } catch (error) {
    await directShareFailed(id, error.message.replace(/^Error invoking remote method 'start-sharing': (?:Error: )?/, ''));
  }
}
export async function sendDirectShareOffer({ id, sdp }) {
  const share = directShare;
  if (!directShareCurrent(share) || !share.peers.has(id)) return;
  const response = await requestServer('direct-share-offer', { id, sdp }, share.socket).catch(() => null);
  if (directShareCurrent(share) && share.peers.has(id))
    await window.electronAPI.answerDirectShare({ id, sdp:response?.sdp ?? null }).catch(console.error);
}
export async function receiveDirectShareEnded({ id }) {
  const share = directShare;
  if (!directShareCurrent(share) || !share.peers.delete(id)) return;
  await window.electronAPI.stopDirectShareOutput(id).catch(console.error);
}
export async function directShareFailed(id, message = '媒体连接已中断') {
  const share = directShare;
  if (!share?.peers.delete(id)) return;
  if (directShareCurrent(share)) share.socket.emit('direct-share-end',{id});
  else share.failedOffline.add(id);
  await window.electronAPI.stopDirectShareOutput(id).catch(console.error);
  if (directShareCurrent(share)) toast(`一位观众的直连已结束：${message}`, 'error');
}
export function getActiveShareConfig() {
  return directShare?.config || activeScreenConfig;
}
export function receiveShareFeedback() {}
export function stopSharing({ reportErrors = true } = {}) {
  if (stoppingPromise) return stoppingPromise;
  const stoppedSocket=socket,stoppedRoom=state.roomId;
  clearInterval(directShare?.routeTimer);
  directShare = null;
  activeScreenConfig = null; rawPreviewEnabled = false;
  sharingGeneration++; state.isSharing = false;state.pendingShareRelay=false;state.activeShareRelay=null;externalObsSessionId=null;
  state.activeShareAudio = null;
  state.stoppingShare = true;
  document.dispatchEvent(new CustomEvent('screensh-share-stopped'));
  updateSharingUI(false); stopWatch();
  setShareSource();
  stoppingPromise = Promise.resolve().then(() => window.electronAPI.stopSharing()).then(() => {
    state.shareCleanupFailed = false;
    return true;
  }, error => {
    state.shareCleanupFailed = true;
    if (reportErrors) toast(`共享清理未完成，请重试停止：${error.message}`, 'error');
    return false;
  }).finally(() => {
    // Let OBS finish its WHIP DELETE before the server revokes the publisher.
    if(socket===stoppedSocket&&state.roomId===stoppedRoom)stoppedSocket?.emit('stop-sharing');
    state.stoppingShare = false; stoppingPromise = null;
    updateSharingUI(state.isSharing);
  });
  return stoppingPromise;
}
export async function externalObsEnded({message,sessionId}={}){
  if(state.selectedSourceType!=='obs'||(!state.isSharing&&!state.startingShare)||externalObsSessionId&&externalObsSessionId!==sessionId)return;
  await stopSharing();if(message)toast(message,'error');
}
export function updateSharingUI(sharing) {
  const showStop = sharing || state.stoppingShare || state.shareCleanupFailed;
  const busy = state.startingShare || state.stoppingShare || state.leaving || state.switchingChannel || state.adjustingShare;
  $('#btnShare').classList.toggle('hidden', showStop || !state.channelId);
  $('#btnRoomSettingsToolbar').classList.toggle('hidden',!state.channelId);
  document.querySelectorAll('.card-share-button').forEach(button=>{button.disabled=busy||showStop;});
  $('#btnShare').disabled = busy || !state.channelId;
  $('#btnConfirmShare').disabled = busy || state.shareCleanupFailed;
  $('#btnBackShareSource').disabled = busy;
  $('#btnStopShare').classList.toggle('hidden', !showStop);
  $('#btnStopShare').disabled = state.stoppingShare || state.leaving;
  $('#btnWebShare')?.classList.toggle('hidden', !(sharing && !state.stoppingShare && !state.shareCleanupFailed));
  updateTransportBadge();
  $('#btnStopShare').textContent = state.stoppingShare ? '正在停止…' : state.shareCleanupFailed ? '重试停止' : '停止共享 ';
}
function reportViewing(context) {
  if (watchContext !== context || context.isSelf) return;
  const connected = state.watchingId === context.target && (context.current.connectionState ?? context.current.pc.connectionState) === 'connected';
  if (context.reported === connected) return;
  context.reported = connected;
  socket?.emit(connected ? 'request-view' : 'stop-viewing', { target: context.target });
}
const peerRelaySettingKey = 'allowPeerRelay';
function peerRelayAllowed() {
  return localStorage.getItem(peerRelaySettingKey) !== 'false';
}
export function initPeerRelaySetting() {
  const toggle = $('#allowPeerRelayCheckbox');
  toggle.checked = peerRelayAllowed();
  toggle.addEventListener('change', () => {
    localStorage.setItem(peerRelaySettingKey, String(toggle.checked));
    const current = watchContext?.current;
    if (watchContext?.relayVersion === 1 && current?.setAllowRelay && !current.closed) {
      void current.setAllowRelay(toggle.checked).catch(error => toast(error.message, 'error'));
    }
  });
}
function retargetDirectWatch() {
  const context=watchContext;
  if (!context?.shareId || context.isSelf) return;
  const entry=[...roomUsers].find(([,user])=>user.directShareId===context.shareId && user.virtualIp===context.host);
  if (!entry || entry[0]===context.target) return;
  if (state.watchingId===context.target) state.watchingId=entry[0];
  context.target=entry[0];
  if (context.current) context.current.target=entry[0];
}
export async function restoreDirectWatch(saved) {
  const context=watchContext, watch=saved?.watch;
  const shouldRestore=context?.shareId && !context.isSelf && context.current?.socket!==socket &&
    state.watchingId===context.target && context.channel===state.channelId;
  if (shouldRestore && watch?.target===context.target && context.current?.resume(socket,context.target,{...watch,outputs:saved.outputs})) return;
  if (watch) {
    try {
      if (watch.watchId) await requestServer('direct-share-relay-leave',{watchId:watch.watchId});
      else await requestServer('direct-share-end',{id:watch.active});
    } catch { return; }
  }
  if (shouldRestore && watchContext===context) void displayRemoteVideo(context.target);
}
export function isDirectWatchWaitingForHost() {
  const context=watchContext;
  return !!context?.shareId && !context.isSelf && (state.suspendedDirectShares??[]).some(user=>
    user.socketId===context.target && user.channelId===context.channel && user.directShareId===context.shareId);
}
export function validateRetainedWatch() {
  if (!watchContext) return;
  retargetDirectWatch();
  const user = roomUsers.get(watchContext.target);
  if (watchContext.room===state.roomId && watchContext.channel===state.channelId && isDirectWatchWaitingForHost()) return;
  if (watchContext.room !== state.roomId || watchContext.channel !== state.channelId
    || (watchContext.isSelf ? !state.isSharing||JSON.stringify(state.activeShareRelay)!==watchContext.relayKey : !user?.isSharing || watchContext.shareId && user.directShareId!==watchContext.shareId || watchContext.direct !== !!user.directShare || JSON.stringify(user.videoRelay||null)!==watchContext.relayKey || !watchContext.relay&&user.virtualIp !== watchContext.host)) stopWatch();
}
export async function displayRemoteVideo(targetSocketId) {
  const targetUser = roomUsers.get(targetSocketId);
  const isSelf = targetSocketId === socket?.id;
  const localPreview = isSelf ? directShare : null;
  const rawCandidate = localPreview?.config ?? activeScreenConfig;
  const rawConfig = isSelf && rawCandidate?.sourceType !== 'obs' ? rawCandidate : null;
  const raw = !!rawConfig && rawPreviewEnabled;
  const direct = raw || !!localPreview || (!isSelf && !!targetUser?.directShare);
  const videoOnly = (isSelf ? state.activeShareAudio : targetUser?.shareAudio) === false;
  const relay=isSelf?state.activeShareRelay:targetUser?.videoRelay||null;
  const valid = isSelf ? state.isSharing : targetUser?.isSharing && (relay||/^\d{1,3}(\.\d{1,3}){3}$/.test(targetUser.virtualIp));
  if (!valid) { stopWatch(); return toast('共享者地址不可用', 'error'); }
  const reusable = !direct && retainWatchTimer !== null && watchContext?.target === targetSocketId
    && watchContext.videoOnly === videoOnly
    && watchContext.room === state.roomId && watchContext.channel === state.channelId
    && watchContext.host === (relay?.host||(isSelf ? '127.0.0.1' : targetUser.virtualIp))&&watchContext.relayKey===JSON.stringify(relay)
    && !session.closed && !['failed', 'closed', 'disconnected'].includes(session.pc.connectionState);
  if (!reusable) stopWatch();
  else { clearTimeout(retainWatchTimer); retainWatchTimer = null; }
  state.watchingId = targetSocketId;
  const rawButton = $('#btnRawPreview');
  rawButton.classList.toggle('hidden', !rawConfig);
  rawButton.setAttribute('aria-pressed', String(raw));
  rawButton.onclick = rawConfig ? () => {
    rawPreviewEnabled = !raw;
    void displayRemoteVideo(targetSocketId).then(() => rawButton.focus());
  } : null;
  renderViewerNames();
  $('#userCardsView').classList.add('hidden'); $('#activeVideoView').classList.remove('hidden');
  const container = $('#videoContainer');
  disposeLivePlayback?.(); disposeLivePlayback = null;
  container.innerHTML = '<video autoplay playsinline></video><div id="watchConnectionStatus" class="watch-connection-status" role="status"></div>';
  const video = container.querySelector('video');
  video.muted = isSelf; video.defaultMuted = isSelf;
  watchPresentation = attachWatchPresentation(video, $('#watchConnectionStatus'));
  disposeLivePlayback = attachLivePlayback(video, {
    audioEnabled:!raw,
    actions:[rawButton,$('#btnPip')],
    getNativeTime:direct?()=>watchContext?.current?.native?.elapsed():undefined,
    onPlaybackBlocked: () => watchPresentation?.setStatus('点击画面开始观看'),
    onFullscreenError: error => toast('全屏开启失败：' + error.message, 'error'),
  });
  $('#btnPip').onclick = async () => {
    try {
      const native=watchContext?.current?.native;
      if(native?.startedAt)await native.pictureInPicture();
      else if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    }
    catch (error) { toast(`画中画开启失败：${error.message}`, 'error'); }
  };
  if (reusable) {
    watchContext.video = video; video.srcObject = watchContext.stream;
    disposeStats = attachVideoStats(container, session.pc);
    if (watchContext.stream.getTracks().length) video.play().catch(() => { if (watchContext?.video === video) watchPresentation?.setStatus('点击画面开始观看'); });
    reportViewing(watchContext); watchContext.startFeedback?.(); return;
  }
  const context = { target: targetSocketId, isSelf, direct, videoOnly, room: state.roomId, channel: state.channelId,
    shareId:targetUser?.directShareId, relayVersion:!isSelf && targetUser?.directRelayVersion,
    relay,relayKey:JSON.stringify(relay),host: relay?.host||(isSelf ? '127.0.0.1' : targetUser.virtualIp), stream: new MediaStream(), video, reported: false,
    retries: 0, retryTimer: null, disconnectTimer: null, connectedAt: null, feedbackStop: null };
  watchContext = context;
  const message = text => {
    if (watchContext !== context || state.watchingId !== context.target) return;
    watchPresentation?.setStatus(text);
  };
  const connect = async () => {
    if (watchContext !== context) return;
    const fail = error => {
      if (watchContext !== context || context.current !== current || context.retryTimer !== null) return;
      if (raw) {
        rawPreviewEnabled = false;
        const detail = error.message.replace(/^Error invoking remote method 'open-local-scene-preview': (?:Error: )?/, '');
        toast('原始画面预览失败：' + detail, 'error');
        void displayRemoteVideo(targetSocketId);
        return;
      }
      clearTimeout(context.disconnectTimer); context.disconnectTimer = null;
      const visible = state.watchingId === context.target;
      if (context.connectedAt !== null && Date.now() - context.connectedAt >= 15000) context.retries = 0;
      context.connectedAt = null;
      current.close(); reportViewing(context);
      context.feedbackStop?.(); context.feedbackStop = null;
      disposeStats?.(); disposeStats = null;
      context.stream.getTracks().forEach(track => track.stop()); context.stream = new MediaStream();
      if (context.video) context.video.srcObject = null;
      if (!visible || context.retries >= 5) {
        stopWatch();
        if (visible) toast(`${localPreview ? '本机预览' : '观看'}重连失败：${error.message}`, 'error');
        return;
      }
      context.retries++;
      watchPresentation?.reset(`网络中断，正在重连（${context.retries}/5）…`);
      context.retryTimer = setTimeout(() => {
        context.retryTimer = null; validateRetainedWatch();
        if (watchContext === context && state.watchingId === context.target) void connect();
      }, Math.min(5000, 800 * 2 ** (context.retries - 1)));
    };
    const relayOrigin=relay?.transport==='direct'?relay.url:`http://${context.host}:${relay?.port||8889}`;
    const onTrack = event => {
      if (watchContext !== context || context.current !== current || current.closed) return;
      context.stream.addTrack(event.track);
      const activeVideo = context.video; if (!activeVideo) return;
      activeVideo.srcObject = context.stream;
      activeVideo.play().catch(() => { if (context.video === activeVideo) watchPresentation?.setStatus('点击画面开始观看'); });
    };
    const current = context.current = raw
      ? new LocalScenePreview({config:rawConfig,video,onFailure:fail,onConnected:()=>{
          if(watchContext===context) { watchPresentation?.ready(); connectionChanged(); }
        }})
      : direct
      ? new DirectWatchSession({ socket, request:(event, payload) => requestServer(event, payload), target:context.target,
          host:context.host,video,localConfig:localPreview?.config,audioEnabled:!videoOnly,onFailure:fail,
          shareId:context.shareId,relayVersion:context.relayVersion,allowRelay:context.relayVersion===1 && peerRelayAllowed(),
          hevcSupported:state.directHevcSupported,
          onNetwork:metrics=>{
            if (!localPreview && watchContext === context && context.current === current &&
              state.watchingId === context.target && socket?.connected)
              socket.emit('watch-feedback',{target:context.target,metrics});
          },
          onConnected:()=>{if(watchContext===context){watchPresentation?.ready();connectionChanged();}} })
      : new WhepSession(`${relayOrigin}/${relay?.path||'live'}/whep`, getIceServers(), onTrack, fail,{videoOnly,stereo:!videoOnly,directRelay:relay?.transport==='direct',...(state.noTun&&relay?.transport!=='direct'?{tunnel:createMediaTunnel(context.isSelf&&!relay?state.virtualIp:context.host,true),virtualIp:state.virtualIp}:{}),...(relay?{getToken:async()=>{const result=await requestServer('get-relay-view',{target:context.target});if(watchContext!==context||result.path!==relay.path||result.host!==relay.host||result.port!==relay.port||result.transport!==relay.transport||result.url!==relay.url)throw Error('转发会话已变化，请重新观看');return result.token;}}:{})});
    session = current;
    context.startFeedback = () => {
      if (context.isSelf || context.direct || context.feedbackStop || watchContext !== context || state.watchingId !== context.target) return;
      context.feedbackStop = watchNetwork(current.pc, metrics => {
        if (watchContext === context && context.current === current && state.watchingId === context.target && socket?.connected) socket.emit('watch-feedback', { target: context.target, metrics });
      });
    };
    const connectionChanged = () => {
      if (watchContext !== context || context.current !== current || current.closed) return;
      reportViewing(context);
      const connectionState=current.connectionState ?? current.pc.connectionState;
      if (connectionState === 'connected') {
        clearTimeout(context.disconnectTimer); context.disconnectTimer = null;
        context.connectedAt ??= Date.now(); message('');
        context.startFeedback();
        updateTransportBadge();
      } else if (connectionState === 'disconnected' && context.disconnectTimer === null) {
        message('网络波动，正在恢复…');
        context.disconnectTimer = setTimeout(() => {
          context.disconnectTimer = null;
          if (current.pc.connectionState === 'disconnected') fail(new Error('媒体连接中断'));
        }, 4000);
      }
    };
    current.pc?.addEventListener('connectionstatechange', connectionChanged);
    disposeStats = attachVideoStats(container,current.pc,direct?()=>[...(context.relayVersion===1 ? [['拉流来源',current.relayed?'观众 P2P 分流':'共享者']] : []),
      ...(current.native?.rows()||[['状态','正在建立原生接收…']])]:undefined);
    if (direct) context.disconnectTimer = setTimeout(() => fail(Error('直连媒体连接超时')), 20000);
    try { await current.start(); connectionChanged(); } catch (error) { fail(error); }
  };
  await connect();
}
export function updateTransportBadge() {
  const badge = $('#shareTransportBadge');
  const label = $('#shareTransportLabel');
  if (!badge || !label) return;
  let text = '', mode = '';
  if (state.watchingId && watchContext) {
    if (watchContext.direct) {
      const fromRelay = watchContext.current?.relayed === true || watchContext.current?.fromRelay === true || watchContext.current?.native?.fromRelay === true;
      text = fromRelay ? '节点分流' : '直连';
      mode = fromRelay ? 'relay-peer' : 'direct';
    } else if (watchContext.relay) {
      text = '服务器转发';
      mode = 'server-relay';
    } else {
      text = '本地转发';
      mode = 'server-relay';
    }
  }
  badge.classList?.toggle('hidden', !text);
  if (text) {
    if (badge.dataset) badge.dataset.mode = mode;
    label.textContent = text;
  }
}
export function renderViewerNames() {
  const viewers = state.serverUsers.filter(u => u.watchingId === state.watchingId && u.socketId !== state.watchingId);
  $('#viewerNames').textContent = viewers.map(u => u.name).join('、');
  $('#watchAudience').classList.toggle('hidden', !viewers.length);
  updateTransportBadge();
}
export function stopWatch({ retain = false } = {}) {
  disposeLivePlayback?.(); disposeLivePlayback = null;
  watchPresentation?.dispose(); watchPresentation = null;
  disposeStats?.(); disposeStats = null;
  const context = watchContext;
  if (context) { context.feedbackStop?.(); context.feedbackStop = null; }
  if (context) { clearTimeout(context.retryTimer); clearTimeout(context.disconnectTimer); context.retryTimer = context.disconnectTimer = null; }
  state.watchingId = null;
  if (context) reportViewing(context);
  const video = context?.video || $('#videoContainer').querySelector('video');
  if (video) { video.pause(); video.muted = true; video.srcObject = null; }
  if (context) context.video = null;
  if (retain && session && !session.closed && context && !context.direct && state.roomId === context.room && state.channelId === context.channel) {
    if (retainWatchTimer === null) retainWatchTimer = setTimeout(() => { if (watchContext === context) stopWatch(); }, 10000);
  } else {
    clearTimeout(retainWatchTimer); retainWatchTimer = null;
    session?.close(); session = null; watchContext = null;
    context?.stream.getTracks().forEach(track => track.stop());
  }
  $('#viewerNames').textContent = '';
  $('#watchAudience').classList.add('hidden');
  $('#btnRawPreview').classList.add('hidden');
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  $('#activeVideoView').classList.add('hidden'); $('#userCardsView').classList.remove('hidden');
  $('#videoContainer').innerHTML = '';
  $('#btnPip').onclick = null;
  updateTransportBadge();
}
