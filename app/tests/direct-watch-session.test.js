const {test}=require('node:test');
const assert=require('node:assert/strict');

test('a direct watch without the optional relay addon advertises legacy receive capability',async()=>{
  const {DirectWatchSession}=await import('../renderer/direct-share-watch.mjs');
  global.window={electronAPI:{canUseNativeDirectRelay:async()=>false}};
  const session=new DirectWatchSession({socket:{on(){},off(){},connected:true},target:'host',relayVersion:1,allowRelay:true,
    request:async(event,payload)=>{
      assert.equal(event,'direct-share-watch');
      assert.equal(payload.relayVersion,0);
      assert.equal(payload.allowRelay,false);
      assert.deepEqual(payload.videoCodecs,['h264','av1']);
      return {id:'direct'};
    },
  });
  try { await session.start(); assert.equal(session.id,'direct'); }
  finally { delete global.window; }
});

test('native direct viewers advertise HEVC only to servers that support it',async()=>{
  const {DirectWatchSession}=await import('../renderer/direct-share-watch.mjs');
  global.window={electronAPI:{canUseNativeDirectRelay:async()=>true}};
  try {
    for (const hevcSupported of [false,true]) {
      const session=new DirectWatchSession({socket:{on(){},off(){},connected:true},target:'host',relayVersion:0,hevcSupported,
        request:async(event,payload)=>{
          assert.equal(event,'direct-share-watch');
          assert.equal(payload.relayVersion,0);
          assert.deepEqual(payload.videoCodecs,hevcSupported ? ['h264','hevc','av1'] : ['h264','av1']);
          return {id:'direct'};
        },
      });
      await session.start();
      assert.equal(session.id,'direct');
    }
  } finally { delete global.window; }
});

test('an active direct leg reports RTP network metrics through the shared player',async t=>{
  const {DirectWatchSession}=await import('../renderer/direct-share-watch.mjs');
  t.mock.timers.enable({apis:['Date'],now:1000});
  const previousWindow=global.window;
  global.window=Object.assign(new EventTarget(),{electronAPI:{
    openNativeDirectWatch:async()=>'answer',
    onNativeDirectEnded:()=>()=>{},
  }});
  const feedback=[];
  const session=new DirectWatchSession({socket:{off(){},connected:false},target:'host',video:new EventTarget(),onNetwork:stats=>feedback.push(stats)});
  session.watchId='watch';
  session.playout={start(){},close(){},canWriteVideo:()=>true,video(){}};
  try {
    await session.offer({id:'direct',from:'host',origin:'host',watchId:'watch'},()=>{});
    session.commit({id:'direct',watchId:'watch'});
    const port={postMessage(){},close(){}};
    session.native.onPort({source:window,data:{type:'screensh-native-direct-port',id:'direct'},ports:[port]});
    await port.onmessage({data:{kind:'video',generation:0,sourceUs:100}});
    await port.onmessage({data:{kind:'stats',packetsReceived:100,packetsLost:0}});
    t.mock.timers.tick(2000);
    await port.onmessage({data:{kind:'stats',packetsReceived:199,packetsLost:1,rttMs:25}});
    assert.deepEqual(feedback,[{loss:1,rtt:25,buffer:null,jitter:null,nackCount:null}]);
  } finally {
    session.close();
    global.window=previousWindow;
  }
});

test('a provisional switch keeps the old view until both tracks play and rolls back on rejection',async()=>{
  const {DirectWatchSession}=await import('../renderer/direct-share-watch.mjs');
  const previousWindow=global.window;
  global.window={electronAPI:{}};
  try {
    const requests=[], closed=[], discarded=[], frames=[];
    let writable=true;
    const session=new DirectWatchSession({audioEnabled:true,request:async(...args)=>requests.push(args)});
    const leg=id=>({id,view:{close:()=>closed.push(id)}});
    session.playout={discardAudioLeg:id=>discarded.push(id),canWriteVideo:()=>writable,
      video:(unit,id)=>frames.push([unit.sourceUs,id])};
    session.startedOutput=true;
    session.watchId='watch';
    session.active=leg('old');
    session.pending=leg('failed');
    session.commit({id:'failed',watchId:'watch',provisional:true});
    session.presented('failed','video');
    assert.deepEqual(requests,[],'presented video alone cannot confirm an audio/video switch');
    await session.ended({id:'failed'});
    assert.equal(session.active.id,'old');
    assert.equal(session.switching,null);
    assert.deepEqual(closed,['failed']);
    assert.deepEqual(discarded,['failed']);

    session.pending=leg('good');
    const oldOutput=session.legOutput(session.active), newOutput=session.legOutput(session.pending);
    session.commit({id:'good',watchId:'watch',provisional:true});
    oldOutput.video({sourceUs:100});
    newOutput.video({sourceUs:99});
    writable=false;
    newOutput.video({sourceUs:102});
    writable=true;
    oldOutput.video({sourceUs:101});
    newOutput.video({sourceUs:103});
    oldOutput.video({sourceUs:104});
    assert.deepEqual(frames,[[100,undefined],[101,undefined],[103,'good']]);
    session.presented('failed','audio');
    session.presented('good','audio');
    assert.deepEqual(requests,[]);
    session.presented('good','video');
    session.presented('good','video');
    assert.deepEqual(requests,[['direct-share-relay-presented',{id:'good'}]]);
    assert.equal(session.active.id,'old','the old view lives until the server commits');
    session.commit({id:'good',watchId:'watch'});
    assert.equal(session.active.id,'good');
    assert.deepEqual(closed,['failed','old']);
  } finally { global.window=previousWindow; }
});

test('rejoin adopts the committed candidate when the commit event was lost with the old socket',async()=>{
  const {DirectWatchSession}=await import('../renderer/direct-share-watch.mjs');
  const previousWindow=global.window;
  global.window={electronAPI:{getMemberRoutes:async()=>({available:false})}};
  try {
    const closed=[];
    const connection={on(){},off(){},emit(){},connected:true};
    const session=new DirectWatchSession({socket:connection,request:async()=>{}});
    session.watchId='watch';
    session.startedOutput=true;
    session.active={id:'old',view:{close:()=>closed.push('old')}};
    session.pending={id:'new',view:{close:()=>closed.push('new')}};
    session.playout={discardAudioLeg(){}};
    session.commit({id:'new',watchId:'watch',provisional:true});
    session.disconnect();
    assert.deepEqual(closed,[]);
    assert.equal(session.resume({...connection},'host',{active:'new',outputs:[]}),true);
    assert.equal(session.active.id,'new');
    assert.deepEqual(closed,['old']);
  } finally { global.window=previousWindow; }
});

test('native candidate stays muted and must advance its WASAPI counter after video presentation',async t=>{
  const {DirectWatchSession}=await import('../renderer/direct-share-watch.mjs');
  const previousWindow=global.window;
  global.window=Object.assign(new EventTarget(),{electronAPI:{
    openNativeDirectWatch:async()=>'answer',onNativeDirectEnded:()=>()=>{},
  }});
  const requests=[],ports=[];
  const video=Object.assign(new EventTarget(),{volume:.4,muted:false});
  const session=new DirectWatchSession({socket:{connected:false,off(){}},target:'host',video,audioEnabled:true,
    request:async(...args)=>requests.push(args)});
  session.watchId='watch';
  session.playout={start(){},close(){},discardAudioLeg(){}};
  t.after(()=>{session.close();global.window=previousWindow;});
  for(const id of ['old','new']){
    await session.offer({id,from:'host',origin:'host',watchId:'watch'},()=>{});
    const port={messages:[],postMessage(data){this.messages.push(data);},close(){}};
    ports.push(port);
    session.pending.view.onPort({source:window,data:{type:'screensh-native-direct-port',id},ports:[port]});
    session.commit({id,watchId:'watch',provisional:id==='new'});
  }
  const gains=()=>ports.map(p=>p.messages.findLast(m=>m.kind==='volume').gain);
  assert.deepEqual(gains(),[.4,0]);
  const stats=n=>ports[1].onmessage({data:{kind:'stats',nativeAudioFramesPlayed:n}});
  await stats(10);
  session.presented('new','video');
  video.muted=true;video.dispatchEvent(new Event('volumechange'));
  assert.deepEqual(gains(),[0,0]);
  video.muted=false;video.dispatchEvent(new Event('volumechange'));
  assert.deepEqual(gains(),[.4,0]);
  assert.ok(ports[1].messages.includes('stats'));
  await stats(10);
  assert.deepEqual(requests,[]);
  await stats(20);
  assert.deepEqual(requests,[['direct-share-relay-presented',{id:'new'}]]);
  assert.deepEqual(gains(),[0,.4]);
  session.disconnect();
  assert.deepEqual(gains(),[.4,0]);
  await stats(30);
  assert.equal(requests.length,1);
});
