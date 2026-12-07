const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(setImmediate);

// Run the real renderer function bodies with deterministic DOM and IPC doubles.
// Browser module loading and real rendering remain covered by test:ui.
function renderer(ipc = {},request=async()=>({})) {
  const nodes = new Map(), notifications = [],emitted=[];
  function element() {
    const classes = new Set();
    return {
      textContent: '', innerHTML: '', disabled: false,
      classList: {
        add: name => classes.add(name), remove: name => classes.delete(name),
        contains: name => classes.has(name),
        toggle: (name, value) => value ? classes.add(name) : classes.delete(name),
      },
      querySelector: () => null, addEventListener() {}, dispatchEvent() {}, removeAttribute() {},
    };
  }
  const $ = name => { if (!nodes.has(name)) nodes.set(name, element()); return nodes.get(name); };
  $('#room').classList.add('active');
  $('#runtimeCleanupStatus').classList.add('hidden');
  $('#btnRetryCleanup').classList.add('hidden');
  const api = { startSharing: async () => ({}), checkVideoEncoder: async () => {}, stopSharing: async () => {}, leaveRuntime: async () => {}, ...ipc };
  const context = vm.createContext({
    initServerPeerTests:()=>({reset(){}}),initRelaySettings(){},initWebShareUI(){},requestServer:request,
    Event, CustomEvent, console, setTimeout, clearTimeout, clearInterval() {}, closeContextMenu() {}, syncLolPing() {}, closeLolPingConfig:async()=>{},
    document: { dispatchEvent(){},querySelector: $, querySelectorAll: () => [], pictureInPictureElement: null },
    window: { electronAPI: api },
    socket: { connected: true, id: 'self', emit(...args) {emitted.push(args);} }, roomUsers: new Map(), disconnectSignaling() {},
    toast: message => notifications.push(message),
  });
  for (const file of ['shared.js', 'share-adaptation.mjs', 'media.js', 'room.js']) {
    const source = fs.readFileSync(path.join(__dirname, "../renderer", file), 'utf8')
      .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '').replace(/^export /gm, '');
    vm.runInContext(source, context, { filename: file });
  }
  vm.runInContext('globalThis.testApi = { state, startScreenCapture, stopSharing, leaveRoom, updateSharingUI, buildScreenConfig, adjustShareQuality, hasShareAdaptation:()=>!!shareAdaptation };', context);
  const { state } = context.testApi;
  Object.assign(state, { roomId: 'test', channelId: 'main', virtualIp: '10.144.1.1', isSharing: true, autoPreview: false });
  context.testApi.updateSharingUI(true);
  return { ...context.testApi, $, ipc: api, notifications,emitted };
}

test('a server member outside channels cannot start screen capture', async()=>{
  let starts=0;const r=renderer({startSharing:async()=>{starts++;}});
  Object.assign(r.state,{channelId:null,isSharing:false,selectedSourceId:0});r.updateSharingUI(false);
  assert.equal(r.$('#btnShare').disabled,true);await r.startScreenCapture();assert.equal(starts,0);assert.ok(r.notifications.includes('请先加入频道'));
});
test('direct sharing stops before server registration when the selected hardware encoder is unavailable', async()=>{
  const checked=[],requests=[];
  const r=renderer({checkVideoEncoder:async encoder=>{checked.push(encoder);throw Error('当前显卡或驱动未提供所选的 AV1 硬件编码器');}},async name=>{requests.push(name);return {};});
  Object.assign(r.state,{isSharing:false,selectedSourceId:'window-1',selectedSourceType:'window',preferDirectShare:true,directShareSupported:true,videoEncoder:'nvenc-av1'});
  await r.startScreenCapture();
  assert.deepEqual(checked,['nvenc-av1']);assert.deepEqual(requests,[]);
  assert.equal(r.state.isSharing,false);assert.equal(r.state.startingShare,false);
  assert.ok(r.notifications.some(message=>message.includes('所选编码方式不可用')&&message.includes('AV1')));
});
test('direct sharing registers after the selected encoder passes the preflight', async()=>{
  const checked=[],requests=[];
  const r=renderer({checkVideoEncoder:async encoder=>{checked.push(encoder);}},async(name,payload)=>{requests.push({name,payload});return {};});
  Object.assign(r.state,{isSharing:false,selectedSourceId:'window-1',selectedSourceType:'window',preferDirectShare:true,directShareSupported:true,videoEncoder:'nvenc'});
  await r.startScreenCapture();
  assert.deepEqual(checked,['nvenc']);assert.equal(requests[0]?.name,'start-sharing');
  assert.equal(requests[0]?.payload.directCodec,'h264');assert.equal(r.state.isSharing,true);
});
test('cancelled direct encoder preflight ignores a late failure', async()=>{
  const gate=deferred(),requests=[];
  const r=renderer({checkVideoEncoder:()=>gate.promise},async name=>{requests.push(name);return {};});
  Object.assign(r.state,{isSharing:false,selectedSourceId:'window-1',selectedSourceType:'window',preferDirectShare:true,directShareSupported:true});
  const start=r.startScreenCapture();
  await r.stopSharing();
  gate.reject(Error('编码器不可用'));
  await start;
  assert.deepEqual(requests,[]);assert.equal(r.notifications.length,0);
});
test('sharing starts at original quality and frame rate without a low-bandwidth override', async () => {
  const r=renderer();Object.assign(r.state,{resolution:'1920x1080',frameRate:60,maxBitrate:5000,audioBitrate:128});
  const config=r.buildScreenConfig();assert.equal(config.resolution,'1920x1080');assert.equal(config.frameRate,60);assert.equal(config.maxBitrate,5000);assert.equal(config.audioBitrate,128);
  r.state.maxBitrate=0;assert.equal(r.buildScreenConfig().maxBitrate,0);
});

test('automatic resolution is off by default and its switch applies on the next share',async()=>{
  const r=renderer();r.state.isSharing=false;r.state.selectedSourceId=0;
  assert.equal(r.state.adaptiveResolution,false);await r.startScreenCapture();assert.equal(r.hasShareAdaptation(),false);
  r.state.adaptiveResolution=true;assert.equal(r.hasShareAdaptation(),false);
  await r.stopSharing();r.state.selectedSourceId=0;await r.startScreenCapture();assert.equal(r.hasShareAdaptation(),true);
  r.state.adaptiveResolution=false;assert.equal(r.hasShareAdaptation(),true);
  await r.stopSharing();r.state.selectedSourceId=0;await r.startScreenCapture();assert.equal(r.hasShareAdaptation(),false);
  await r.stopSharing();
});

test('stopping during a quality change never restarts sharing after cleanup',async()=>{
  const gate=deferred();let starts=0;
  const r=renderer({stopSharing:()=>gate.promise,startSharing:async()=>{starts++;}});
  const adjusting=r.adjustShareQuality(0,{resolution:'854x480'},{});
  const stopped=r.stopSharing();gate.resolve();await Promise.all([adjusting,stopped]);
  assert.equal(starts,0);assert.equal(r.state.isSharing,false);assert.equal(r.state.adjustingShare,false);
});

for(const fallback of [false,true])test(`stopping during relay credential refresh cannot restart ${fallback?'the previous':'the new'} quality profile`,async()=>{
  const gate=deferred();let starts=0,requests=0;
  const r=renderer({startSharing:async()=>{starts++;throw Error('profile failed');}},async()=>{requests++;return gate.promise;});
  const adjusting=r.adjustShareQuality(0,fallback?{}:{videoRelay:{}},{videoRelay:{}});
  await tick();assert.equal(requests,1);await r.stopSharing();gate.resolve({host:'10.0.0.1'});
  assert.equal(await adjusting,false);assert.equal(starts,fallback?1:0);assert.equal(r.state.isSharing,false);assert.equal(r.state.adjustingShare,false);
});

test('failed quality change restores previous profile without changing FPS or settings',async()=>{
  const configs=[];
  const r=renderer({startSharing:async config=>{configs.push(config);if(config.resolution==='854x480')throw Error('new profile failed');}});
  const previous={resolution:'1280x720',frameRate:60};
  assert.equal(await r.adjustShareQuality(0,{resolution:'854x480',frameRate:60},previous),false);
  assert.equal(configs.length,2);assert.equal(configs[1],previous);assert.equal(r.state.isSharing,true);assert.equal(r.state.adjustingShare,false);
});

test('renderer disables sharing until stop completes and coalesces repeated clicks', async () => {
  const gate = deferred();
  let stops = 0, starts = 0;
  const r = renderer({ stopSharing: () => { stops++; return gate.promise; }, startSharing: async () => { starts++; } });
  const stop = r.stopSharing();
  assert.equal(r.stopSharing(), stop);
  await tick();
  assert.equal(stops, 1);
  assert.equal(r.state.stoppingShare, true);
  assert.equal(r.$('#btnShare').disabled, true);
  assert.equal(r.$('#btnConfirmShare').disabled, true);
  assert.equal(r.$('#btnStopShare').textContent, '正在停止…');
  r.state.selectedSourceId = 0;
  await r.startScreenCapture();
  assert.equal(starts, 0);
  gate.resolve();
  assert.equal(await stop, true);
  assert.equal(r.state.stoppingShare, false);
  assert.equal(r.$('#btnShare').disabled, false);
  await r.startScreenCapture();
  assert.equal(starts, 1);
  assert.equal(r.state.isSharing, true);
});

test('failed stop keeps a retry action and blocks restart until cleanup succeeds', async () => {
  const r = renderer({ stopSharing: async () => { throw new Error('exit failed'); } });
  assert.equal(await r.stopSharing(), false);
  assert.equal(r.state.shareCleanupFailed, true);
  assert.equal(r.$('#btnStopShare').textContent, '重试停止');
  assert.equal(r.$('#btnStopShare').disabled, false);
  assert.equal(r.$('#btnShare').classList.contains('hidden'), true);
  assert.ok(r.notifications.some(text => text.includes('exit failed')));
  r.ipc.stopSharing = async () => {};
  assert.equal(await r.stopSharing(), true);
  assert.equal(r.state.shareCleanupFailed, false);
  assert.equal(r.$('#btnShare').classList.contains('hidden'), false);
});

test('late startup completion cannot re-enable sharing while a stop is pending', async () => {
  const startGate = deferred(), stopGate = deferred();
  const r = renderer({ startSharing: () => startGate.promise, stopSharing: () => stopGate.promise });
  r.state.isSharing = false;
  r.state.selectedSourceId = 0;
  const start = r.startScreenCapture();
  const stop = r.stopSharing();
  startGate.resolve();
  await start;
  assert.equal(r.state.isSharing, false);
  assert.equal(r.$('#btnShare').disabled, true);
  assert.equal(r.$('#btnConfirmShare').disabled, true);
  stopGate.resolve();
  await stop;
  assert.equal(r.$('#btnShare').disabled, false);
});

test('leaving waits for cleanup, reports failure persistently, and supports retry', async () => {
  const stopGate = deferred(), leaveGate = deferred();
  let leaves = 0;
  const r = renderer({ stopSharing: () => stopGate.promise, leaveRuntime: () => { leaves++; return leaveGate.promise; } });
  const leave = r.leaveRoom();
  await tick();
  assert.equal(leaves, 1, 'network cleanup must not wait for the separate stop IPC');
  assert.equal(r.$('#room').classList.contains('active'), true);
  assert.equal(r.$('#btnLeave').textContent, '正在清理…');
  assert.equal(r.$('#btnConnect').disabled, true);
  stopGate.reject(new Error('media stop failed'));
  leaveGate.reject(new Error('media cleanup failed; network stopped'));
  await leave;
  assert.equal(r.state.leaving, false);
  assert.equal(r.state.runtimeCleanupFailed, true);
  assert.equal(r.$('#lobby').classList.contains('active'), true);
  assert.ok(r.$('#runtimeCleanupStatus').textContent.includes('media cleanup failed'));
  assert.equal(r.$('#runtimeCleanupStatus').classList.contains('hidden'), false);
  assert.equal(r.$('#btnRetryCleanup').classList.contains('hidden'), false);
  assert.equal(r.$('#btnConnect').disabled, true);
  r.ipc.stopSharing = async () => {};
  r.ipc.leaveRuntime = async () => {};
  await r.leaveRoom();
  assert.equal(r.state.runtimeCleanupFailed, false);
  assert.equal(r.state.shareCleanupFailed, false);
  assert.equal(r.$('#runtimeCleanupStatus').classList.contains('hidden'), true);
  assert.equal(r.$('#btnRetryCleanup').classList.contains('hidden'), true);
  assert.equal(r.$('#btnConnect').disabled, false);
});


test('renderer revokes server publication only after native output cleanup finishes',async()=>{
  const gate=deferred(),r=renderer({stopSharing:()=>gate.promise});
  const pending=r.stopSharing();await tick();assert.equal(r.emitted.some(([event])=>event==='stop-sharing'),false);
  gate.resolve();await pending;assert.equal(r.emitted.filter(([event])=>event==='stop-sharing').length,1);
});
