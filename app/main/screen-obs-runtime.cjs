const {fork,execFile}=require('node:child_process');
const path=require('node:path');
const {randomBytes,randomUUID}=require('node:crypto');
class ScreenObsRuntime{
  constructor(dataPath,onFailure=()=>{},publishUrl='http://127.0.0.1:8889/live/whip',_isolated=true,options={}){
    Object.assign(this,{dataPath,onFailure,publishUrl});this.options={stopTimeoutMs:3000,startTimeoutMs:25000,sourceTimeoutMs:15000,idleMs:30000,...options};this.pending=new Map();this.sequence=0;this.streaming=false;
    this.outputs=new Set();
    this.previewPipe='\\\\.\\pipe\\screensh-scene-'+randomUUID();
    this.previewToken=randomBytes(16);
  }
  ensureWorker(){
    clearTimeout(this.idleTimer);if(this.worker)return this.worker;
    const env={...process.env,ELECTRON_RUN_AS_NODE:'1',SCREENSH_SCENE_PREVIEW_PIPE:this.previewPipe,
      SCREENSH_SCENE_PREVIEW_SERVER_PID:String(process.pid),SCREENSH_SCENE_PREVIEW_TOKEN:this.previewToken.toString('hex')};
    const worker=this.worker=(this.options.forkProcess||fork)(this.options.workerFile||path.join(__dirname,'screen-obs-worker.cjs'),[this.dataPath],{execPath:process.execPath,env,windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});
    worker.stdout?.on('data',bytes=>{if(process.env.SCREENSH_OBS_DEBUG==='1')console.log('[Screen OBS]',bytes.toString());});worker.stderr?.on('data',bytes=>console.error('[Screen OBS]',bytes.toString()));
    worker.on('message',message=>{
      if(message.event==='stats'){if(this.worker===worker)this.lastStats={...message.stats,at:Date.now()};return;}
      if(message.event==='failure'){if(this.worker===worker&&!this.stopping)this.onFailure(message.error,message.outputId);return;}
      const pending=this.pending.get(message.id);if(!pending||pending.worker!==worker)return;
      clearTimeout(pending.timer);this.pending.delete(message.id);message.error?pending.reject(Error(message.error)):pending.resolve(message.result);
    });
    const exited=error=>{
      if(this.worker===worker){this.worker=null;const active=this.streaming||this.outputs.size||this.preview;this.streaming=false;this.outputs.clear();this.preview=null;if(active&&!this.stopping)this.onFailure(error.message);}
      for(const [id,pending]of this.pending)if(pending.worker===worker){clearTimeout(pending.timer);this.pending.delete(id);pending.reject(error);}
    };
    worker.once('error',error=>exited(Error('无法启动屏幕采集进程：'+error.message)));worker.once('exit',()=>exited(Error('屏幕采集进程已退出或已重置')));return worker;
  }
  request(action,payload={},timeoutMs=this.options.startTimeoutMs){
    const worker=this.ensureWorker();return new Promise((resolve,reject)=>{
      const id=++this.sequence;
      const timer=setTimeout(async()=>{
        if(!this.pending.delete(id))return;
        const probe=action==='sources'||action==='check-video-encoder';
        if(probe&&(this.streaming||this.starting||this.outputs.size||this.preview||this.pending.size||this.stopping)){
          reject(Error('屏幕采集检查超时，请重试'));return;
        }
        await this.terminate(worker);
        reject(Error('屏幕采集操作超时，已重置采集进程，请重试'));
      },timeoutMs);
      this.pending.set(id,{worker,timer,resolve,reject});
      const failed=error=>{
        if(!error||!this.pending.delete(id))return;
        clearTimeout(timer);
        reject(Error('屏幕采集进程连接失败'));
      };
      try{worker.send({id,action,...payload},failed);}catch(error){failed(error);}
    });
  }
  async terminate(worker){
    if(!worker)return;if(worker.screenTermination)return worker.screenTermination;
    worker.screenTermination=(async()=>{
      if(this.worker===worker){this.worker=null;this.streaming=false;const active=this.outputs.size||this.preview;this.outputs.clear();this.preview=null;if(active&&!this.stopping)this.onFailure('屏幕采集进程已重置');}clearTimeout(this.idleTimer);
      if(worker.exitCode===null&&!worker.signalCode){
        if(process.platform==='win32')await new Promise(resolve=>execFile(path.join(process.env.SystemRoot||'C:\\Windows','System32','taskkill.exe'),['/PID',String(worker.pid),'/T','/F'],{windowsHide:true,timeout:2000},()=>resolve()));
        else worker.kill('SIGKILL');
        if(worker.exitCode===null&&!worker.signalCode)worker.kill('SIGKILL');
      }
      for(const [id,pending]of this.pending)if(pending.worker===worker){clearTimeout(pending.timer);this.pending.delete(id);pending.reject(Error('屏幕采集进程已重置'));}
    })();return worker.screenTermination;
  }
  async probe(action,payload){
    if(this.shuttingDown)await this.shuttingDown;
    if(this.stopping)await this.stopping;
    try{return await this.request(action,payload,this.options.sourceTimeoutMs);}
    finally{this.scheduleIdle();}
  }
  sources(displays){return this.probe('sources',{displays});}
  checkVideoEncoder(encoder){return this.probe('check-video-encoder',{encoder});}
  async start(config){
    if(this.shuttingDown)await this.shuttingDown;if(this.stopping)await this.stopping;if(this.streaming||this.starting||this.outputs.size)throw Error('OBS 正在共享');clearTimeout(this.idleTimer);this.lastStats=null;this.starting=true;
    try{const result=await this.request('start',{config,publishUrl:this.publishUrl});if(this.stopping)throw Error('共享启动已取消');this.streaming=true;return result;}
    finally{this.starting=false;this.scheduleIdle();}
  }
  async startOutput(outputId,config,publishUrl){
    if(this.shuttingDown)await this.shuttingDown;
    if(this.stopping||(this.streaming&&outputId!=='__web_share__')||this.starting||this.outputs.has(outputId))throw Error('OBS 输出无法启动');
    clearTimeout(this.idleTimer);
    this.outputs.add(outputId);
    try{return await this.request('start-output',{outputId,config,publishUrl});}
    catch(error){this.outputs.delete(outputId);this.scheduleIdle();throw error;}
  }
  async stopOutput(outputId){
    if(!this.outputs.has(outputId)||!this.worker)return;
    try{await this.request('stop-output',{outputId},Math.max(this.options.stopTimeoutMs,10000));}
    finally{this.outputs.delete(outputId);this.scheduleIdle();}
  }
  async startPreview(outputId,config){
    if(this.shuttingDown)await this.shuttingDown;
    if(this.stopping||this.preview)throw Error('本机预览无法启动');
    this.preview=outputId;
    try{return await this.request('start-preview',{outputId,config});}
    catch(error){if(this.preview===outputId)this.preview=null;this.scheduleIdle();throw error;}
  }
  async stopPreview(outputId){
    if(this.preview!==outputId||!this.worker)return;
    this.preview=null;
    try{await this.request('stop-preview',{outputId},this.options.stopTimeoutMs);}
    finally{this.scheduleIdle();}
  }
  stopAndWait(){
    if(this.stopping)return this.stopping;this.streaming=false;this.outputs.clear();this.preview=null;clearTimeout(this.idleTimer);
    this.stopping=(async()=>{if(!this.worker)return;try{await this.request('stop',{},this.options.stopTimeoutMs);}catch(error){if(this.worker)await this.terminate(this.worker);if(process.env.SCREENSH_OBS_DEBUG==='1')console.warn('[Screen OBS cleanup]',error.message);}})().finally(()=>{this.stopping=null;this.scheduleIdle();});return this.stopping;
  }
  stop(){return this.stopAndWait();}
  stats(){return (this.streaming||this.outputs.size)&&this.lastStats&&Date.now()-this.lastStats.at<4000?this.lastStats:null;}
  scheduleIdle(){
    clearTimeout(this.idleTimer);
    if(!this.worker||this.pending.size||this.streaming||this.outputs.size||this.preview||this.starting||this.stopping)return;
    this.idleTimer=setTimeout(()=>void this.shutdown().catch(error=>this.onFailure(error.message)),this.options.idleMs);
    this.idleTimer.unref?.();
  }
  shutdown(){if(this.shuttingDown)return this.shuttingDown;const worker=this.worker;clearTimeout(this.idleTimer);this.shuttingDown=(async()=>{await this.stopAndWait();clearTimeout(this.idleTimer);await this.terminate(worker);})().finally(()=>{this.shuttingDown=null;});return this.shuttingDown;}
}
module.exports={ScreenObsRuntime};
