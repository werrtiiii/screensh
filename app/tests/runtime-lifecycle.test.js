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
const config = { sourceId: 0, resolution: '1280x720', frameRate: 30, maxBitrate: 1500, audioBitrate: 128, shareAudio: false };

// Execute the actual IPC handlers; only Electron and native resources are mocked.
function runtime(options={}) {
  const handlers = new Map(), processes = new Map();
  let obs;
  const log=[];
  class FakeProcess {
    constructor(name) { this.name = name; this.child = null; this.startCalls = 0; this.stopCalls = 0; processes.set(name, this); }
    async start() {
      this.startCalls++;
      if (this.child) throw new Error(`${this.name} 已在运行或启动中`);
      this.child = {};
      if (this.startGate) await this.startGate.promise;
    }
    async stop() {
      this.stopCalls++;
      if (this.stopGate) await this.stopGate.promise;
      if (this.stopError) throw this.stopError;
      this.child = null;
    }
    async waitForOutput() {}
  }
  class FakeObs {
    constructor() { obs = this; this.streaming = null; this.startCalls = 0; this.stopCalls = 0; this.outputs = new Map(); }
    async checkVideoEncoder(value) { this.probed=value;return true; }
    async start() {
      this.startCalls++;
      if (this.startError) throw this.startError;
      this.streaming = {};
      if (this.startGate) await this.startGate.promise;
      return { width: 1280, height: 720 };
    }
    stopAndWait(){if(this.stopGate){this.stopCalls++;return this.stopGate.promise.then(()=>{this.streaming=null;});}return this.stop();}
    stop() {
      this.stopCalls++;
      if (this.stopError) throw this.stopError;
      this.streaming = null;
    }
    async startOutput(id,config,url) {
      this.outputFrameRate = config.frameRate;
      if (this.startError) throw this.startError;
      this.outputs.set(id,url);
      this.streaming={};
    }
    async stopOutput(id) { this.outputs.delete(id);if(!this.outputs.size)this.streaming=null; }
  }
  const electron = {
    app: { getGPUInfo:async()=>({gpuDevice:[{active:true,vendorId:0x8086}]}), commandLine:{appendSwitch(){},getSwitchValue(){return '';}}, isPackaged: false, getPath: () => '.', requestSingleInstanceLock: () => true, whenReady: () => ({ then: fn => fn() }), on() {} },
    BrowserWindow: class { constructor() { this.webContents = { on() {}, send() {} }; } loadFile() {} setBounds() {} },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
    screen: {},
    Menu: { setApplicationMenu() {} },
  };
  const dependencies = {
    fs:{...fs,mkdirSync(){},appendFileSync(file,line){if(file.endsWith('publisher-fallback.log'))log.push(line);}},
    './main/window-state.cjs': {createWindowState:()=>({read:()=>({bounds:{width:1200,height:800},maximized:false}),track(){}})},
    './main/window-material.cjs': {attachWindowMaterial(){}},
    './main/easytier-firewall.cjs': { createEasyTierFirewall: () => ({interfaceName:'ScreenSh-0123456789abcdef',cleanup:async()=>{}}) },
    './main/tray-controller.cjs': { createTrayController: () => ({ attach() {}, show() {}, destroy() {} }) },
    electron, './main/capture-sources': {}, './main/managed-process': { ManagedProcess: FakeProcess },
    './main/screen-obs-runtime.cjs': { ScreenObsRuntime: FakeObs }, './main/peer-test': { createPeerTester: () => ({ stop: async () => {} }) },
    './main/relay-publisher.cjs': {createRelayPublisher:async()=>options.publisher},
    './main/native-direct-publisher.cjs': {
      ...require('../main/native-direct-publisher.cjs'),registeredEncoders:async()=>['x264'],
      missingQsv:async()=>true,useLegacyPublisher:()=>!options.native,canUseNativeDirectPublisher:()=>!!options.native},
    './main/platform-sources.cjs': {createPlatformSourceLister:()=>({warmup:async()=>{},close(){}})},
  };
  if (options.native) dependencies['./main/direct-share-outputs.cjs'] = {
    createDirectShareOutputs(engine, notify, forwarder, optionsFromMain) {
      return require('../main/direct-share-outputs.cjs').createDirectShareOutputs(engine,notify,forwarder,{
        ...optionsFromMain, available:()=>true, createPublisher:()=>options.native,
      });
    },
  };
  const context = vm.createContext({
    require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : require('node:module').createRequire(path.join(__dirname,'../main.js'))(name),
    __dirname: path.resolve(__dirname,'..'), console, setTimeout,
    process:options.platform ? Object.create(process,{platform:{value:options.platform}}) : process,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../main.js"), 'utf8') + `
    globalThis.mainSender=mainWindow.webContents;
    globalThis.roomAddress = { get: () => virtualIp, set: value => { virtualIp = value; } };
  `, context, { filename: 'main.js' });
  context.roomAddress.set('10.144.1.1');
  return {
    log,
    recommendations:()=>handlers.get('get-encoder-recommendations')({sender:context.mainSender}),
    check:encoder=>handlers.get('check-video-encoder')({sender:context.mainSender},encoder),
    start: (extra={}) => handlers.get('start-sharing')({sender:context.mainSender}, {...config,...extra}),
    stop: () => handlers.get('stop-sharing')(),
    stopOutput: id => handlers.get('stop-direct-share-output')({sender:context.mainSender},id),
    leave: () => handlers.get('leave-runtime')(),
    address: context.roomAddress, obs, media: processes.get('MediaMTX'), network: processes.get('EasyTier'),
  };
}

test('native WHIP uses the relay bridge or local live endpoint and stops before bridge cleanup',async()=>{
  const calls=[];
  const native={
    async ensureStarted(){return {actualEncoder:'libx264'};},
    async openWhipRelay({whipUrl}){calls.push(whipUrl);},
    async stop(){calls.push('native stopped');},
  };
  const r=runtime({native,publisher:{url:'http://127.0.0.1:3333/bridge/whip',close:async()=>{calls.push('bridge stopped');}}});
  await r.start({videoRelay:{host:'10.0.0.1'}});
  assert.equal(r.media.startCalls,0);
  await r.stop();
  await r.start();
  assert.equal(r.media.startCalls,1);
  await r.stop();
  assert.equal(r.obs.startCalls,0);
  assert.deepEqual(calls,['http://127.0.0.1:3333/bridge/whip','native stopped','bridge stopped',
    'http://127.0.0.1:8889/live/whip','native stopped']);
});

test('native initialization error automatically hands local WHIP to OBS',async()=>{
  const native={async ensureStarted(){throw Object.assign(Error('no device'),{fallback:true});},async stop(){}};
  const r=runtime({native});
  await r.start();
  assert.equal(r.obs.startCalls,1);
  assert.equal(r.log.length,1);
  assert.equal(r.log[0].split('\n').length,2);
  const {at,...event}=JSON.parse(r.log[0]);
  assert.ok(Date.parse(at));
  assert.deepEqual(event,{gpuVendor:'intel',path:'local',reason:'no device',requestedEncoder:'x264',nativeEncoder:null,actualEncoder:null});
  assert.equal(r.obs.publishUrl,'http://127.0.0.1:8889/live/whip');
  await r.stop();
  assert.equal(r.obs.streaming,null);
  assert.equal(r.media.child,null);
});

test('only-direct capture starts and stops without MediaMTX', async () => {
  const r = runtime();
  const directPeer = { id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', virtualIp:'10.144.1.2' };
  const second = { id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', virtualIp:'10.144.1.3' };
  await r.start({directPeer, frameRate:120});
  assert.equal(r.obs.outputFrameRate,120);
  await r.start({directPeer:second, frameRate:120});
  const url = r.obs.outputs.get(directPeer.id);
  assert.equal(new URL(url).hostname,'127.0.0.1');
  await r.stopOutput(directPeer.id);
  await assert.rejects(fetch(url),/fetch failed/);
  assert.deepEqual([...r.obs.outputs.keys()],[second.id]);
  await r.stop();
  assert.equal(r.obs.outputs.size,0);
  r.obs.startError = Error('capture unavailable');
  await assert.rejects(r.start({directPeer}),/capture unavailable/);
  assert.equal(r.media.startCalls,0);
  assert.equal(r.media.stopCalls,0);
});

test('relay connection failure takes precedence over the native generic output error and is preserved through cleanup',async()=>{
  let closed=0;const publisher={url:'http://127.0.0.1:12345/whip',startupError:Error('无法连接转发服务器，请联系服主检查转发地址、端口及 MediaMTX 是否运行'),close:async()=>{closed++;}};
  const r=runtime({publisher});r.obs.startError=Error('OBS 推流已停止 (-3)');
  await assert.rejects(r.start({videoRelay:{host:'10.0.0.1'},videoEncoder:'nvenc'}),/无法连接转发服务器/);assert.equal(closed,1);assert.equal(r.media.startCalls,0);
});

test('rapid restart waits for process exit and concurrent stops share one cleanup', async () => {
  const r = runtime();
  await r.start();
  const gate = r.media.stopGate = deferred();
  const stop = r.stop();
  assert.equal(r.stop(), stop);
  const restart = r.start();
  await tick();
  assert.equal(r.media.startCalls, 1);
  assert.equal(r.media.stopCalls, 1);
  assert.equal(r.obs.stopCalls, 1);
  gate.resolve();
  await stop;
  await restart;
  assert.equal(r.media.startCalls, 2);
  assert.ok(r.obs.streaming);
});

test('stop drains an in-flight OBS start before the next generation starts', async () => {
  const r = runtime();
  const gate = r.obs.startGate = deferred();
  const first = assert.rejects(r.start(), /取消/);
  await tick();
  const stop = r.stop();
  let stopped = false;
  stop.then(() => { stopped = true; });
  const restart = r.start();
  await tick();
  assert.equal(stopped, false);
  assert.equal(r.media.startCalls, 1);
  assert.equal(r.media.stopCalls, 1);
  r.obs.startGate = null;
  gate.resolve();
  await first;
  await stop;
  await restart;
  assert.equal(r.obs.startCalls, 2);
  assert.equal(r.media.stopCalls, 1, 'the cancelled start must not stop the new generation');
  assert.ok(r.obs.streaming);
});

test('stop during MediaMTX startup never starts OBS for the cancelled generation', async () => {
  const r = runtime();
  const gate = r.media.startGate = deferred();
  const start = assert.rejects(r.start(), /取消/);
  await tick();
  const stop = r.stop();
  await tick();
  gate.resolve();
  await start;
  await stop;
  assert.equal(r.obs.startCalls, 0);
  assert.equal(r.media.stopCalls, 1);
});

test('failed stop blocks queued restart and can be retried', async () => {
  const r = runtime();
  await r.start();
  r.media.stopError = new Error('synthetic exit failure');
  const stop = assert.rejects(r.stop(), /synthetic exit failure/);
  const restart = assert.rejects(r.start(), /synthetic exit failure/);
  await Promise.all([stop, restart]);
  assert.equal(r.media.startCalls, 1);
  r.media.stopError = null;
  await r.stop();
  await r.start();
  assert.equal(r.media.startCalls, 2);
});

test('normal startup failure rolls back resources and releases the startup guard', async () => {
  const r = runtime();
  r.obs.startError = new Error('synthetic capture failure');
  await assert.rejects(r.start(), /synthetic capture failure/);
  assert.equal(r.media.child, null);
  assert.equal(r.media.stopCalls, 1);
  r.obs.startError = null;
  await r.start();
  assert.ok(r.obs.streaming);
});

test('leaving attempts network cleanup despite media failure and clears room access', async () => {
  const r = runtime();
  await r.start();
  r.network.child = {};
  r.media.stopError = new Error('synthetic media failure');
  const leave = r.leave();
  assert.equal(r.leave(), leave, 'duplicate leave calls must coalesce');
  assert.equal(r.address.get(), null);
  await assert.rejects(leave, /synthetic media failure/);
  assert.equal(r.network.stopCalls, 1);
  assert.equal(r.network.child, null);
  assert.equal(r.address.get(), null);
  await assert.rejects(r.start(), /请先连接服务器/);
  r.media.stopError = null;
  await r.leave();
  assert.equal(r.media.child, null);
});

test('leaving independently cleans every resource and reports all failures', async () => {
  const r = runtime();
  r.obs.stopError = new Error('obs failed');
  r.media.stopError = new Error('media failed');
  r.network.stopError = new Error('network failed');
  await assert.rejects(r.leave(), error => {
    for (const message of ['obs failed', 'media failed', 'network failed']) assert.ok(error.message.includes(message));
    return true;
  });
  assert.equal(r.obs.stopCalls, 1);
  assert.equal(r.media.stopCalls, 1);
  assert.equal(r.network.stopCalls, 1);
  assert.equal(r.address.get(), null);
});

test('network cleanup starts while media shutdown is still pending', async () => {
  const r = runtime();
  await r.start();
  const gate = r.media.stopGate = deferred();
  const leave = r.leave();
  await tick();
  assert.equal(r.network.stopCalls, 1);
  assert.equal(r.address.get(), null);
  gate.resolve();
  await leave;
});
test('publishers finish before local MediaMTX is stopped',async()=>{
  const r=runtime();await r.start();const gate=r.obs.stopGate=deferred();const stopped=r.stop();await tick();assert.equal(r.media.stopCalls,0);gate.resolve();await stopped;assert.equal(r.media.stopCalls,1);
});

test('Intel still recommends QSV and preflights the OBS encoder when native QSV is absent',async()=>{
  const r=runtime({native:{},platform:'win32'});
  const info=await r.recommendations();
  assert.equal(info.primaryVendor,'intel');
  assert.equal(info.recommended,'qsv');
  assert.deepEqual([...info.available],['qsv','qsv-av1','qsv-hevc','x264']);
  for (const encoder of ['qsv','qsv-av1','qsv-hevc']) {
    assert.equal(await r.check(encoder),true);
    assert.equal(r.obs.probed,encoder);
  }
});
