const { BrowserWindow, ipcMain, utilityProcess, MessageChannelMain } = require('electron');
const { setTimeout: sleep } = require('node:timers/promises');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { ScreenObsRuntime } = require('../../main/screen-obs-runtime.cjs');
const { createDirectShareOutputs } = require('../../main/direct-share-outputs.cjs');
const { createNativeDirectWatch } = require('../../main/native-direct-watch.cjs');
const { createLocalScenePreview } = require('../../main/local-scene-preview.cjs');

async function verifyLocalPreview(directory, multipleRemote = false) {
  const windows = [], clients = new Map(), receivers=new Map();
  const previous = process.env.SCREENSH_TEST_SYNTHETIC;
  process.env.SCREENSH_TEST_SYNTHETIC = '1';
  const profile=path.join(directory,'preview');
  if (multipleRemote) {
    fs.mkdirSync(profile,{recursive:true});
    const tone=Buffer.alloc(44+48000*2);
    tone.write('RIFF');tone.writeUInt32LE(tone.length-8,4);tone.write('WAVEfmt ',8);
    tone.writeUInt32LE(16,16);tone.writeUInt16LE(1,20);tone.writeUInt16LE(1,22);
    tone.writeUInt32LE(48000,24);tone.writeUInt32LE(96000,28);tone.writeUInt16LE(2,32);
    tone.writeUInt16LE(16,34);tone.write('data',36);tone.writeUInt32LE(tone.length-44,40);
    for(let i=0;i<48000;i++)tone.writeInt16LE(Math.round(4000*Math.sin(2*Math.PI*440*i/48000)),44+i*2);
    fs.writeFileSync(path.join(profile,'synthetic.wav'),tone);
  }
  const engine = new ScreenObsRuntime(profile,(message,id)=>outputs.fail(id,message));
  const outputs = createDirectShareOutputs(engine,(channel,data)=>clients.get(data.id)?.send(channel,data),null,{legacy:true});
  const raw = process.env.SCREENSH_TEST_RAW_PREVIEW === 'true';
  const scenePreview = raw && createLocalScenePreview(engine);
  let remote;
  const config={sourceId:'fixture',sourceType:'screen',audioBitrate:128,shareAudio:multipleRemote,resolution:'1920x1080',
    frameRate:60,maxBitrate:4000,videoEncoder:process.env.SCREENSH_TEST_ENCODER||'x264'};
  const handlers = {
    'start-local-share-preview':(event,id,config)=>{
      clients.set(id,event.sender);
      const host='127.0.0.1';
      return outputs.start({peer:{id,virtualIp:host},config,virtualIp:host,local:true});
    },
    'answer-local-share-preview':(_event,data)=>outputs.accept(data),
    'stop-local-share-preview':async(_event,id)=>{ await outputs.stopOutput(id); clients.delete(id); },
    'open-local-scene-preview':(event,id,config)=>scenePreview.open({id,config,sender:event.sender}),
    'close-local-scene-preview':(_event,id)=>scenePreview.close(id),
    'open-native-direct-watch':(event,input)=>{
      const key=event.sender.id,local=input.host==='127.0.0.1';
      receivers.get(key)?.close();
      const receiver=createNativeDirectWatch({utilityProcess,MessageChannelMain,forwarder:local?null:remote.getViewerForwarder(key)});
      receivers.set(key,receiver);
      return receiver.open({...input,sender:event.sender,virtualIp:local?input.host:remote.viewerIp(key),noTun:!local});
    },
    'close-native-direct-watch':(event,id)=>receivers.get(event.sender.id)?.close(id),
  };
  for (const [channel,fn] of Object.entries(handlers)) ipcMain.handle(channel,fn);
  async function openViewer() {
    const window = new BrowserWindow({show:false,webPreferences:{preload:path.resolve(__dirname,'../../preload.js'),backgroundThrottling:false}});
    windows.push(window);
    await window.loadFile(path.join(__dirname,'smoke-player.html'));
    window.showInactive();
    return window;
  }
  async function addViewer() {
    const window=await openViewer();
    await window.webContents.executeJavaScript(`(async()=>{
      const {DirectWatchSession}=await import('../../renderer/direct-share-watch.mjs');
      window.local=new DirectWatchSession({localConfig:${JSON.stringify(config)},host:'127.0.0.1',video:document.querySelector('video'),
        onFailure:error=>{window.previewFailure=error.message;}});
      await local.start();
    })()`);
    return window;
  }
  async function addRawViewer() {
    const window=await openViewer();
    await window.webContents.executeJavaScript(`(async()=>{
      const {LocalScenePreview}=await import('../../renderer/local-scene-preview.mjs');
      const video=document.querySelector('video');
      window.rawPreview=new LocalScenePreview({config:${JSON.stringify(config)},video,
        onFailure:error=>{window.previewFailure=error.message;},onConnected(){}});
      await rawPreview.start();
    })()`,true);
    return window;
  }
  async function rawFrames(window) {
    let stats, samples = 0;
    for (let i=0;i<60;i++) {
      stats=await window.webContents.executeJavaScript(`(()=>{
        const stats=rawPreview.stats(), video=document.querySelector('video');
        if ((stats?.displayed||0)<10) return { ...stats, failure:window.previewFailure };
        const canvas=document.createElement('canvas'); canvas.width=canvas.height=1;
        const context=canvas.getContext('2d');
        context.drawImage(video,0,0,1,1);
        return {...stats,pixel:[...context.getImageData(0,0,1,1).data]};
      })()`,true);
      assert.ok(!stats.failure, stats.failure);
      if (stats.pixel) {
        assert.ok(stats.pixel[0]>125 && stats.pixel[0]<175 && stats.pixel[1]>80 && stats.pixel[2]>30 && stats.pixel[3]===255,
          'raw preview presents the OBS scene color: '+JSON.stringify(stats));
        if (++samples===5) break;
      }
      await sleep(100);
    }
    assert.equal(stats.sourceWidth,1920);
    assert.equal(stats.sourceHeight,1080);
    assert.equal(samples,5,'raw preview keeps presenting opaque scene frames');
    return stats;
  }
  async function startRemote(window, details) {
    return window.webContents.executeJavaScript(`(async({url,member,target,hostIp})=>{
      const {DirectWatchSession}=await import('../../renderer/direct-share-watch.mjs');
      await new Promise((resolve,reject)=>{
        const script=document.createElement('script');script.src='../../node_modules/socket.io-client/dist/socket.io.min.js';
        script.onload=resolve;script.onerror=reject;document.head.append(script);
      });
      const socket=io(url,{transports:['websocket'],reconnection:false});
      await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
      const request=async(event,payload)=>{
        const response=await socket.timeout(7500).emitWithAck(event,payload);
        if(!response.ok)throw Error(response.message);
        return response;
      };
      await request('join-server',member);
      window.local=new DirectWatchSession({socket,request,target,host:hostIp,video:document.querySelector('video'),
        onFailure:error=>{window.previewFailure=error.message;}});
      await local.start();
      return local.id;
    })(${JSON.stringify(details)})`);
  }
  async function frames(window, minimum=10, loopback=true) {
    let stats;
    for (let i=0;i<60;i++) {
      stats=await window.webContents.executeJavaScript(`(()=>{
        const stats=local.native?.stats();
        return {frames:stats?.displayed,width:stats?.sourceWidth,height:stats?.sourceHeight,codec:stats?.codec,
          audio:stats?.audio,transport:stats?.transport,failure:window.previewFailure, state:local.connectionState, dropped:stats?.dropped};
      })()`,true);
      assert.ok(!stats.failure,stats.failure);
      if (stats.frames>=minimum && stats.codec && (loopback || stats.audio?.peak>0.02)) break;
      await sleep(100);
    }
    assert.ok(stats.frames>=minimum,'this receiver continues decoding video: '+JSON.stringify(stats));
    assert.equal(stats.width,1920); assert.equal(stats.height,1080);
    if(process.env.SCREENSH_TEST_REQUIRE_LIBWEBRTC==='true')assert.equal(stats.transport,'libwebrtc');
    assert.equal(stats.codec.startsWith('av01.'),config.videoEncoder.endsWith('-av1'));
    if(!loopback)assert.ok(stats.audio?.peak>0.02,'remote viewer decodes OBS audio: '+JSON.stringify(stats));
    return stats;
  }
  try {
    if (multipleRemote) {
      const preview=await (raw ? addRawViewer() : addViewer());
      if (raw) {
        await rawFrames(preview);
        assert.equal(engine.outputs.size,0,'raw preview has no encoder output');
      }
      const worker=engine.worker, first=await openViewer(), second=await openViewer();
      remote=await require('./direct-share-fixture.cjs').createDirectShareFixture({
        startBrowserViewer:details=>startRemote(first,details), closeReceiver:()=>{},
        extraBrowserViewers:[{sender:second.webContents.id,start:details=>startRemote(second,details),close:()=>{}}],
      });
      await Promise.all(remote.outputs.map(({id,url})=>engine.startOutput(id,config,url)));
      const initial=await Promise.all([raw ? rawFrames(preview) : frames(preview),frames(first,10,false),frames(second,10,false)]);
      assert.equal(engine.outputs.size,raw ? 2 : 3);
      assert.equal(engine.worker,worker);
      await preview.webContents.executeJavaScript(raw ? 'rawPreview.close()' : 'local.close()');
      if (raw) {
        await scenePreview.close();
        assert.equal(engine.preview,null);
        await Promise.all([frames(first,initial[1].frames+10,false),frames(second,initial[2].frames+10,false)]);
      }
      await engine.stopOutput(remote.outputs[0].id);
      await remote.outputs[0].end();
      const surviving=await frames(second,initial[2].frames+30,false);
      console.log(raw ? 'RAW_PREVIEW_MULTIVIEW_OK' : 'DIRECT_MULTIVIEW_OK',JSON.stringify({initial,surviving}));
      return;
    }
    const [preview,first,second]=await Promise.all([addViewer(),addViewer(),addViewer()]);
    const initial=await Promise.all(windows.map(window=>frames(window)));
    const worker=engine.worker;
    assert.equal(engine.outputs.size,3);
    await preview.webContents.executeJavaScript('local.close()');
    await Promise.all([frames(first,initial[1].frames+30),frames(second,initial[2].frames+30)]);
    const before=await frames(second);
    await first.webContents.executeJavaScript('local.close()');
    const surviving=await frames(second,before.frames+30);
    assert.equal(engine.worker,worker,'all outputs use the same capture worker');
    console.log('LOCAL_PREVIEW_MULTIOUTPUT_OK',JSON.stringify({initial,surviving}));
  } finally {
    if (raw) await scenePreview.close();
    for(const receiver of receivers.values())receiver.close();
    await outputs.stop();
    try { await engine.shutdown(); } finally { await remote?.close(); }
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
    if (previous === undefined) delete process.env.SCREENSH_TEST_SYNTHETIC;
    else process.env.SCREENSH_TEST_SYNTHETIC=previous;
    for (const window of windows) window.destroy();
  }
}
module.exports = { verifyLocalPreview };
