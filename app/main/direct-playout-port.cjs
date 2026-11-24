const { createDirectRtp } = require('./direct-rtp-playout.cjs');

function createDirectPlayoutPort(port, offer, requestKeyframe) {
  const pending={audio:0,video:0};
  const waiting=[];
  const discarded={audio:0,video:0};
  let dropped=0,peak=0,videoReceived=0,needsKey=false,lastKey=-Infinity,closed=false;
  function askKey() {
    const now=Date.now();
    if (now-lastKey>=250) {lastKey=now;requestKeyframe();}
  }
  function send(unit){
    pending[unit.kind]++;
    peak=Math.max(peak,pending.video+pending.audio);
    port.postMessage({...unit,data:Uint8Array.from(unit.data)});
  }
  function flushVideo(){
    while(waiting.length&&pending.video<3)send(waiting.shift());
  }
  const receiver=createDirectRtp(offer,{requestKeyframe:askKey,emit(unit){
    if(closed)return;
    const {kind,key}=unit;
    if(kind==='audio'){
      if(pending.audio<5)send(unit);
      else {dropped++;discarded.audio++;}
      return;
    }
    videoReceived++;
    if(waiting.length===3){
      dropped+=waiting.length;
      discarded.video+=waiting.length;
      waiting.length=0;
      needsKey=true;
      if(!key)askKey();
    }
    if(needsKey&&!key){dropped++;discarded.video++;return;}
    waiting.push({...unit,reset:needsKey||unit.reset});
    needsKey=false;
    flushVideo();
  }});
  port.on('message',({data})=>{
    if(data==='keyframe')askKey();
    else if(data==='audio'||data==='video'){
      pending[data]=Math.max(0,pending[data]-1);
      if(data==='video')flushVideo();
    }else if(data==='stats')port.postMessage({kind:'stats',dropped,discarded,videoReceived,videoDrops:receiver.videoDrops,peak,senderClock:receiver.synchronized});
  });
  port.start();
  return {
    packet:(kind,packet,now)=>receiver.push(kind,packet,now),
    report:(kind,report)=>receiver.report(kind,report),
    close(){closed=true;waiting.length=0;receiver.close();port.close();},
  };
}
module.exports={createDirectPlayoutPort};
