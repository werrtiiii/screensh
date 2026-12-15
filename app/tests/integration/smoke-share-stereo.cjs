// Verifies that screen-share audio stays stereo from native capture to a WHEP viewer.
// A hidden window plays left 431 Hz / right 769 Hz quietly on the default output device.
const {app,BrowserWindow} = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');
const {setTimeout:sleep} = require('node:timers/promises');
const {ManagedProcess} = require('../../main/managed-process');
const {createDirectShareOutputs} = require('../../main/direct-share-outputs.cjs');
const root = path.resolve(__dirname,'../..');
const profile = path.join(root,'.runtime-probe','share-stereo-'+process.pid);
app.setPath('userData',profile);
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
app.whenReady().then(async()=>{
  const mtx = new ManagedProcess('MTX');
  const outputs = createDirectShareOutputs({},console.error,null,{logFallback:e=>console.log('FALLBACK',JSON.stringify(e))});
  const guard = setTimeout(()=>{mtx.child?.kill();app.exit(1);},29000);
  try {
    process.env.SCREENSH_TEST_AUDIO = '1';
    const {config} = await require('./publisher-source.cjs').createSource();
    const tones = new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
    await tones.loadURL('data:text/html,<title>stereo tones</title>');
    await tones.webContents.executeJavaScript(`(async()=>{const c=new AudioContext();await c.resume();const m=c.createChannelMerger(2),g=c.createGain();g.gain.value=0.02;m.connect(g).connect(c.destination);
      [431,769].forEach((hz,i)=>{const o=c.createOscillator();o.frequency.value=hz;o.connect(m,0,i);o.start();});})()`,true);
    const ip = Object.values(require('node:os').networkInterfaces()).flat().find(i=>i.family==='IPv4'&&!i.internal&&!i.address.startsWith('169.254.')).address;
    await mtx.start(path.join(root,'res/mediamtx.exe'),[path.join(root,'mediamtx.yml')],{
      cwd:profile,ready:log=>log.includes('[WebRTC] listener opened'),
      env:{...process.env,MTX_WEBRTCADDRESS:'127.0.0.1:8889',MTX_WEBRTCLOCALUDPADDRESS:ip+':8189',MTX_WEBRTCLOCALTCPADDRESS:ip+':8189',MTX_WEBRTCIPSFROMINTERFACES:'false',MTX_WEBRTCADDITIONALHOSTS:ip,MTX_MOQ:'false'}});
    const info = await outputs.startWhip(config,'http://127.0.0.1:8889/live/whip',console.error);
    await mtx.waitForOutput(/\[path live\] stream is available/);
    console.log('PUBLISHED',info.actualEncoder);
    const viewer = new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
    viewer.webContents.setAudioMuted(true);
    await viewer.loadFile(path.join(__dirname,'smoke-player.html'));
    const result = await viewer.webContents.executeJavaScript(`(async()=>{
      const {WhepSession} = await import('../../renderer/whep.mjs');
      const media = new MediaStream(); let audio;
      const got = new Promise(r=>{audio=r;});
      const session = new WhepSession('http://127.0.0.1:8889/live/whep',{iceServers:[]},e=>{if(e.track.kind==='audio'){media.addTrack(e.track);audio();}},()=>{},{stereo:true});
      await session.start(); await got;
      const sink = new Audio(); sink.muted = true; sink.srcObject = media; await sink.play();
      const c = new AudioContext({sampleRate:48000}); await c.resume();
      const split = c.createChannelSplitter(2); c.createMediaStreamSource(media).connect(split);
      const an = [0,1].map(i=>{const n=c.createAnalyser();n.fftSize=8192;split.connect(n,i);return n;});
      await new Promise(r=>setTimeout(r,4000));
      const level=(n,hz)=>{const b=new Float32Array(n.frequencyBinCount);n.getFloatFrequencyData(b);const i=Math.round(hz/(24000/b.length));return Math.max(b[i-1],b[i],b[i+1]);};
      let fmtp=''; (await session.pc.getStats()).forEach(s=>{if(s.type==='codec'&&/opus/i.test(s.mimeType))fmtp=s.sdpFmtpLine;});
      const r={leftLow:level(an[0],431),leftHigh:level(an[0],769),rightLow:level(an[1],431),rightHigh:level(an[1],769),fmtp};
      session.close(); c.close(); return r;
    })()`,true);
    console.log('SHARE_AUDIO',JSON.stringify(result));
    assert.ok(result.leftLow > -90 && result.rightHigh > -90, 'both tones reach the viewer');
    assert.ok(result.leftLow-result.rightLow > 20 && result.rightHigh-result.leftHigh > 20, 'share audio channels are separated');
    console.log('SHARE_STEREO_OK');
  } catch(error) {console.error(error.stack,mtx.output?.slice?.(-2000));process.exitCode=1;}
  finally {await outputs.stop();await mtx.stop();clearTimeout(guard);app.exit(process.exitCode||0);}
});
