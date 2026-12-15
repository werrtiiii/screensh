const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createDirectDecodedPort}=require('../main/direct-decoded-port.cjs');

// Real receiver queue and watch session, with a deterministic IPC delay and display.
async function switchingWatch(t,lateAt) {
  const {DirectWatchSession}=await import('../renderer/direct-share-watch.mjs');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const elapsed=()=>Date.now()-10000;
  const previous=global.window, listeners=new Set(), events=[];
  global.window=Object.assign(new EventTarget(),{electronAPI:{
    openNativeDirectWatch:async()=>'answer',onNativeDirectEnded:()=>()=>{},
    onWindowState(fn){listeners.add(fn);fn({background:true});return ()=>listeners.delete(fn);},
  }});
  const video=Object.assign(new EventTarget(),{volume:1,muted:true});
  const session=new DirectWatchSession({socket:{off(){},connected:false},target:'host',video,audioEnabled:false,
    request:async(event,{id})=>{
      events.push([event,elapsed()]);
      if(event==='direct-share-relay-ready')setTimeout(()=>session.commit({id,watchId:'watch',provisional:true}),10);
    },
  });
  session.watchId='watch';
  session.playout={start(){},close(){},discardAudioLeg(){},canWriteVideo:due=>Date.now()-due<=50,
    video(_unit,id){if(id)session.presented(id,'video');}};
  t.after(()=>{session.close();global.window=previous;});
  async function open(id) {
    await session.offer({id,origin:'host',watchId:'watch'},()=>{});
    const worker=new EventEmitter(),sent=[];
    const port={postMessage:data=>worker.emit('message',{data}),close:()=>stream.close()};
    Object.assign(worker,{start(){},close(){},postMessage(data){
      if(data.kind!=='video')return;
      sent.push(elapsed());
      if(id==='new'&&elapsed()===lateAt)setTimeout(()=>port.onmessage({data}),60);
      else void port.onmessage({data});
    }});
    let push;
    const stream=createDirectDecodedPort(worker,'',()=>{},assert.fail,null,callback=>{
      push=callback;return {close(){}};
    });
    await session.pending.view.onPort({source:window,data:{type:'screensh-native-direct-port',id},ports:[port]});
    const offset=id==='old'?1000:0;
    return {sent,push:()=>push({generation:0,format:1,width:16,height:16,sourceUs:Date.now()*1000-offset})};
  }
  const old=await open('old');
  session.commit({id:'old',watchId:'watch'});
  const next=await open('new');
  async function frame(ms=20){
    // Deliver the provisional commit halfway between the first two frames.
    for(let step=0;step<ms;step+=10)t.mock.timers.tick(10);
    old.push();next.push();
    await Promise.resolve();
  }
  await frame(0);
  return {session,video,old,next,events,frame,listeners};
}

for(const lateAt of [500,20])test('hidden 50 FPS switch survives a late frame at '+lateAt+' ms',async t=>{
  const {session,old,next,events,frame,video,listeners}=await switchingWatch(t,lateAt);
  for(let i=0;i<50 && events.length<2;i++)await frame();
  assert.deepEqual(events,[['direct-share-relay-ready',0],['direct-share-relay-presented',lateAt===20?40:20]]);
  assert.deepEqual(old.sent,[0]);
  const count=next.sent.length;
  for(let i=0;i<4;i++)await frame();
  assert.ok(next.sent.length-count<=1,'presentation restores sampling before the final commit');
  session.commit({id:'new',watchId:'watch'});
  for(let i=0;i<20;i++)await frame();
  assert.ok(next.sent.length-count<=1,'successful switch returns to sampling');
  video.dispatchEvent(new Event('enterpictureinpicture'));
  await frame();await frame();
  assert.equal(next.sent.at(-1)-next.sent.at(-2),20);
  video.dispatchEvent(new Event('leavepictureinpicture'));
  await frame();await frame();
  const sampled=next.sent.length;
  await frame();
  assert.equal(next.sent.length,sampled);
  for(const notify of listeners)notify({background:false});
  await frame();await frame();
  assert.equal(next.sent.length,sampled+2);
});

for(const action of ['disconnect','cancel','close'])test('hidden candidate stops fast delivery on '+action,async t=>{
  const {session,old,next,frame,listeners}=await switchingWatch(t,20);
  await frame();
  assert.deepEqual(next.sent,[0,20]);
  if(action==='cancel')await session.ended({id:'new'});
  else session[action]();
  for(let i=0;i<20;i++)await frame();
  assert.equal(next.sent.length,action==='disconnect'?3:2);
  assert.deepEqual(old.sent,[0]);
  assert.equal(listeners.size,action==='disconnect'?2:action==='cancel'?1:0);
});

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
