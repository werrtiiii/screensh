const { MessageChannelMain } = require('electron');
const assert = require('node:assert/strict');
const { createDirectRtp } = require('../../main/direct-rtp-playout.cjs');

async function createPlayoutFixture(window, requestKeyframe, delayMs) {
  const run = script => window.webContents.executeJavaScript(script,true);
  await run(`(async()=>{
    const {createDirectPlayout}=await import('../../renderer/direct-playout.mjs');
    const canvas=document.createElement('canvas');
    canvas.style='position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:black';
    canvas.width=innerWidth;canvas.height=Math.round(canvas.width*9/16);
    document.body.replaceChildren(canvas);
    const context=canvas.getContext('2d',{alpha:false});
    window.readColor=()=>[...context.getImageData(canvas.width/2,canvas.height/2,1,1).data];
    let connection;
     const encoded=[];
     const flush=()=>{
       while(connection&&encoded.length&&playout.push(encoded[0])!==false){
         encoded.shift();
         connection.postMessage('video');
       }
     };
    window.playout=await createDirectPlayout(canvas,{
      muted:true,delayMs:${delayMs},onVideoReady:flush,
      onFailure:error=>{window.playoutError=String(error);},
    });
    window.addEventListener('message',event=>{
      if(event.source!==window||event.data!=='direct-playout-port')return;
      connection=event.ports[0];
      connection.onmessage=({data})=>{
        if(data.kind==='video'){encoded.push(data);flush();}
        else if(data.kind==='audio'){playout.push(data);connection.postMessage('audio');}
      };
    });
  })()`);
  const {port1, port2} = new MessageChannelMain();
  const pending = { audio:0, video:0 };
  const age = { audio:[], video:[] };
  let receiver, closed, dropped = 0, largestPending = 0, videoNeedsKey = false, lastKeyRequest = -Infinity;
  function recoverVideo() {
    videoNeedsKey = true;
    const now = Date.now();
    if (now - lastKeyRequest >= 250) { lastKeyRequest = now; requestKeyframe(); }
  }
  port1.on('message',({data})=>{
    if (data === 'keyframe') requestKeyframe();
    else if (data === 'audio' || data === 'video') pending[data] = Math.max(0,pending[data]-1);
  });
  port1.start();
  window.webContents.postMessage('direct-playout-port',null,[port2]);
  return {
    offer(sdp) {
      receiver = createDirectRtp(sdp,{ requestKeyframe, emit:unit=>{
        if (closed) return;
        const history = age[unit.kind];
        history.push(Math.round(Date.now()-unit.time));
        if (history.length > 120) history.shift();
        if (pending[unit.kind] >= (unit.kind === 'video' ? 3 : 5)) {
          dropped++;
          if (unit.kind === 'video') recoverVideo();
          return;
        }
        const reset = unit.kind === 'video' && videoNeedsKey;
        if (reset) {
          if (!unit.key) { dropped++; return; }
          videoNeedsKey = false;
        }
        port1.postMessage({...unit,reset,data:Uint8Array.from(unit.data)});
        pending[unit.kind]++;
        largestPending = Math.max(largestPending,pending.video+pending.audio);
      } });
    },
    packet: (kind,packet) => receiver?.push(kind,packet),
    report: (kind,report) => receiver?.report(kind,report),
    async snapshot() {
      const read = await run('({error:window.playoutError,stats:playout.stats()})');
      assert.ok(!read.error,read.error);
      const arrivalAgeMs=Object.fromEntries(Object.entries(age).map(([kind,times])=>{
        const sorted=[...times].sort((a,b)=>a-b);
        return [kind,[sorted[0],sorted[Math.floor(sorted.length/2)],sorted.at(-1)]];
      }));
      return {...read.stats,bridgeDropped:dropped,bridgePeak:largestPending,senderClock:receiver.synchronized,arrivalAgeMs};
    },
    async close() {
      closed = true;
      port1.close();
      if (!window.isDestroyed()) await run('playout.close()').catch(()=>{});
    },
  };
}
module.exports = { createPlayoutFixture };
