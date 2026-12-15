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
  vm.runInContext('globalThis.testApi = { state, startScreenCapture, stopSharing, leaveRoom, updateSharingUI, buildScreenConfig, getActiveShareConfig, receiveShareFeedback };', context);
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
test('direct sharing stops before server registration when qsv-av1 fails encoder preflight', async()=>{
  const checked=[],requests=[];
  const r=renderer({checkVideoEncoder:async encoder=>{checked.push(encoder);throw Error('当前显卡或驱动未提供所选的 AV1 硬件编码器');}},async name=>{requests.push(name);return {};});
  Object.assign(r.state,{isSharing:false,selectedSourceId:'window-1',selectedSourceType:'window',preferDirectShare:true,directShareSupported:true,videoEncoder:'qsv-av1'});
  await r.startScreenCapture();
  assert.deepEqual(checked,['qsv-av1']);assert.deepEqual(requests,[]);
  assert.equal(r.state.isSharing,false);assert.equal(r.state.startingShare,false);
  assert.ok(r.notifications.some(message=>message.includes('所选编码方式不可用')&&message.includes('AV1')));
});
test('direct sharing probes advanced codecs before signaling and skips H264 preflight', async()=>{
  const checked=[],requests=[];
  const r=renderer({checkVideoEncoder:async encoder=>{checked.push(encoder);}},async(name,payload)=>{requests.push({name,payload});return {};});
  Object.assign(r.state,{isSharing:false,selectedSourceId:'window-1',selectedSourceType:'window',preferDirectShare:true,directShareSupported:true,videoEncoder:'qsv-av1'});
  await r.startScreenCapture();
  assert.deepEqual(checked,['qsv-av1']);assert.equal(requests[0]?.name,'start-sharing');
  assert.equal(requests[0]?.payload.directCodec,'av1');assert.equal(requests[0]?.payload.directResume,true);
  assert.equal(requests[0]?.payload.directCodecFallback,false);assert.equal(r.state.isSharing,true);
  for (const [videoEncoder, directCodec] of [['nvenc', 'h264'], ['nvenc-hevc', 'hevc'], ['nvenc-av1', 'av1']]) {
    await r.stopSharing();
    Object.assign(r.state,{selectedSourceId:'window-1',selectedSourceType:'window',videoEncoder});
    await r.startScreenCapture();
    if (directCodec === 'h264') assert.deepEqual(checked,['qsv-av1']);
    else assert.equal(checked.at(-1),videoEncoder);
    assert.equal(requests.at(-1)?.name,'start-sharing');
    assert.equal(requests.at(-1)?.payload.directCodec,directCodec);
    assert.equal(r.state.isSharing,true);
  }
});
test('cancelled direct encoder preflight ignores a late failure', async()=>{
  const gate=deferred(),requests=[];
  const r=renderer({checkVideoEncoder:()=>gate.promise},async name=>{requests.push(name);return {};});
  Object.assign(r.state,{isSharing:false,selectedSourceId:'window-1',selectedSourceType:'window',preferDirectShare:true,directShareSupported:true,videoEncoder:'qsv-av1'});
  const start=r.startScreenCapture();
  await r.stopSharing();
  gate.reject(Error('编码器不可用'));
  await start;
  assert.deepEqual(requests,[]);assert.equal(r.notifications.length,0);assert.equal(r.state.isSharing,false);
});
test('sharing starts at original quality and frame rate without a low-bandwidth override', async () => {
  const r=renderer();Object.assign(r.state,{resolution:'1920x1080',frameRate:60,maxBitrate:5000,audioBitrate:128});
  const config=r.buildScreenConfig();assert.equal(config.resolution,'1920x1080');assert.equal(config.frameRate,60);assert.equal(config.maxBitrate,5000);assert.equal(config.audioBitrate,128);
  r.state.maxBitrate=0;assert.equal(r.buildScreenConfig().maxBitrate,0);
});

test('dynamic bitrate is on by default, applies on the next share, and viewer feedback does not restart sharing',async()=>{
  const configs=[];let stops=0;
  const r=renderer({startSharing:async config=>{configs.push(config);return {};},stopSharing:async()=>{stops++;}});
  r.state.isSharing=false;r.state.selectedSourceId=0;
  assert.equal(r.state.dynamicBitrate,true);assert.equal('adaptiveResolution' in r.state,false);
  await r.startScreenCapture();
  assert.equal(configs.length,1);assert.equal(configs[0].dynamicBitrate,true);
  r.state.dynamicBitrate=false;
  assert.equal(r.getActiveShareConfig().dynamicBitrate,true);
  r.state.serverUsers=[{socketId:'viewer',watchingId:'self'}];
  r.receiveShareFeedback({from:'viewer',metrics:{loss:15,jitter:40,buffer:260,rtt:200}});
  await tick();
  assert.equal(stops,0);assert.equal(configs.length,1);assert.equal(r.state.isSharing,true);
  await r.stopSharing();assert.equal(stops,1);
  r.state.selectedSourceId=0;await r.startScreenCapture();
  assert.equal(configs.length,2);assert.equal(configs[1].dynamicBitrate,false);
  r.state.dynamicBitrate=true;
  assert.equal(r.getActiveShareConfig().dynamicBitrate,false);
  await r.stopSharing();r.state.selectedSourceId=0;await r.startScreenCapture();
  assert.equal(configs.length,3);assert.equal(configs[2].dynamicBitrate,true);
  await r.stopSharing();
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

test('unavailable AV1 signals H264 before starting the first viewer',async()=>{
  const r=renderer({checkVideoEncoder:async()=> 'x264'},async(name,payload)=>{
    assert.equal(payload.directCodec,'h264');
    return {};
  });
  Object.assign(r.state,{isSharing:false,selectedSourceId:'window-1',selectedSourceType:'window',preferDirectShare:true,directShareSupported:true,videoEncoder:'qsv-av1'});
  await r.startScreenCapture();
  assert.equal(r.state.isSharing,true);
  assert.equal(r.getActiveShareConfig().videoEncoder,'x264');
});
