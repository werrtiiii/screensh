// Explicit native integration test. Captures only its own color window.
const {app,BrowserWindow}=require('electron');
const path=require('node:path'),fs=require('node:fs');
const {spawn}=require('node:child_process');
const root=path.resolve(__dirname,'../..');
const assert=require('node:assert/strict');
const {ObsEngine}=require(path.join(root,'main/obs-engine.js'));
const {allocateRpcPortal}=require(path.join(root,'main/member-routes.cjs'));
const hardware=process.env.SCREENSH_TEST_GPU!=='false';if(!hardware)app.disableHardwareAcceleration();
const requireGpuBridge=process.env.SCREENSH_TEST_GPU_BRIDGE==='true';
if(requireGpuBridge)app.commandLine.appendSwitch('ignore-gpu-blocklist');
require(path.join(root,'main/realtime-policy.cjs')).configureRealtimeScheduling(app.commandLine);app.commandLine.appendSwitch('disable-renderer-backgrounding');app.commandLine.appendSwitch('disable-background-timer-throttling');
const dir=path.join(root,'.runtime-probe','low-latency-'+Date.now());fs.mkdirSync(dir,{recursive:true});app.setPath('userData',path.join(dir,'profile'));app.on('window-all-closed',()=>{});
const channelDirect=process.env.SCREENSH_TEST_DIRECT_CHANNEL==='true';
const loopback=process.env.SCREENSH_TEST_LOCAL_PREVIEW==='true'||process.env.SCREENSH_TEST_DIRECT_WHIP==='true';
const multiViewer=process.env.SCREENSH_TEST_DIRECT_MULTI==='true';
const direct=channelDirect;
const synthetic=process.env.SCREENSH_TEST_SYNTHETIC_SOURCE==='true';
const nativeRtpPath=process.env.SCREENSH_TEST_NATIVE_RTP_ADDON;
const nativePlayout=process.env.SCREENSH_TEST_NATIVE_PLAYOUT==='true';
const nativeView=channelDirect&&!nativeRtpPath;
const nativeTargetMs=Number(process.env.SCREENSH_TEST_NATIVE_TARGET_MS ?? 45);
let nativeRtp;
let nativeDecode;
let playoutFixture;
let win,fixture,captureSource,engine,mtx,directChannel,log='';const results=[];const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const sampleSeconds=Math.min(240,Number(process.env.SCREENSH_TEST_BUFFER_SECONDS)||0);
const guard=setTimeout(()=>{console.error('LATENCY_PROBE_TIMEOUT');mtx?.kill();app.exit(1);},90000+sampleSeconds*1000);
app.whenReady().then(async()=>{try{
 if(multiViewer){await require('./local-preview-fixture.cjs').verifyLocalPreview(dir,true);return;}
 if(loopback&&!channelDirect){await require('./local-preview-fixture.cjs').verifyLocalPreview(dir);return;}
 const httpPort=Number((await allocateRpcPortal()).split(':').at(-1)),udpPort=Number((await allocateRpcPortal()).split(':').at(-1));
 const conf={logLevel:'warn',rtsp:false,rtmp:false,hls:false,srt:false,api:false,metrics:false,pprof:false,playback:false,webrtc:true,webrtcAddress:'127.0.0.1:'+httpPort,webrtcLocalUDPAddress:'127.0.0.1:'+udpPort,webrtcLocalTCPAddress:'127.0.0.1:'+udpPort,webrtcIPsFromInterfaces:false,webrtcAdditionalHosts:['127.0.0.1'],udpReadBufferSize:2097152,udpMaxPayloadSize:1200,paths:{live:{source:'publisher'}}};
 if(!direct){
   const config=path.join(dir,'mediamtx.json');fs.writeFileSync(config,JSON.stringify(conf));mtx=spawn(path.join(root,'res/mediamtx.exe'),[config],{windowsHide:true,env:{...process.env,MTX_MOQ:'false'},stdio:['ignore','pipe','pipe']});for(const s of [mtx.stdout,mtx.stderr])s.on('data',b=>log=(log+b).slice(-10000));
   for(let i=0;;i++){try{await fetch('http://127.0.0.1:'+httpPort,{signal:AbortSignal.timeout(300)});break;}catch{if(i>30)throw Error(log);await sleep(100);}}
 }
 if(!synthetic){
   fixture=new BrowserWindow({show:false,width:720,height:480,title:'ScreenSh latency fixture',webPreferences:{backgroundThrottling:false}});
   await fixture.loadURL('data:text/html,<title>ScreenSh latency fixture</title><body style=%22margin:0;background:red%22></body>');
   fixture.showInactive();await sleep(400);
 }
 engine=new ObsEngine(path.join(dir,'obs'),()=>{},'http://127.0.0.1:'+httpPort+'/live/whip',true);engine.init();
 let syntheticSource;
 if(synthetic){
   captureSource={id:'color'};
   engine.createSource=()=>syntheticSource=engine.osn.InputFactory.create('color_source_v3','latency-color',{width:640,height:360,color:0xff0000ff});
 }else{
   captureSource=require(path.join(root,'main/capture-sources')).listCaptureSources(engine.osn,[]).find(s=>s.type==='window'&&s.name.includes('ScreenSh latency fixture'));
   if(!captureSource)throw Error('fixture unavailable');
 }
 console.log('GPU_FEATURES',JSON.stringify(app.getGPUFeatureStatus()));console.log('ENCODERS',JSON.stringify(engine.osn.VideoEncoderFactory.types()));
 win=new BrowserWindow({show:false,width:720,height:480,webPreferences:{preload:nativePlayout?path.join(__dirname,'direct-playout-preload.cjs'):path.join(root,'preload.js'),backgroundThrottling:false}});await win.loadFile(path.join(root,'tests/integration/smoke-player.html'));
 if(process.env.SCREENSH_TRACE==='1'){
   win.webContents.on('console-message',event=>{if(event.message?.startsWith('[ScreenSh TRACE]'))console.log(event.message);});
   await win.webContents.executeJavaScript("localStorage.setItem('screenshTrace','1')");
 }
 win.showInactive();
 if(nativePlayout){
   assert.ok(nativeRtpPath && synthetic, 'native playout uses the native addon and a synthetic fixture');
   assert.ok(Number.isInteger(nativeTargetMs)&&nativeTargetMs>=0&&nativeTargetMs<=80,'native playout target must be between 0 and 80 ms');
   playoutFixture=await require('./direct-playout-fixture.cjs').createPlayoutFixture(win,()=>nativeRtp?.requestKeyframe(),nativeTargetMs);
 }
 if(nativeRtpPath){
   assert.ok(channelDirect,'native RTP probe requires direct channel mode');
   nativeRtp=require('./direct-share-native-probe.cjs').createNativeRtpProbe(path.resolve(nativeRtpPath),
     nativePlayout ? {
       onOffer:sdp=>playoutFixture.offer(sdp), onPacket:(kind,packet)=>playoutFixture.packet(kind,packet),
       onReport:(kind,report)=>playoutFixture.report(kind,report),
     }
     : process.env.SCREENSH_TEST_NATIVE_DECODE==='true' ? {
       onOffer:async offer=>{nativeDecode=await require('./direct-share-decode-probe.cjs').createDecodeProbe(offer,dir);},
       onPacket:(kind,packet)=>nativeDecode?.forward(kind,packet),
     } : {});
 }
 if(direct){
   if(!nativePlayout)await win.webContents.executeJavaScript(`(async()=>{
     window.v=document.createElement('video');v.muted=true;v.autoplay=true;
     if(${nativeView}){
       const stage=document.createElement('div');stage.style='position:fixed;inset:0;background:#000';
       document.body.replaceChildren(stage);stage.append(v);
     }else document.body.append(v);
     const canvas=document.createElement('canvas');canvas.width=canvas.height=2;
     const context=canvas.getContext('2d',{willReadFrequently:true});
     window.readColor=()=>{
       if(v.readyState<2)return null;
       context.drawImage(v,0,0,2,2);
       return [...context.getImageData(0,0,1,1).data];
     };
   })()`);
   const receiveOffer=offer=>nativeRtp.answer(offer);
   const closeReceiver=()=>{if(nativeRtp)nativeRtp.close();else if(!win.isDestroyed())void win.webContents.executeJavaScript('session?.close()').catch(()=>{});};
   const startBrowserViewer = details => win.webContents.executeJavaScript(`(async({url,member,target,hostIp})=>{
     const {DirectWatchSession}=await import('../../renderer/direct-share-watch.mjs');
     await new Promise((resolve,reject)=>{
       const script=document.createElement('script');script.src='../../node_modules/socket.io-client/dist/socket.io.min.js';
       script.onload=resolve;script.onerror=reject;document.head.append(script);
     });
     const socket=io(url,{transports:['websocket'],reconnection:false});
     await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
     const request=async(event,payload)=>{
       const response=await socket.timeout(7500).emitWithAck(event,payload);
       if(!response.ok)throw Error(response.message);
       return response;
     };
     await request('join-server',member);
     window.session=new DirectWatchSession({socket,request,target,host:hostIp,video:v,
       onFailure:error=>{window.watchFailure=error.message;session.close();}});
     await session.start();
     return session.id;
   })(${JSON.stringify(details)})`);
   directChannel=await require('./direct-share-fixture.cjs').createDirectShareFixture({receiveOffer,closeReceiver,startBrowserViewer:nativeRtp?null:startBrowserViewer,nativeView});
   engine.publishUrl=directChannel.url;
 }
 for(const variant of [{fps:Number(process.env.SCREENSH_TEST_FPS ?? 60),target:null}]){
 const shareAudio=process.env.SCREENSH_TEST_SHARE_AUDIO==='true';
 const fileTone=shareAudio&&(synthetic||process.env.SCREENSH_TEST_FILE_TONE==='true');
 if(fileTone){
   const wav=Buffer.alloc(44+48000*2);
   wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
   wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(48000,24);
   wav.writeUInt32LE(96000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
   wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
   for(let i=0;i<48000;i++)wav.writeInt16LE(Math.round(4000*Math.sin(2*Math.PI*440*i/48000)),44+i*2);
   const filename=path.join(dir,'tone.wav');fs.writeFileSync(filename,wav);
   // Supply deterministic audio to OBS rather than capture other system sounds.
   const factory=engine.osn.InputFactory,create=factory.create.bind(factory);
   engine.osn={...engine.osn,InputFactory:{types:()=>factory.types(),create:(type,name,settings)=>type==='wasapi_process_output_capture'
     ? create('ffmpeg_source',name,{is_local_file:true,local_file:filename,looping:true})
     : create(type,name,settings)}};
 }else if(shareAudio)await fixture.webContents.executeJavaScript(`(async()=>{window.fixtureAudio=new AudioContext();const tone=fixtureAudio.createOscillator(),gain=fixtureAudio.createGain();gain.gain.value=0.05;tone.connect(gain).connect(fixtureAudio.destination);tone.start();await fixtureAudio.resume();})()`,true);
 await fixture?.webContents.executeJavaScript('document.body.style.background="red"');await engine.start({sourceType:'window',sourceId:captureSource.id,resolution:process.env.SCREENSH_TEST_RESOLUTION||'1280x720',frameRate:variant.fps,maxBitrate:Number(process.env.SCREENSH_TEST_BITRATE??4000),audioBitrate:128,videoEncoder:process.env.SCREENSH_TEST_ENCODER||'x264',shareAudio});
 if(nativeRtp){
   await sleep(nativeDecode?5500:3000);nativeRtp.assertMedia(shareAudio);nativeDecode?.assertDecoded();
   if(playoutFixture){
     const warm=await playoutFixture.snapshot();
     const warmAt=Date.now();
     console.log('NATIVE_PLAYOUT_WARM',JSON.stringify(warm));
     assert.ok(warm.displayed>60,'video arrives at the canvas');
     if(shareAudio)assert.ok(warm.audio?.peak>0.02 && warm.audio.played>24000,'audio reaches the output worklet');
     const delays=[];
     for(let i=0;i<10;i++){
       const blue=i%2===0;
       await win.webContents.executeJavaScript(`window.colorChanged=new Promise((resolve,reject)=>{
         const start=Date.now(),timer=setInterval(()=>{
           const pixel=readColor();
           if(pixel[${blue?2:0}]>170 && pixel[${blue?0:2}]<60){ clearInterval(timer); resolve(Date.now()); }
           else if(Date.now()-start>2500){ clearInterval(timer); reject(Error('new video color must reach the canvas')); }
         },4);
       });void 0;`);
       const start=Date.now();
       syntheticSource.update({width:640,height:360,color:blue?0xffff0000:0xff0000ff});
       const changed=await win.webContents.executeJavaScript('colorChanged');
       if(i>1)delays.push(changed-start);
       await sleep(60);
     }
     await win.webContents.executeJavaScript('(() => {const until=performance.now()+160;while(performance.now()<until){} })()');
     await sleep(sampleSeconds?sampleSeconds*1000:3500);
     const stats=await playoutFixture.snapshot();
     const elapsed=Date.now()-warmAt;
     const audioCoverage=shareAudio?(stats.audio.played-warm.audio.played)/(48*elapsed):null;
     const videoFps=1000*(stats.displayed-warm.displayed)/elapsed;
     console.log('NATIVE_PLAYOUT_RESULT',JSON.stringify({targetMs:nativeTargetMs,delays,stats,audioCoverage,videoFps}));
     assert.ok(videoFps>=39,'video playback recovers after a renderer stall');
     assert.ok(stats.queuePeak<=3&&stats.decodeQueuePeak<=4&&stats.bridgePeak<=8&&stats.bridgeDropped>0);
     if(shareAudio){
       assert.ok(stats.senderClock,'actual OBS sender reports establish a common timeline');
       assert.ok(audioCoverage>=0.8 && stats.audio.maxQueuedMs<=80,'audio recovers and stays within the worklet budget');
     }
     fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify({targetMs:nativeTargetMs,delays,stats,audioCoverage,videoFps},null,2));
     console.log('DIRECT_NATIVE_PLAYOUT_OK');
     console.log('RESULT_FILE',path.join(dir,'results.json'));
   }
   await engine.stopAndWait();await directChannel.end();
   console.log('DIRECT_NATIVE_RTP_OK');
   return;
 }
 const videoOnly=process.env.SCREENSH_TEST_VIDEO_ONLY==='true';
 if(!direct){await sleep(1200);await win.webContents.executeJavaScript(`(async()=>{const {WhepSession}=await import('../../renderer/whep.mjs');window.v=document.createElement('video');v.muted=true;v.autoplay=true;v.width=640;v.height=360;v.style='position:fixed;inset:0;width:100%;height:100%;background:black;z-index:2147483647';document.body.append(v);window.session=new WhepSession('http://127.0.0.1:${httpPort}/live/whep',{},e=>{v.srcObject??=new MediaStream();v.srcObject.addTrack(e.track);void v.play();},e=>console.error(e),{videoOnly:${videoOnly}});session.pc.addEventListener('track',e=>{if(${JSON.stringify(variant.target)}!==null&&'playoutDelayHint'in e.receiver)e.receiver.playoutDelayHint=0.001*${JSON.stringify(variant.target)};});await session.start();window.c=document.createElement('canvas');c.width=c.height=2;window.ctx=c.getContext('2d',{willReadFrequently:true});window.readColor=()=>{if(v.readyState<2)return null;ctx.drawImage(v,0,0,2,2);return [...ctx.getImageData(0,0,1,1).data];};})()`);}
 for(let i=0;;i++){const color=await win.webContents.executeJavaScript('readColor()');if(color&&color[0]>150)break;if(i>100)throw Error('first frame unavailable '+log);await sleep(50);}
 if(loopback)await require('./local-preview-fixture.cjs').verifyLocalPreview(dir);
 await sleep(700);const delays=[],bufferSamples=[];
 if(nativeView){
   const route=await win.webContents.executeJavaScript('({native:!!session.native?.startedAt,error:window.watchFailure})');
   assert.equal(route.native,true,route.error||'unexpected direct receiver');
   if(process.env.SCREENSH_TEST_DIRECT_BITRATE==='true'){
     const before=engine.streaming;
     const target=Math.round(engine.stats().configuredBitrate*0.8);
     assert.equal(engine.updateVideoBitrate(target),true);
     assert.equal(engine.stats().configuredBitrate,target);
     assert.equal(engine.streaming,before,'bitrate changes must preserve the OBS output');
   }
 }
 if(!nativeView&&process.env.SCREENSH_TEST_ENCODER?.endsWith('-av1')){
   const codec=await win.webContents.executeJavaScript(`(async()=>{const report=await session.pc.getStats();const video=[...report.values()].find(row=>row.type==='inbound-rtp'&&row.kind==='video');return report.get(video?.codecId)?.mimeType;})()`);
   assert.equal(codec?.toLowerCase(),'video/av1','viewer receives AV1 rather than a codec substitution');
 }
 for(let i=0;i<10;i++){
 const blue=i%2===0;await win.webContents.executeJavaScript(`window.colorChanged=new Promise((resolve,reject)=>{const start=Date.now();const timer=setInterval(()=>{const p=readColor();if(p&&p[${blue?2:0}]>170&&p[${blue?0:2}]<60){clearInterval(timer);resolve(Date.now());}else if(Date.now()-start>3000){clearInterval(timer);reject(Error('color timeout'));}},4);});void 0;`);
 const started=synthetic ? Date.now() : await fixture.webContents.executeJavaScript(`new Promise(resolve=>{document.body.style.background="${blue?"blue":"red"}";requestAnimationFrame(()=>resolve(Date.now()));})`);
 if(synthetic)syntheticSource.update({width:640,height:360,color:blue?0xffff0000:0xff0000ff});
 let changed;
 try{changed=await win.webContents.executeJavaScript('colorChanged');}
 catch(error){
   if(nativeView)console.error('NATIVE_VIEW_COLOR_TIMEOUT',i,await win.webContents.executeJavaScript('({error:window.watchFailure,stats:session.native?.stats()})'));
   throw error;
 }
 if(i>1)delays.push(changed-started);await sleep(60);
 }
 if(nativeView){
   const warm=await win.webContents.executeJavaScript('session.native.stats()');
   const start=Date.now();
   await win.webContents.executeJavaScript('(() => {const until=performance.now()+160;while(performance.now()<until){} })()');
   const repeatedStalls=process.env.SCREENSH_TEST_RENDER_STALLS==='true';
   if(repeatedStalls)await win.webContents.executeJavaScript(`new Promise(resolve=>{
     let count=0;
     const timer=setInterval(()=>{
       const until=performance.now()+55;
       while(performance.now()<until){}
       if(++count===12){clearInterval(timer);resolve();}
     },500);
   })`);
   await sleep(Math.max(4,sampleSeconds)*1000);
   const stats=await win.webContents.executeJavaScript('session.native.stats()');
   const timingRows=await win.webContents.executeJavaScript('session.native.rows()');
   const elapsed=Date.now()-start;
   const audioCoverage=shareAudio?(stats.audio.played-warm.audio.played)/(48*elapsed):null;
   const videoFps=(stats.displayed-warm.displayed)*1000/elapsed;
   const result={delays,stats,warm,audioCoverage,videoFps};
   console.log('NATIVE_DIRECT_VIEW_RESULT',JSON.stringify(result));
   assert.ok(videoFps>=39,'native viewer keeps drawing after a renderer stall');
   assert.equal(stats.queuePeak,1);
   assert.ok(Number.isFinite(stats.decodeToPresentMs),'FFmpeg completion-to-presentation timing is recorded');
   assert.ok(Number.isFinite(stats.decodeInputToFfmpegMs),'FFmpeg decode input-to-output timing is recorded');
   assert.match(timingRows.find(([label])=>label==='FFmpeg 完成到上屏')?.[1], /ms$/);
   assert.match(stats.decoder,/^FFmpeg/);
   if(process.env.SCREENSH_TEST_REQUIRE_LIBWEBRTC==='true')assert.equal(stats.transport,'libwebrtc');
   if(requireGpuBridge)assert.match(stats.decoder,/GPU 共享纹理/);
   assert.equal(stats.codec?.startsWith('av01.'),process.env.SCREENSH_TEST_ENCODER?.endsWith('-av1')===true);
   if(shareAudio){
     const audioSamplesPerPacket=stats.audioSamplesReceived/stats.audioPacketsReceived;
     assert.ok(stats.audio.peak>0.02&&stats.audio.maxQueuedMs<=80&&audioCoverage>=0.8,'native viewer keeps playing decoded audio');
     assert.ok(stats.audioPacketsReceived>100&&audioSamplesPerPacket>=400&&audioSamplesPerPacket<=560,
       `WHIP Opus packets should be 10 ms at 48 kHz (received ${audioSamplesPerPacket} samples/packet)`);
   } else assert.equal(stats.audioPacketsReceived, undefined, 'silent WHIP does not negotiate an audio track');
   fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify(result,null,2));
   console.log('NATIVE_DIRECT_VIEW_OK');
   console.log('RESULT_FILE',path.join(dir,'results.json'));
   return;
 }
 if(process.env.SCREENSH_TEST_SUSTAINED==='true'){
   const sustained=await win.webContents.executeJavaScript(`(async()=>{const get=async()=>[...(await session.pc.getStats()).values()].find(row=>row.type==='inbound-rtp'&&row.kind==='video');const before=await get();await new Promise(resolve=>setTimeout(resolve,10000));const after=await get();return {frames:after.framesDecoded-before.framesDecoded,keyframes:after.keyFramesDecoded-before.keyFramesDecoded,lost:after.packetsLost-before.packetsLost};})()`);
   console.log('SUSTAINED_VIDEO',JSON.stringify(sustained));assert.ok(sustained.frames>=500,'continuous 60 FPS decoding');assert.ok(sustained.keyframes>=8,'one-second keyframes survive OBS output defaults');
 }
 if(sampleSeconds>0){
   const snapshot=()=>win.webContents.executeJavaScript(`(async()=>{const r=await session.pc.getStats();return Object.fromEntries([...r.values()].filter(s=>s.type==='inbound-rtp').map(s=>[s.kind,s.toJSON?.()??{...s}]));})()`);
   let previous=await snapshot();
   for(let seconds=0;seconds<sampleSeconds;){
     const interval=Math.min(10,sampleSeconds-seconds);
     await sleep(interval*1000);seconds+=interval;
     const current=await snapshot();const values={};
     for(const kind of ['video','audio']){
       const a=previous[kind],b=current[kind];if(!a||!b)continue;
       const emitted=b.jitterBufferEmittedCount-a.jitterBufferEmittedCount;
       const mean=key=>emitted>0&&Number.isFinite(a[key])&&Number.isFinite(b[key])?Math.round((b[key]-a[key])*1000/emitted):null;
       values[kind]={actual:mean('jitterBufferDelay'),target:mean('jitterBufferTargetDelay'),minimum:mean('jitterBufferMinimumDelay'),jitter:Math.round(b.jitter*1000),lost:b.packetsLost-a.packetsLost};
     }
     const avOffset=current.audio?.estimatedPlayoutTimestamp-current.video?.estimatedPlayoutTimestamp;
     const sample={seconds,...values,avOffset:Number.isFinite(avOffset)?Math.round(avOffset):null};
     bufferSamples.push(sample);console.log('BUFFER_SAMPLE',JSON.stringify(sample));previous=current;
   }
 }
 const stats=await win.webContents.executeJavaScript(`(async()=>{const r=await session.pc.getStats(),v=[...r.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='video'),pair=r.get(r.get(v.transportId)?.selectedCandidatePairId),receiver=session.pc.getReceivers().find(r=>r.track.kind==='video');return {decoded:v.framesDecoded,decodeMs:v.totalDecodeTime*1000/v.framesDecoded,jitterBufferMs:v.jitterBufferDelay*1000/v.jitterBufferEmittedCount,targetMs:v.jitterBufferTargetDelay*1000/v.jitterBufferEmittedCount,rttMs:pair?.currentRoundTripTime*1000,decoder:v.decoderImplementation,powerEfficient:v.powerEfficientDecoder,targetApi:'jitterBufferTarget'in receiver,legacyApi:'playoutDelayHint'in receiver,actualTarget:receiver.playoutDelayHint,lost:v.packetsLost};})()`);
 if(fileTone){
   const audio=await win.webContents.executeJavaScript(`(async()=>{
     const track=v.srcObject.getAudioTracks()[0],context=new AudioContext();
     try {
       const analyser=context.createAnalyser(),silent=context.createGain();silent.gain.value=0;
       context.createMediaStreamSource(new MediaStream([track])).connect(analyser).connect(silent).connect(context.destination);
       await context.resume();await new Promise(resolve=>setTimeout(resolve,500));
       const bins=new Float32Array(analyser.frequencyBinCount);analyser.getFloatFrequencyData(bins);
       const toneBin=Math.round(440*analyser.fftSize/context.sampleRate);
       const report=await session.pc.getStats();const row=[...report.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='audio');
       return {codec:report.get(row?.codecId)?.mimeType,samples:row?.totalSamplesReceived,toneDb:bins[toneBin]};
     } finally {await context.close();}
   })()`,true);
   console.log('OPUS_FIXTURE',JSON.stringify(audio));assert.equal(audio?.codec?.toLowerCase(),'audio/opus');assert.ok(audio.samples>10000&&audio.toneDb>-70,'receiver decodes the fixture tone');stats.audio=audio;
 }else if(shareAudio){
   const audio=await win.webContents.executeJavaScript(`(async()=>{
     const report=await session.pc.getStats(),row=[...report.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='audio');
     return {codec:report.get(row?.codecId)?.mimeType,packets:row?.packetsReceived,samples:row?.totalSamplesReceived};
   })()`);
   audio.samplesPerPacket=audio.samples/audio.packets;
   assert.equal(audio.codec?.toLowerCase(),'audio/opus');
   assert.ok(audio.packets>100&&audio.samplesPerPacket>=400&&audio.samplesPerPacket<=560,
     `WHIP Opus packets should be 10 ms at 48 kHz (received ${audio.samplesPerPacket} samples/packet)`);
   stats.audio=audio;console.log('OPUS_PACKET_DURATION',JSON.stringify(audio));
 }
 assert.ok(stats.decoded>50,'continuous video decoding, not keyframes alone');const sorted=[...delays].sort((a,b)=>a-b);assert.ok(sorted.at(-1)<1000,'color changes cannot wait for the next periodic keyframe');const result={direct,hardware,encoder:process.env.SCREENSH_TEST_ENCODER||'x264',shareAudio,...variant,colorToCanvasMs:{samples:delays,min:sorted[0],median:sorted[Math.floor(sorted.length/2)],p95:sorted[Math.ceil(sorted.length*.95)-1]},stats,bufferSamples};result.native={frames:engine.streaming.totalFrames,fps:engine.osn.Global.currentFrameRate,lagged:engine.osn.Global.laggedFrames};result.actualWindowCapture=!synthetic;result.gpu=app.getGPUFeatureStatus();results.push(result);console.log('LATENCY_RESULT',JSON.stringify(result));
 if(direct){
   await engine.stopAndWait();
   const response=await fetch(engine.publishUrl,{method:'POST',headers:{'Content-Type':'application/sdp'},body:'v=0\r\ns=closed session probe'});
   assert.equal(response.status,410,'OBS closes its WHIP resource when sharing stops');
   if(channelDirect){await directChannel.end();console.log('DIRECT_CHANNEL_OK');}
 }
 await win.webContents.executeJavaScript('Promise.resolve(session.close()).then(()=>{v.remove()})');
 if(!direct)await engine.stopAndWait();
 }
 fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify(results,null,2));console.log('RESULT_FILE',path.join(dir,'results.json'));
}catch(e){console.error(e.stack,log);process.exitCode=1;}finally{clearTimeout(guard);await engine?.stopAndWait();await directChannel?.close();nativeRtp?.dispose();await nativeDecode?.close();await playoutFixture?.close();win?.destroy();fixture?.destroy();engine?.shutdown();if(mtx&&mtx.exitCode===null){await new Promise(r=>{mtx.once('close',r);mtx.kill();});}app.exit(process.exitCode||0);}});
