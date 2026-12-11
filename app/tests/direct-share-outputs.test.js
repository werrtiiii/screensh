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
  },(event,payload)=>ended.push({event,...payload}));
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
