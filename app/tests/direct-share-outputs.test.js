const test = require('node:test');
const assert = require('node:assert/strict');
const { createDirectShareOutputs } = require('../main/direct-share-outputs.cjs');

test('a stalled shared encoder is reopened and then falls back to software H264', async t => {
  t.mock.timers.enable({apis:['setInterval','Date']});
  const frames=new Map(), encoders=[], ended=[];
  const outputs=createDirectShareOutputs({
    outputFrameCount:id=>frames.get(id),
    async startOutput(id,config){frames.set(id,0);encoders.push(config.videoEncoder);},
    async stopOutput(id){frames.delete(id);},
  },(event,payload)=>ended.push({event,...payload}),undefined,{legacy:true});
  t.after(()=>outputs.stop());
  const start=id=>outputs.start({
    peer:{id,virtualIp:'127.0.0.1'},virtualIp:'127.0.0.1',local:true,config:{videoEncoder:'nvenc'},
  });
  const tick=()=>t.mock.timers.tick(1000);
  async function waitForStall() {
    for(let i=0;i<8;i++)tick();
    await new Promise(setImmediate);
  }

  await start('a'); await start('b');
  // Healthy output B prevents a per-viewer slowdown from restarting the encoder.
  for(let i=0;i<10;i++){frames.set('b',i);tick();}
  assert.equal(ended.length,0);
  await waitForStall();
  assert.deepEqual(ended.map(event=>event.id),['a','b']);
  await start('c');
  await waitForStall();
  await start('d');
  assert.deepEqual(encoders,['nvenc','nvenc','nvenc','x264']);
  await waitForStall();
  await assert.rejects(start('e'),/画面编码多次失败，共享已停止，请重新共享/);
  await outputs.stop();
  await start('f');
  assert.equal(encoders.at(-1),'nvenc');
});

test('preview and WHIP share capture until the last subscriber leaves', async () => {
  let instances=0, stops=0, session, failure;
  const outputs=createDirectShareOutputs({},()=>{},null,{available:()=>true,createPublisher:({previewPipe,previewToken})=>{
    assert.ok(previewPipe.includes('screensh-native-'));
    assert.equal(previewToken.toString().length,32);
    instances++;
    return {
      ensureStarted:async()=>({width:640}), openWhipRelay:async value=>{session=value;},
      stop:async()=>{stops++;}, closePeer:async()=>{},
    };
  }});
  await outputs.startPreview('raw',{});
  const result=await outputs.startWhip({},'http://localhost/live/whip',message=>{failure=message;});
  assert.equal(result.width,640);
  assert.equal(instances,1);
  await outputs.stopPreview('raw');
  assert.equal(stops,0);
  assert.equal(outputs.publishing,true);
  session.onEnd('disconnected');
  assert.equal(failure,'disconnected');
  assert.equal(outputs.active,false);
  assert.equal(stops,1);
});

test('WHIP signaling failure releases publisher and permits a new session', async()=>{
  let stops=0;
  const ids=new Set();
  const outputs=createDirectShareOutputs({},()=>{},null,{available:()=>true,createPublisher:()=>({
    ensureStarted:async()=>({}), openWhipRelay:async({id})=>{ids.add(id);throw Error('timeout');},
    stop:async()=>{stops++;},
  })});
  for(let i=0;i<2;i++) await assert.rejects(outputs.startWhip({},'url',()=>{}),/timeout/);
  assert.equal(ids.size,2);
  assert.equal(stops,2);
  assert.equal(outputs.active,false);
});

test('a native direct viewer and raw preview share the same publisher',async()=>{
  let starts=0,stops=0,peers=0;
  const outputs=createDirectShareOutputs({},()=>{},null,{available:()=>true,createPublisher:()=>{
    starts++;
    return {ensureStarted:async()=>({}),openPeer:async()=>{peers++;},closePeer:async()=>{},stop:async()=>{stops++;}};
  }});
  const config={sourceType:'window',videoEncoder:'x264'};
  await outputs.startPreview('raw',config);
  await outputs.start({peer:{id:'watch'},config});
  assert.equal(peers,1);
  assert.equal(starts,1);
  await outputs.stopOutput('watch');
  assert.equal(stops,0);
  await outputs.stopPreview('raw');
  assert.equal(stops,1);
});

test('missing QSV variants route unchanged to OBS without attempting native or x264',async()=>{
  const {missingQsv} = require('../main/native-direct-publisher.cjs');
  const attempts=[],events=[],obs=[];
  const outputs=createDirectShareOutputs({
    async start(config){obs.push(config.videoEncoder);return {actualEncoder:'obs_'+config.videoEncoder};},
    async stopAndWait(){},
  },()=>{},null,{
    legacy:false,available:()=>true,registeredEncoders:async()=>[],
    createPublisher:()=>{attempts.push('native');},logFallback:e=>events.push(e),
  });
  const qsv=['qsv','qsv-hevc','qsv-av1'];
  for (const videoEncoder of qsv) {
    assert.equal(await missingQsv(videoEncoder,async options=>options),false);
    await outputs.startWhip({videoEncoder,videoRelay:{}},'relay-url');
    await outputs.stop();
  }
  assert.equal(await missingQsv('nvenc',async()=>[]),false);
  assert.deepEqual(attempts,[]);
  assert.deepEqual(obs,qsv);
  assert.deepEqual(events.map(e=>[e.path,e.requestedEncoder,e.actualEncoder]),
    qsv.map(id=>['relay',id,'obs_'+id]));
  assert.ok(events.every(e=>/not registered/.test(e.reason)));
});

test('runtime fallback reconnects direct viewers to the OBS adapter until share stop',async t=>{
  let fallback,starts=0;
  const ended=[],events=[],urls=[];
  const outputs=createDirectShareOutputs({
    async startOutput(id,config,url){urls.push(url);return {actualEncoder:'obs_nvenc'};},
    async stopOutput(){},
  },(channel,payload)=>ended.push({channel,...payload}),null,{
    legacy:false,available:()=>true,logFallback:e=>events.push(e),
    createPublisher(options) {
      starts++;
      fallback=options.onFallback;
      return {actualEncoder:'libx264',ensureStarted:async()=>({}),openPeer:async()=>{},stop:async()=>{}};
    },
  });
  t.after(()=>outputs.stop());
  const start=(id,local=false)=>outputs.start({peer:{id,virtualIp:'127.0.0.1'},
    virtualIp:'127.0.0.1',config:{videoEncoder:'nvenc'},local});
  await start('a');
  fallback('D3D failure after rebuild');
  await outputs.stopOutput('a');
  assert.equal(ended[0].channel,'direct-share-local-ended');
  assert.doesNotMatch(ended[0].message,/D3D/);
  await start('b');
  await start('c',true);
  assert.equal(starts,1);
  assert.equal(urls.length,2);
  assert.ok(urls.every(url=>url.startsWith('http://127.0.0.1:')));
  assert.equal(events[0].nativeEncoder,'libx264');
  assert.equal(events[0].actualEncoder,'obs_nvenc');
  assert.deepEqual(events.map(e=>e.path),['direct','encoded-preview']);
  await outputs.stop();
  await start('d');
  assert.equal(starts,2);
});

test('a failed relay publisher drains before OBS takeover and rebinds raw preview',async t=>{
  const deletion=Promise.withResolvers(), rebound=Promise.withResolvers(), published=Promise.withResolvers();
  let fallback,starts=0;
  const events=[],ended=[];
  const engine={
    previewPipe:'obs-pipe',previewToken:Buffer.from('obs'),
    async start(){starts++;published.resolve(this.publishUrl);return {actualEncoder:'obs_nvenc'};},
    async startPreview(id){return id;},async stopAndWait(){},
  };
  const outputs=createDirectShareOutputs(engine,()=>{},null,{
    legacy:false,available:()=>true,logFallback:e=>events.push(e),
    createPublisher(options) {
      fallback=options.onFallback;
      return {actualEncoder:'h264_nvenc',ensureStarted:async()=>({}),openWhipRelay:async()=>{},stop:()=>deletion.promise};
    },
  });
  t.after(()=>outputs.stop());
  const config={videoEncoder:'nvenc',videoRelay:{}};
  await outputs.startWhip(config,'same-relay-url',e=>ended.push(e));
  await outputs.startPreview('raw',config,rebound.resolve);
  fallback('publisher exited (1)');
  fallback('stale exit');
  await new Promise(setImmediate);
  assert.equal(starts,0);
  deletion.resolve();
  assert.equal(await published.promise,'same-relay-url');
  assert.equal(await rebound.promise,'raw');
  assert.equal(outputs.previewPipe,engine.previewPipe);
  assert.equal(outputs.previewToken,engine.previewToken);
  assert.equal(starts,1);
  assert.deepEqual(ended,[]);
  assert.deepEqual(events.map(e=>e.path).sort(),['raw-preview','relay']);
  assert.equal(events.find(e=>e.path==='relay').actualEncoder,'obs_nvenc');
});

test('stopping during takeover does not resurrect the publisher',async()=>{
  let fallback,starts=0;
  const gate=Promise.withResolvers();
  const outputs=createDirectShareOutputs({async start(){starts++;}},()=>{},null,{
    legacy:false,available:()=>true,
    createPublisher(options) {
      fallback=options.onFallback;
      return {ensureStarted:async()=>({}),openWhipRelay:async()=>{},stop:()=>gate.promise};
    },
  });
  await outputs.startWhip({},'local-url',()=>assert.fail());
  fallback('rebuild failed');
  const stop=outputs.stop();
  gate.resolve();
  await stop;
  assert.equal(starts,0);
  assert.equal(outputs.active,false);
});

test('technical failures go only to the fallback log when OBS cannot start either',async()=>{
  const events=[];
  const outputs=createDirectShareOutputs({async start(){throw Error('OBS internal detail');}},()=>{},null,{
    legacy:false,available:()=>true,logFallback:e=>events.push(e),
    createPublisher:()=>({async ensureStarted(){throw Error('driver failure');},async stop(){}}),
  });
  await assert.rejects(outputs.startWhip({},'local-url'),/^Error: 共享画面启动失败/);
  assert.equal(events[0].reason,'driver failure');
  assert.equal(events[0].error,'OBS internal detail');
  assert.equal(outputs.active,false);
});

test('an explicit WHIP first-frame fallback also routes authenticated web sharing through OBS',async t=>{
  const events=[],calls=[];
  const outputs=createDirectShareOutputs({
    async start(){calls.push('main');},
    async startOutput(id,config,url){calls.push([id,config.webShareToken,url]);},
    async stopOutput(id){calls.push('stop '+id);},
    async stopAndWait(){},
  },()=>{},null,{
    legacy:false,available:()=>true,logFallback:e=>events.push(e),
    createPublisher:()=>({async ensureStarted(){return {};},async stop(){},
      async openWhipRelay(){throw Object.assign(Error('first frame timeout'),{fallback:true});}}),
  });
  t.after(()=>outputs.stop());
  await outputs.startWhip({},'local-url');
  await outputs.startWebShareWhip({config:{},whipUrl:'web-url',token:'private-value'});
  await outputs.stopWebShareWhip();
  assert.deepEqual(calls,['main',['__web_share__','private-value','web-url'],'stop __web_share__']);
  assert.deepEqual(events.map(e=>e.path),['local','web']);
  assert.doesNotMatch(JSON.stringify(events),/private-value/);
});
