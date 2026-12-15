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
  const outputs=createDirectShareOutputs({},()=>{},null,{createPublisher:({previewPipe,previewToken})=>{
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

test('WHIP first-frame failure releases publisher and permits a new session', async()=>{
  let stops=0;
  const ids=new Set();
  const outputs=createDirectShareOutputs({},()=>{},null,{createPublisher:()=>({
    ensureStarted:async()=>({}), openWhipRelay:async({id})=>{ids.add(id);throw Error('timeout');},
    stop:async()=>{stops++;},
  })});
  for(let i=0;i<2;i++) await assert.rejects(outputs.startWhip({},'url',()=>{}),/timeout/);
  assert.equal(ids.size,2);
  assert.equal(stops,2);
  assert.equal(outputs.active,false);
});

test('a native direct viewer and raw preview share the same publisher', {skip:process.platform!=='win32'},async()=>{
  let starts=0,stops=0,peers=0;
  const outputs=createDirectShareOutputs({},()=>{},null,{createPublisher:()=>{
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
