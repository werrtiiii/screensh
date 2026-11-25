const {app,BrowserWindow,desktopCapturer,screen,nativeImage}=require('electron');
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const {ObsEngine}=require('../../main/obs-engine');
const {listCaptureSources,attachCapturePreviews}=require('../../main/capture-sources');
const root=path.resolve(__dirname,"../.."),temporary=path.join(root,'.runtime-probe','preview-native-'+process.pid);
fs.mkdirSync(temporary,{recursive:true});app.setPath('userData',temporary);app.disableHardwareAcceleration();app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
 let win;const engine=new ObsEngine(temporary);
 try{
  const title='ScreenSh preview fixture '+process.pid;
  win=new BrowserWindow({show:false,width:640,height:400,title,backgroundColor:'#2479b6'});
  await win.loadURL('data:text/html,'+encodeURIComponent(`<title>${title}</title><body style="background:#2479b6;color:white;font:28px sans-serif">ScreenSh 预览测试</body>`));win.show();win.hide();win.showInactive();
  await new Promise(resolve=>setTimeout(resolve,500));
  const capture=types=>desktopCapturer.getSources({types,thumbnailSize:{width:256,height:144},fetchWindowIcons:false});
  const [screenPreviews,windowPreviews]=await Promise.all([capture(['screen']),capture(['window'])]);
  const previews=[...screenPreviews,...windowPreviews];
  if(process.env.SCREENSH_BENCH_CAPTURE_PREVIEWS==='1'){
    const samples={all:[],window:[],screen:[]};
    for(let i=0;i<5;i++)for(const [name,types]of [['all',['screen','window']],['window',['window']],['screen',['screen']]]){
      const start=performance.now();await capture(types);samples[name].push(Math.round(performance.now()-start));
    }
    console.log('CAPTURE_PREVIEW_TIMINGS_MS',JSON.stringify(samples));
  }
  engine.init();const sources=listCaptureSources(engine.osn,screen.getAllDisplays());
  const results=attachCapturePreviews(sources,previews),source=results.find(s=>s.type==='window'&&s.name.includes(title));
  assert.ok(source,'test window must be in the OBS source list');
  // Chromium may omit this process's own window. Verify the real capturable windows it exposes instead.
  const windows=results.filter(s=>s.type==='window'&&s.thumbnail),monitors=results.filter(s=>s.type==='screen'&&s.thumbnail);
  assert.ok(windows.length>0,'At least one actual window must receive its Chromium thumbnail');assert.ok(monitors.length>0,'At least one monitor must receive its actual thumbnail');
  assert.ok([...windows,...monitors].every(s=>s.thumbnail.startsWith('data:image/jpeg;base64,')&&!nativeImage.createFromDataURL(s.thumbnail).isEmpty()),'Actual thumbnails must be decodable JPEG images');
  assert.deepEqual(results.map(s=>[s.type,s.id]),sources.map(s=>[s.type,s.id]),'previews must not replace capture identifiers');
  console.log('CAPTURE_PREVIEWS_OK',JSON.stringify({windowPreviews:windows.length,originalCaptureIds:true,monitorPreviews:monitors.length}));
 }catch(error){console.error(error.stack);process.exitCode=1;}finally{win?.destroy();engine.shutdown();app.exit(process.exitCode||0);}
});
