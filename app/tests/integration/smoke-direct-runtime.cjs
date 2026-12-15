// Loopback only. WebCodecs supplies a synthetic keyframe, Opus packets contain silence.
const {app,BrowserWindow,ipcMain,utilityProcess,MessageChannelMain}=require('electron');
const assert=require('node:assert/strict');
const path=require('node:path');
const udp=require('node:dgram').createSocket('udp4');
const {once}=require('node:events');
const {setTimeout:sleep}=require('node:timers/promises');
const {createNativeDirectWatch}=require('../../main/native-direct-watch.cjs');
const root=path.resolve(__dirname,'../..');
const ip='127.0.0.1';
if(process.env.SCREENSH_TEST_GPU==='0')app.disableHardwareAcceleration();
app.setPath('userData',path.join(root,'.runtime-probe','direct-runtime-'+process.pid));
const children=new Set();
const receiver=createNativeDirectWatch({utilityProcess:{fork(...args){
  const child=utilityProcess.fork(...args);
  children.add(child);
  child.once('exit',()=>children.delete(child));
  return child;
}},MessageChannelMain,readRoutes:async()=>({available:true,rows:[{ip,route:'p2p'}]})});
ipcMain.handle('can-use-native-direct-relay',()=>true);
ipcMain.handle('get-member-routes',()=>({available:true,rows:[{ip,route:'p2p'}]}));
ipcMain.handle('open-native-direct-watch',(event,opt)=>receiver.open({...opt,sender:event.sender,virtualIp:ip}));
ipcMain.handle('close-native-direct-watch',(_,id)=>receiver.close(id));
let win,timer;
const guard=setTimeout(()=>{receiver.close();app.exit(1);},27000);
async function run(){
  udp.bind(0,ip);await once(udp,'listening');
  win=new BrowserWindow({show:false,x:-16000,y:-16000,width:320,height:240,skipTaskbar:true,
    webPreferences:{backgroundThrottling:false,preload:path.join(root,'preload.js')}});
  require('../../main/window-material.cjs').attachWindowMaterial(win);
  await win.loadFile(path.join(__dirname,'smoke-player.html'));
  win.showInactive();
  const exec=code=>win.webContents.executeJavaScript('(async()=>{'+code+'})()',true);
  const key=Buffer.from(await exec(`
    window.contexts=0;
    window.AudioContext=class extends AudioContext {constructor(...args){super(...args);contexts++;}};
    const canvas=document.createElement('canvas');canvas.width=160;canvas.height=96;
    canvas.getContext('2d').fillRect(0,0,160,96);
    const data=await new Promise((resolve,reject)=>{
      const enc=new VideoEncoder({output:chunk=>{
        const a=new Uint8Array(chunk.byteLength);chunk.copyTo(a);resolve([...a]);
      },error:reject});
      enc.configure({codec:'avc1.42001e',width:160,height:96,avc:{format:'annexb'},hardwareAcceleration:'prefer-software'});
      const frame=new VideoFrame(canvas,{timestamp:0});
      enc.encode(frame,{keyFrame:true});frame.close();enc.flush().then(()=>enc.close());
    });
    return data;
  `));
  const offer=['v=0','o=- 1 1 IN IP4 127.0.0.1','s=-','t=0 0','a=x-screensh-udpfec:1 99117 H264 1',
    'm=video 9 UDP/TLS/RTP/SAVPF 96','a=rtpmap:96 H264/90000',
    'a=candidate:udpfec 1 udp 2122260223 127.0.0.1 '+udp.address().port+' typ host',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111','a=rtpmap:111 opus/48000/2',''].join('\r\n');
  const answer=await exec(`
    const {DirectWatchSession}=await import('../../renderer/direct-share-watch.mjs');
    const player=window.player=new DirectWatchSession({
      socket:{on(){},off(){},connected:false},target:'origin',relayVersion:1,audioEnabled:true,
      video:document.querySelector('video'),onFailure:e=>window.failure=e.message,
      request:async(event,{id})=>{
        if(event==='direct-share-watch')return {id:'first',watchId:'watch'};
        if(event==='direct-share-relay-ready'){
          window.readyAt=performance.now();
          setTimeout(()=>player.commit({id,watchId:'watch',provisional:id==='next'}),10);
        }
        if(event==='direct-share-relay-presented'){
          window.confirmMs=performance.now()-readyAt;
          player.commit({id,watchId:'watch'});
        }
      },
    });
    await player.start();
    window.openLeg=async(id,sdp)=>{
      let answer;
      await player.offer({id,sdp,watchId:'watch',origin:'origin',virtualIp:'127.0.0.1',relay:id==='next'},value=>{answer=value.sdp;});
      return answer;
    };
    return openLeg('first',${JSON.stringify(offer)});
  `);
  const port=Number(/127\.0\.0\.1 (\d+) typ host/.exec(answer)[1]);
  let seq=0;
  timer=setInterval(()=>{
    seq++;
    for(const [type,data] of [[1,key],[2,Buffer.from([0xf8,0xff,0xfe])]]){
      const header=Buffer.alloc(32);
      header.writeUInt32LE(0x53485546);header.writeUInt32LE(99117,4);
      header[8]=type;header[9]=1;header.writeUInt16LE(1,12);
      header.writeUInt32LE(seq,16);header.writeUInt32LE(data.length,20);
      header.writeBigUInt64LE(BigInt(seq*20000),24);
      udp.send(Buffer.concat([header,data]),port,ip);
    }
  },20);
  const sample=()=>exec('if(window.failure)throw Error(failure);const s=player.native.stats();return {decoder:s.decoder,frames:s.displayed,decoded:s.decoded,played:s.nativeAudioFramesPlayed??s.audio?.played,contexts,hidden:document.hidden};');
  await sleep(2200);
  const start=await sample();
  await sleep(1200);
  const before=await sample();
  win.hide();await sleep(1200);
  const hidden=await sample();
  win.showInactive();await sleep(1200);
  const restored=await sample();
  console.log('DIRECT_RUNTIME',JSON.stringify({processes:children.size,start,before,hidden,restored}));
  assert.ok(before.frames-start.frames>15);
  assert.ok(hidden.frames-before.frames<=6);
  assert.ok(restored.frames-hidden.frames>15);
  assert.ok(hidden.played>before.played);
  assert.equal(children.size,1);
  assert.equal(restored.contexts,process.env.SCREENSH_DISABLE_NATIVE_AUDIO==='1'?1:0);
  win.minimize();
  await sleep(1200);
  const minimized=await sample();
  console.log('MINIMIZED',JSON.stringify(minimized));
  assert.ok(minimized.frames-restored.frames<=6);
  assert.ok(minimized.played>restored.played);
  win.restore();
  await sleep(700);
  assert.ok((await sample()).frames-minimized.frames>8);
  win.hide();
  const relay=await receiver.openRelay({id:'relay',upstream:'first',host:ip,virtualIp:ip,sender:win.webContents});
  assert.match(relay,/x-screensh-udpfec/);
  const next=await exec(`return openLeg('next',${JSON.stringify(relay)})`);
  assert.equal(children.size,2);
  await receiver.answerRelay('relay',next);
  for(let i=0;i<70&&!await exec('return player.relayed');i++)await sleep(50);
  const switched=await exec('return {relayed:player.relayed,confirmMs:window.confirmMs,contexts}');
  console.log('DIRECT_SWITCH',JSON.stringify(switched));
  assert.ok(switched.relayed && switched.confirmMs<1000);
  assert.equal(switched.contexts,restored.contexts);
  await exec('player.close()');
  receiver.close();
  await receiver.open({id:'reconnect',host:ip,sdp:offer,relayTransport:true,virtualIp:ip,sender:win.webContents});
  receiver.close();
  for(let i=0;i<50&&children.size;i++)await sleep(50);
  assert.equal(children.size,0);
  console.log('DIRECT_RUNTIME_OK');
}
app.whenReady().then(run).then(()=>0,e=>{console.error(e);return 1;}).then(code=>{
  clearTimeout(guard);clearInterval(timer);receiver.close();udp.close();win?.destroy();app.exit(code);
});
