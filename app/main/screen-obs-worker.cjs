// Native OBS calls stay off Electron's UI/main thread, including enumeration
// and destruction. The parent owns and can terminate this entire process tree.
const {ObsEngine}=require('./obs-engine');
const {listCaptureSources}=require('./capture-sources');
const engine=new ObsEngine(process.argv[2],(error,outputId)=>process.send?.({event:'failure',error,outputId}),'http://127.0.0.1:8889/live/whip',true);
// The parent owns the idle timer so a stuck native destructor is bounded too.
engine.scheduleIdleShutdown=()=>{};
// Passive snapshots: opening the debug panel must never start a worker or
// impose a diagnostic RPC timeout that can kill an active capture process.
const statsTimer=setInterval(()=>{try{const stats=engine.stats();if(stats)process.send?.({event:'stats',stats});}catch{}},1000);
statsTimer.unref();
if(process.env.SCREENSH_TEST_SYNTHETIC==='1')engine.createSource=()=>{
  if(process.env.SCREENSH_TEST_MOTION==='true'){
    const image=engine.osn.InputFactory.create('image_source','screen-worker-test',{file:require('node:path').join(process.argv[2],'synthetic.bmp')});
    const filter=engine.osn.FilterFactory.create('scroll_filter','screen-worker-motion',{speed_x:160,speed_y:90,loop:true});image.addFilter(filter);filter.release();return image;
  }
  return engine.osn.InputFactory.create('color_source_v3','screen-worker-test',{width:320,height:180,color:0xff336699});
};
if(process.env.SCREENSH_TEST_SYNTHETIC==='1'){
  const file=require('node:path').join(process.argv[2],'synthetic.wav');
  if(require('node:fs').existsSync(file)){
    const init=engine.init.bind(engine);
    engine.init=()=>{
      const initialized=engine.initialized;
      init();
      if(initialized)return;
      const factory=engine.osn.InputFactory;
      engine.osn={...engine.osn,InputFactory:{ types:()=>factory.types(),create:(type,name,settings)=>type==='wasapi_output_capture'
        ? factory.create('ffmpeg_source',name,{is_local_file:true,local_file:file,looping:true})
        : factory.create(type,name,settings) }};
    };
  }
}
process.on('message',async request=>{
  try{
    let result;
    if(request.action==='sources'){engine.init();result=listCaptureSources(engine.osn,request.displays||[]);}
    else if(request.action==='check-video-encoder')result=engine.checkVideoEncoder(request.encoder);
    else if(request.action==='start'){engine.publishUrl=request.publishUrl;result=await engine.start(request.config);}
    else if(request.action==='start-output')result=await engine.startOutput(request.outputId,request.config,request.publishUrl);
    else if(request.action==='stop-output'){await engine.stopOutput(request.outputId);result=true;}
    else if(request.action==='start-preview')result=await engine.startPreview(request.outputId,request.config);
    else if(request.action==='stop-preview'){await engine.stopPreview(request.outputId);result=true;}
    else if(request.action==='stop'){await engine.stopAndWait();result=true;}
    else throw Error('无效采集请求');
    if (request.action==='start' || request.action==='start-output')
      result={...result,actualEncoder:engine.videoEncoder?.id};
    process.send?.({id:request.id,result});
  }catch(error){process.send?.({id:request.id,error:error.message});}
});
process.on('disconnect',()=>process.exit(0));
