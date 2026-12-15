const {app,BrowserWindow,ipcMain} = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');
const {setTimeout:sleep} = require('node:timers/promises');
const {ManagedProcess} = require('../../main/managed-process');
const {createDirectShareOutputs} = require('../../main/direct-share-outputs.cjs');
const {createLocalScenePreview} = require('../../main/local-scene-preview.cjs');
const {ScreenObsRuntime} = require('../../main/screen-obs-runtime.cjs');
const root = path.resolve(__dirname,'../..');
const profile = path.join(root,'.runtime-probe','publisher-'+process.pid);
app.setPath('userData',profile);
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.whenReady().then(async()=>{
  const mtx = new ManagedProcess('MTX');
  const obs = new ScreenObsRuntime(path.join(profile,'obs'),console.error);
  let publisher, child;
  const fault = process.env.SCREENSH_TEST_FALLBACK;
  const events = [];
  if (fault === 'qsv') {
    // No Intel GPU is required. Keep the real registration query and routing,
    // and substitute a local encoder only at the OBS hardware boundary.
    const start = obs.start.bind(obs);
    obs.start = config => {
      assert.equal(config.videoEncoder,'qsv');
      console.log('OBS_QSV_REQUEST',config.videoEncoder);
      return start({...config,videoEncoder:'x264'});
    };
  }
  const outputs = createDirectShareOutputs(obs,console.error,null,{
    logFallback(event) { events.push(event); console.log('FALLBACK',JSON.stringify(event)); },
    createPublisher(options) {
      assert.notEqual(fault,'qsv');
      publisher = require('../../main/native-direct-publisher.cjs').createNativeDirectPublisher({
        ...options,spawnProcess(...args) { return child = require('node:child_process').spawn(...args); },
      });
      if (fault === 'startup') {
        const start = publisher.ensureStarted;
        publisher.ensureStarted = config => start({...config,sourceHwnd:0,sourceId:'missing-test-window'});
      }
      return publisher;
    },
  });
  const legacy = require('../../main/native-direct-publisher.cjs').useLegacyPublisher();
  const raw = createLocalScenePreview(legacy ? obs : outputs);
  const guard = setTimeout(()=>{mtx.child?.kill();app.exit(1);},29000);
  try {
    const {config} = await require('./publisher-source.cjs').createSource();
    if (fault === 'qsv') config.videoEncoder = 'qsv';
    const viewer = new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,preload:path.join(root,'preload.js')}});
    await viewer.loadFile(path.join(__dirname,'smoke-player.html'));
    ipcMain.handle('open-local-scene-preview',(event,id)=>raw.open({id,config,sender:event.sender}));
    ipcMain.handle('close-local-scene-preview',(_,id)=>raw.close(id));
    async function preview() {
      await viewer.webContents.executeJavaScript("(async()=>{const {LocalScenePreview}=await import('../../renderer/local-scene-preview.mjs');window.test=new LocalScenePreview({config:{},video:document.querySelector('video'),onConnected(){},onFailure:e=>window.failure=e.message});await test.start()})()");
      console.log('PREVIEW',process.pid);
      await sleep(Number(process.env.SCREENSH_SAMPLE_MS)||800);
      const result = await viewer.webContents.executeJavaScript('({stats:test.stats(),frames:test.stats()?.displayed,error:window.failure})');
      console.log('RAW',result);
      assert.ok(result.frames>0 && !result.error);
      if (fault === 'exit' && outputs.isNativeActive() && outputs.publishing) {
        child.kill();
        for (let i=0;i<80 && !(obs.streaming && obs.preview);i++) await sleep(100);
        assert.ok(obs.streaming && obs.preview,'WHIP and the raw subscription switched to OBS');
        await sleep(800);
        const resumed = await viewer.webContents.executeJavaScript('({frames:test.stats().displayed,error:window.failure})');
        console.log('RESUMED_RAW',resumed);
        assert.ok(resumed.frames>result.frames+3 && !resumed.error);
      }
      await viewer.webContents.executeJavaScript('test.close()');
      await raw.close();
    }
    await preview();
    assert.equal(outputs.active,false);
    await outputs.stop();
    const ip = Object.values(require('node:os').networkInterfaces()).flat().find(i=>i.family==='IPv4'&&!i.internal&&!i.address.startsWith('169.254.')).address;
    await mtx.start(path.join(root,'res/mediamtx.exe'),[path.join(root,'mediamtx.yml')],{
      cwd:profile,ready:log=>log.includes('[WebRTC] listener opened'),
      env:{...process.env,MTX_WEBRTCADDRESS:'127.0.0.1:8889',MTX_WEBRTCLOCALUDPADDRESS:ip+':8189',MTX_WEBRTCLOCALTCPADDRESS:ip+':8189',MTX_WEBRTCIPSFROMINTERFACES:'false',MTX_WEBRTCADDITIONALHOSTS:ip,MTX_MOQ:'false'}});
    const info = legacy ? await obs.start(config) : await outputs.startWhip(config,obs.publishUrl,console.error);
    await mtx.waitForOutput(/\[path live\] stream is available/);
    console.log('PUBLISHED',process.pid,info);
    if (fault === 'runtime') {
      for (let i=0;i<4;i++) publisher.rebuildVideo();
      for (let i=0;i<80&&!obs.streaming;i++) await sleep(100);
      assert.ok(obs.streaming,'OBS took over the active WHIP path');
      await mtx.waitForOutput(/stream is available[\s\S]*stream is available/);
    }
    if (fault === 'exit') {
      await preview();
      await mtx.waitForOutput(/stream is available[\s\S]*stream is available/);
    }
    if (fault) {
      assert.ok(events.some(e=>e.path==='local' && e.actualEncoder?.startsWith('obs_')));
      if (fault==='qsv') {
        assert.equal(publisher,undefined);
        assert.ok(events.every(e=>e.reason==='FFmpeg encoder not registered: qsv'));
      }
    }
    const result = await viewer.webContents.executeJavaScript('verifyStream()');
    console.log('WHEP', result.framesDecoded, result.rgb, result.audioEnergy);
    assert.ok(result.framesDecoded>0 && result.rgb[2]>100 && result.rgb[2]>result.rgb[0]);
    assert.equal(result.audioEnergy!==undefined,config.shareAudio);
    if (!legacy && process.env.SCREENSH_TEST_REBUILD === '1') {
      publisher.rebuildVideo(true);
      const recovered = await viewer.webContents.executeJavaScript('verifyStream()');
      console.log('REBUILT',info.actualEncoder,recovered.framesDecoded);
      assert.equal(info.actualEncoder,'libx264');
      assert.ok(recovered.framesDecoded>5);
    }
    await preview();
    if (!legacy) assert.ok(outputs.publishing);
  } catch(error) {console.error(error.stack,mtx.output);process.exitCode=1;}
  finally {await raw.close();await outputs.stop();await obs.shutdown();await mtx.stop();clearTimeout(guard);app.exit(process.exitCode||0);}
});
