// Runs the actual renderer, native worker, OBS, signaling and three EasyTier nodes.
const {app,BrowserWindow,ipcMain,utilityProcess,MessageChannelMain}=require('electron');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomBytes,randomUUID}=require('node:crypto');
const {setTimeout:sleep}=require('node:timers/promises');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {io:connect}=require('../../../server/node_modules/socket.io-client');
const {createSignalingServer}=require('../../../server/server');
const {allocateRpcPortal,createMemberRoutes}=require('../../main/member-routes.cjs');
const {createTunnelForwarder}=require('../../main/tunnel-forwarder.cjs');
const {createNativeDirectWatch,canUseNativeDirectRelay}=require('../../main/native-direct-watch.cjs');
const {createDirectShareOutputs}=require('../../main/direct-share-outputs.cjs');
const {ScreenObsRuntime}=require('../../main/screen-obs-runtime.cjs');
const root=path.resolve(__dirname,'../..'),store=path.join(root,'.runtime-probe','peer-relay-'+Date.now());
const obsProfile=path.join(store,'obs');
const audio=process.env.SCREENSH_TEST_SHARE_AUDIO==='true';
const migrate=process.env.SCREENSH_TEST_RELAY_MIGRATION==='true';
const resume=process.env.SCREENSH_TEST_DIRECT_RESUME==='true';
const withoutAddon=process.env.SCREENSH_TEST_WITHOUT_RELAY_ADDON==='true';
const encoder=process.env.SCREENSH_TEST_ENCODER||'x264';
const codec=encoder.endsWith('-av1')?'av1':'h264';
const config={sourceId:'fixture',sourceType:'screen',resolution:'1280x720',frameRate:60,maxBitrate:2200,
  videoEncoder:encoder,shareAudio:audio,audioBitrate:96};
const cleanup=[];
let failure;
const fail=error=>{ failure??=Error(String(error?.message||error)); };
async function wait(probe,label,ttl=15000){
  const end=Date.now()+ttl;
  let last;
  do {
    if(failure) throw failure;
    last=await probe();
    if(last) return last;
    await sleep(80);
  } while(Date.now()<end);
  throw Error(label);
}
async function request(client,event,payload){
  const result=await client.timeout(9000).emitWithAck(event,payload);
  if(!result?.ok) throw Error(`${event}: ${result?.message}`);
  return result;
}
fs.mkdirSync(obsProfile,{recursive:true});
process.env.SCREENSH_TEST_SYNTHETIC='1';
app.setPath('userData',path.join(store,'profile'));
if(process.env.SCREENSH_TEST_GPU!=='true') app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.on('window-all-closed',()=>{});

async function run(){
  const network=randomUUID(), subnet=`10.249.${randomBytes(1)[0]}`;
  const listeners=await Promise.all([allocateRpcPortal(),allocateRpcPortal(),allocateRpcPortal()]);
  const cli=path.join(root,'res','easytier-cli.exe');
  const nodes=[];
  for(let i=0;i<3;i++){
    const ip=`${subnet}.${i+1}`, portal=await allocateRpcPortal(), instance=randomUUID(), context={portal,instance,noTun:true,virtualIp:ip};
    const child=spawn(path.join(root,'res','easytier-core-no-tun.exe'),[
      '-i',`${ip}/24`,'--no-tun','true','--network-name',network,'--network-secret',network,'--instance-name',instance,
      '--rpc-portal',portal,'--bind-device','false','--disable-ipv6','true','--disable-upnp','--stun-servers','--stun-servers-v6',
      '-l','udp://'+listeners[i],...(i ? ['-p',...listeners.slice(0,i).map(value=>'udp://'+value)] : []),
    ],{windowsHide:true,stdio:'ignore',env:Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('ET_')))});
    child.on('error',fail);
    cleanup.push(()=>child.kill());
    const forwarder=createTunnelForwarder({exe:cli,getContext:()=>context});
    cleanup.push(()=>forwarder.clear());
    const routes=createMemberRoutes({exe:cli,getContext:()=>context,cacheMs:1000});
    const receiver=createNativeDirectWatch({utilityProcess,MessageChannelMain,forwarder,readRoutes:()=>routes.read()});
    cleanup.push(()=>receiver.close());
    nodes.push({ip,forwarder,routes,receiver});
  }
  let overlayRoutes;
  await wait(async()=>{
    const routes=overlayRoutes=await Promise.all(nodes.map(node=>node.routes.read()));
    return routes.every((value,i)=>nodes.every((node,j)=>i===j||value.rows.some(row=>row.ip===node.ip&&row.route==='p2p')));
  },'EasyTier did not report all three P2P links').catch(error=>{throw Error(error.message+' '+JSON.stringify(overlayRoutes));});
  const {server,io}=createSignalingServer({initialPeers:'test.example:11010'});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  cleanup.push(()=>new Promise(resolve=>io.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}`;
  const member=(i)=>({userName:'Node '+i,virtualIp:nodes[i].ip,channelId:'main',identity:randomBytes(32).toString('hex'),easytierPeers:['tcp://test.example:11010']});
  const host=connect(url,{transports:['websocket'],reconnection:false});
  cleanup.push(()=>host.disconnect());
  await once(host,'connect');
  await request(host,'join-server',member(0));
  const engine=new ScreenObsRuntime(obsProfile,(message,id)=>outputs.fail(id,message));
  if (audio) {
    const tone=new BrowserWindow({show:false,x:-3000,y:-3000,width:400,height:240,title:'ScreenSh relay test tone',webPreferences:{backgroundThrottling:false}});
    cleanup.push(()=>tone.destroy());
    await tone.loadURL('data:text/html,<title>ScreenSh relay test tone</title>');
    tone.showInactive();
    const inventory=await engine.sources([]);
    const source=inventory.find(input=>input.name.includes('ScreenSh relay test tone'));
    assert.ok(source,'controlled audio source is available');
    config.sourceId=source.id;
    config.sourceType='window';
    await tone.webContents.executeJavaScript(`void (window.testTone = new AudioContext(), (()=>{
      const oscillator=testTone.createOscillator(), gain=testTone.createGain();
      oscillator.frequency.value=440; gain.gain.value=.12;
      oscillator.connect(gain).connect(testTone.destination); oscillator.start();
    })())`,true);
  }
  const outputs=createDirectShareOutputs(engine,(event,data)=>{
    if(event==='direct-share-local-ended') {
      host.emit('direct-share-end',{id:data.id},()=>{});
      return;
    }
    if(event==='direct-share-local-offer') void request(host,'direct-share-offer',data).then(
      reply=>outputs.accept({id:data.id,sdp:reply.sdp}),
      ()=>outputs.accept({id:data.id,sdp:null}),
    );
  },nodes[0].forwarder,{legacy:config.sourceId==='fixture'});
  cleanup.push(async()=>{await outputs.stop();await engine.shutdown();});
  const requests=[];
  host.on('direct-share-request',({id,virtualIp})=>{
    requests.push(virtualIp);
    void outputs.start({peer:{id,virtualIp},config,virtualIp:nodes[0].ip,noTun:true}).catch(fail);
  });
  host.on('direct-share-ended',({id})=>void outputs.stopOutput(id).catch(fail));
  let changedOriginRoute=false;
  const updateHost=async()=>{
    const {rows}=await nodes[0].routes.read();
    await request(host,'direct-share-relay-routes',{rows:rows.map(row=>changedOriginRoute && row.ip===nodes[2].ip ? {...row,route:'relay(2)'} : row)});
  };
  const hostTimer=setInterval(()=>{if(host.connected) void updateHost().catch(error=>{if(host.connected)fail(error);});},1500);
  cleanup.push(()=>clearInterval(hostTimer));
  await request(host,'start-sharing',{directShare:true,shareAudio:audio,directCodec:codec,directRelayVersion:1,directResume:true});

  const viewers=new Map();
  const handlers={
    'can-use-native-direct-relay':()=>!withoutAddon && canUseNativeDirectRelay(),
    'get-member-routes':event=>viewers.get(event.sender.id).routes.read(),
    'open-native-direct-watch':(event,option)=>{
      const node=viewers.get(event.sender.id);
      return node.receiver.open({...option,virtualIp:node.ip,noTun:true,sender:event.sender});
    },
    'close-native-direct-watch':(event,id)=>viewers.get(event.sender.id).receiver.close(id),
    'open-native-direct-relay':(event,option)=>{
      const node=viewers.get(event.sender.id);
      return node.receiver.openRelay({...option,virtualIp:node.ip,noTun:true,sender:event.sender});
    },
    'answer-native-direct-relay':(event,{id,sdp})=>viewers.get(event.sender.id).receiver.answerRelay(id,sdp),
    'close-native-direct-relay':(event,id)=>viewers.get(event.sender.id).receiver.closeRelay(id),
  };
  for(const [name,handler] of Object.entries(handlers)){ipcMain.handle(name,handler);cleanup.push(()=>ipcMain.removeHandler(name));}
  async function viewer(i,allowRelay){
    const win=new BrowserWindow({show:false,title:'ScreenSh test viewer '+i,webPreferences:{preload:path.join(root,'preload.js'),backgroundThrottling:false}});
    viewers.set(win.webContents.id,nodes[i]);
    win.webContents.on('console-message',event=>{
      if (event.message?.startsWith('[Direct')) console.log('VIEWER',i,event.message);
    });
    cleanup.push(async()=>{
      if (win.isDestroyed()) return;
      await win.webContents.executeJavaScript('relayPlayer?.close(); void relaySocket?.disconnect()').catch(()=>{});
      win.destroy();
    });
    await win.loadFile(path.join(__dirname,'smoke-player.html'));
    win.showInactive();
    await win.webContents.executeJavaScript(`(async()=>{
      const [{DirectWatchSession}]=await Promise.all([import('../../renderer/direct-share-watch.mjs')]);
      const {default:io}=await import('../../node_modules/socket.io-client/dist/socket.io.esm.min.js');
      const {url,member,target,host,allowRelay,audio}=${JSON.stringify({url,member:member(i),target:host.id,host:nodes[0].ip,allowRelay,audio})};
      const socket=window.relaySocket=io(url,{transports:['websocket'],reconnection:false});
      await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
      const request=async(event,payload)=>{
        const result=await window.relaySocket.timeout(9000).emitWithAck(event,payload);
        if(!result?.ok)throw Error(event+': '+result?.message);
        return result;
      };
      await request('join-server',member);
      if (!allowRelay) await new Promise(resolve=>setTimeout(resolve,2200));
      const video=document.querySelector('video');
      // Native playout applies the page volume, so a muted test page would always measure silence.
      if(audio)video.muted=false;
      socket.onAny((event,value)=>{if(event.startsWith('direct-share-'))console.log('[Direct test]',event,value?.id,value?.from);});
      const player=window.relayPlayer=new DirectWatchSession({socket,request,target,host,video,allowRelay,relayVersion:1,audioEnabled:audio,
        onFailure:error=>{window.relayFailure=error.message;}});
      window.reconnectViewer=async()=>{
        const old=relaySocket.id;
        const disconnected=new Promise(resolve=>relaySocket.once('disconnect',resolve));
        relaySocket.io.engine.close();
        await disconnected;
        await new Promise(resolve=>setTimeout(resolve,350));
        const next=io(url,{transports:['websocket'],reconnection:false,forceNew:true});
        await new Promise((resolve,reject)=>{next.once('connect',resolve);next.once('connect_error',reject);});
        const joined=await next.timeout(3000).emitWithAck('join-server',{...member,resumeDirectFrom:old});
        if (!joined.ok || !player.resume(next,joined.directResume?.watch?.target,{...joined.directResume?.watch,outputs:joined.directResume?.outputs})) {
          next.disconnect();
          throw Error('Viewer did not resume: '+JSON.stringify(joined.directResume));
        }
        window.relaySocket=next;
      };
      await player.start();
    })()`,true);
    return {read:()=>win.webContents.executeJavaScript(`(()=>{
      const state=relayPlayer.native?.stats();
      return {frames:state?.displayed,codec:state?.codec,transport:state?.transport,rttMs:state?.rttMs,peak:state?.nativeAudioPeak??state?.audio?.peak,played:state?.nativeAudioFramesPlayed??state?.audio?.played,underruns:state?.nativeAudioUnderruns,relayed:relayPlayer.relayed,distributing:relayPlayer.distributing,
        active:relayPlayer.active?.id, failure:window.relayFailure};
    })()`),exec:source=>win.webContents.executeJavaScript(source,true)};
  }
  async function frames(viewer,label,condition){
    let last;
    try {
      return await wait(async()=>{
        last=await viewer.read();
        if(last.failure) throw Error(last.failure);
        return condition(last)&&last;
      },label);
    }catch(error){throw Error(`${label}: ${error.message} ${JSON.stringify(last)}`);}
  }
  const b=await viewer(1,!migrate);
  // The Windows process capture follows the test machine's audio mix level.
  const heard=s=>!audio || s.played>2400 && s.peak>0.0001;
  const first=await frames(b,'B first hand',s=>s.frames>15&&heard(s));
  if (resume || withoutAddon) {
    if (withoutAddon) {
      assert.equal(await b.exec('relayPlayer.watchId ?? null'),null);
      await wait(()=>b.exec("relayPlayer.native.stats().transport==='libwebrtc'"),'native libwebrtc statistics did not arrive');
    }
    if (resume) {
      await b.exec('reconnectViewer()');
      const after=await frames(b,'B continued after signaling reconnect',s=>s.frames>first.frames+15);
      assert.equal(after.active,first.active);
      assert.deepEqual(requests,[nodes[1].ip]);
    }
    console.log('DIRECT_WATCH_COMPATIBILITY_OK',JSON.stringify({resume,withoutAddon,first}));
    return;
  }
  const c=await viewer(2,false);
  if(migrate) {
    const direct=await frames(c,'C starts from A',s=>s.frames>20&&!s.relayed&&['libwebrtc','udp-fec'].includes(s.transport)&&heard(s));
    await b.exec('relayPlayer.setAllowRelay(true)');
    await updateHost();
    await sleep(250);
    changedOriginRoute=true;
    await updateHost();
    await c.exec(`(()=>{
      const video=document.querySelector('video');
      window.switchGaps=[];
      let previous;
      function frame(time) {
        switchGaps.push({time,gap:previous ? time-previous : 0,relayed:relayPlayer.relayed});
        previous=time;
        video.requestVideoFrameCallback(frame);
      }
      video.requestVideoFrameCallback(frame);
    })()`);
    const migrated=await wait(async()=>{const state=await c.read();return state.relayed&&state.active!==direct.active&&state;},'C did not migrate',65000);
    await sleep(600);
    assert.equal(await c.exec('relayPlayer.active.videoPresented && (!relayPlayer.audioEnabled || relayPlayer.active.audioPresented)'),true);
    const gaps=await c.exec('(()=>{const first=switchGaps.findIndex(value=>value.relayed);return switchGaps.slice(Math.max(0,first-3),first+5)})()');
    assert.ok(!migrated.transport||['libwebrtc','udp-fec'].includes(migrated.transport));
    assert.ok(gaps.some(value=>value.relayed)&&gaps.some(value=>!value.relayed));
    const maxGap=Math.max(...gaps.map(value=>value.gap));
    assert.ok(maxGap<135,'C remains on one video output during migration: '+JSON.stringify(gaps));
    console.log('DIRECT_PEER_RELAY_SWITCH_OK',JSON.stringify({codec,audio,maxGap,direct,migrated}));
    return;
  }
  const relayed=await frames(c,'C relayed',s=>s.frames>20&&s.relayed&&['libwebrtc','udp-fec'].includes(s.transport)&&Number.isFinite(s.rttMs)&&heard(s));
  assert.deepEqual(requests,[nodes[1].ip],'A publishes only to B');
  assert.equal((await b.read()).distributing,true);
  const steady=await c.read(),steadyAt=Date.now();
  await sleep(5000);
  const beforeLoss=await c.read();
  if(audio&&beforeLoss.underruns!=null){
    // A relayed viewer on a clean link plays audio without gaps.
    const coverage=(beforeLoss.played-steady.played)/48/(Date.now()-steadyAt);
    assert.ok(coverage>0.95&&beforeLoss.underruns===steady.underruns,'relayed audio plays continuously: '+JSON.stringify({coverage,underruns:beforeLoss.underruns-steady.underruns}));
  }
  const started=Date.now();
  await b.exec('void relaySocket.disconnect()');
  const fallback=await frames(c,'C recovered from A',s=>s.active&&s.active!==relayed.active&&!s.relayed&&['libwebrtc','udp-fec'].includes(s.transport)&&s.frames>beforeLoss.frames+12&&heard(s));
  assert.deepEqual(requests,[nodes[1].ip,nodes[2].ip]);
  console.log('DIRECT_PEER_RELAY_OK',JSON.stringify({codec,audio,first,relayed,fallback,recoveryAnd12FramesMs:Date.now()-started,originOutputsBeforeFallback:1}));
}
const guard=setTimeout(()=>{console.error('DIRECT_PEER_RELAY_TIMEOUT');app.exit(1);},migrate?95000:70000);
app.whenReady().then(run).then(()=>0,error=>{console.error(error);return 1;}).then(async code=>{
  for(const close of cleanup.reverse()) try{await close();}catch(error){console.error(error);code=1;}
  clearTimeout(guard);
  app.exit(code);
});
