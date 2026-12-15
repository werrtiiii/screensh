const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createDirectDecodedPort}=require('../main/direct-decoded-port.cjs');

test('background video is sampled before IPC, releases every skipped texture and keeps audio live',t=>{
  t.mock.timers.enable({apis:['Date'],now:10000});
  const port=new EventEmitter(), sent=[], released=[];
  Object.assign(port,{start(){},close(){},postMessage:data=>sent.push(data.kind)});
  let frame;
  const stream=createDirectDecodedPort(port,'',()=>{},assert.fail,()=>sent.push('texture'),callback=>{
    frame=callback;
    return {releaseTexture:id=>released.push(id),close(){}};
  });
  const push=i=>frame({timestampUs:i*1000,format:4,generation:0,width:16,height:16,texture:{handle:i}});
  const message=data=>port.emit('message',{data});
  try{
    push(1);push(2);push(3);
    message({kind:'background',background:true});
    stream.acknowledgeVideo();stream.acknowledgeVideo();
    for(let i=4;i<=63;i++){
      push(i);stream.acknowledgeVideo();
      frame({format:3,timestampUs:i*1000});message('audio');
      t.mock.timers.tick(16);
    }
    assert.equal(sent.filter(x=>x==='audio').length,60);
    assert.ok(released.length>=58,'discarded '+released.length+' of 61 textures');
    assert.equal(new Set(released).size,released.length);
    assert.ok(sent.filter(x=>x==='texture').length>=3,'watchdog still receives video');
    message({kind:'background',background:false});
    const n=sent.length;
    push(64);push(65);
    assert.equal(sent.length,n+2);
    message({kind:'background',background:true});
    message({kind:'background',background:false});
    stream.acknowledgeVideo();
    push(66);push(67);
    assert.equal(sent.length,n+3);
  }finally{stream.close();}
  assert.ok(released.includes(67));
});

test('PCM alone starts Web Audio, retains first samples and drops withdrawn legs during setup',async t=>{
  const {createDirectTrackPlayout}=await import('../renderer/direct-track-playout.mjs');
  const contexts=[],nodes=[],posted=[],played=[],errors=[];
  const gain={gain:{},connect(){}};
  let ready;
  const moduleReady=new Promise(resolve=>{ready=resolve;});
  const mocks={
    MediaStreamTrackGenerator:class{writable={getWriter:()=>({abort:async()=>{}})};stop(){}},
    MediaStream:class{},VideoFrame:class{},
    AudioContext:class{
      constructor(){contexts.push(this);}
      audioWorklet={addModule:()=>moduleReady};
      createGain(){return gain;}
      async resume(){}
      async close(){this.closed=true;}
    },
    AudioWorkletNode:class{
      constructor(){nodes.push(this);}
      port={postMessage:data=>posted.push(data)};
      connect(){return gain;}
      disconnect(){}
    },
  };
  for(const [key,value] of Object.entries(mocks)){
    const old=global[key];global[key]=value;
    t.after(()=>{if(old===undefined)delete global[key];else global[key]=old;});
  }
  const video=Object.assign(new EventTarget(),{muted:true,volume:.25});
  const create=()=>createDirectTrackPlayout(video,{audioEnabled:true,onLegAudio:id=>played.push(id),onFailure:e=>errors.push(e)});
  const timeout=setTimeout(ready,50);
  const p=await create(),cancelled=await create();
  clearTimeout(timeout);
  assert.equal(contexts.length,0);
  const pcm=n=>({width:1,height:1,data:new Float32Array([n]),due:Date.now()});
  p.audio(pcm(.25),'keep');p.audio(pcm(.5),'drop');p.audio(pcm(.75),'keep');
  p.discardAudioLeg('drop');
  cancelled.audio(pcm(1));cancelled.close();
  assert.equal(contexts.length,2);
  ready();await new Promise(setImmediate);
  assert.equal(nodes.length,1);
  assert.deepEqual(posted.map(x=>x.left[0]),[.25,.75]);
  assert.equal(gain.gain.value,0);
  video.muted=false;video.dispatchEvent(new Event('volumechange'));
  assert.equal(gain.gain.value,.25);
  assert.deepEqual(played,[]);
  nodes[0].port.onmessage({data:{playedLeg:'keep'}});
  assert.deepEqual(played,['keep']);
  p.close();
  assert.ok(contexts.every(c=>c.closed));
  assert.deepEqual(errors,[]);
});

test('WHEP suppresses only received video and restores for picture-in-picture',async t=>{
  const {observeWatchVisibility}=await import('../renderer/live-playback.mjs');
  let update,disposed=false;
  const previous=global.window;
  global.window={electronAPI:{onWindowState:fn=>{update=fn;return ()=>{disposed=true;};}}};
  t.after(()=>{global.window=previous;});
  const audio={kind:'audio',enabled:true},track={kind:'video',enabled:true};
  const video=Object.assign(new EventTarget(),{srcObject:{getTracks:()=>[audio,track]}});
  assert.equal(typeof observeWatchVisibility,'function');
  const stop=observeWatchVisibility(video);
  update({background:true});
  assert.deepEqual([track.enabled,audio.enabled],[false,true]);
  video.dispatchEvent(new Event('enterpictureinpicture'));
  assert.equal(track.enabled,true);
  video.dispatchEvent(new Event('leavepictureinpicture'));
  assert.equal(track.enabled,false);
  update({background:false});
  assert.equal(track.enabled,true);
  stop();
  assert.ok(disposed);
});

test('a skipped candidate texture is closed even when its shared output returns no promise',async t=>{
  const {NativeDirectView}=await import('../renderer/native-direct-view.mjs');
  const previousWindow=global.window, previousFrame=global.VideoFrame;
  global.window=Object.assign(new EventTarget(),{electronAPI:{openNativeDirectWatch:async()=>'',onNativeDirectEnded:()=>()=>{}}});
  global.VideoFrame=class {count=0;close(){this.count++;}};
  const view=new NativeDirectView({id:'skip',video:new EventTarget(),output:{gpu(){}}});
  t.after(()=>{view.close();global.window=previousWindow;global.VideoFrame=previousFrame;});
  await view.start();
  const frame=new VideoFrame();
  view.onPort({source:window,data:{type:'screensh-native-direct-texture',id:'skip',generation:1,frame}});
  await new Promise(setImmediate);
  assert.equal(frame.count,1);
});
