import { NativeDirectView } from './native-direct-view.mjs';

export class DirectWatchSession {
  constructor({ socket, request, target, host, video, localConfig, onConnected, onFailure, onNetwork, audioEnabled }) {
    Object.assign(this,{socket,request,target,host,video,localConfig,onConnected,onFailure,onNetwork,audioEnabled});
    this.api=window.electronAPI;
    this.offer=async ({id,from,sdp},answer)=>{
      if(!this.localConfig && from!==this.target)return answer({});
      if(!this.localConfig)await this.reservation?.catch(()=>{});
      if(this.closed||id!==this.id||this.native)return answer({});
      try{
        const native=this.native=new NativeDirectView({
          id,sdp,host:this.host,video:this.video,audioEnabled:this.audioEnabled,
          onConnected:this.onConnected,onFailure:this.onFailure,onNetwork:this.onNetwork,
        });
        const description=await native.start();
        if(this.closed)return;
        await answer({id,sdp:description});
      }catch(error){
        await Promise.resolve(answer({id,sdp:null})).catch(()=>{});
        if(!this.closed)this.onFailure(error);
      }
    };
    this.ended=async ({id,message})=>{
      if(!this.id)await this.reservation?.catch(()=>{});
      if(!this.closed&&id===this.id)this.onFailure(Error(message||'直连媒体会话已结束'));
    };
  }
  get connectionState(){return this.native?.startedAt?'connected':'connecting';}
  start() {
    if(this.localConfig){
      this.id=crypto.randomUUID();
      this.unsubscribe=this.api.onLocalSharePreview(offer=>this.offer(offer,answer=>this.api.answerLocalSharePreview(answer)),this.ended);
      return this.api.startLocalSharePreview(this.id,this.localConfig);
    }
    this.socket.on('direct-share-offer',this.offer);
    this.socket.on('direct-share-ended',this.ended);
    this.reservation=this.request('direct-share-watch',{target:this.target,videoCodecs:['h264','av1']}).then(({id})=>{
      this.id=id;
      if(this.closed)this.end();
    });
    return this.reservation;
  }
  end(){
    if(this.id&&this.socket?.connected)this.socket.emit('direct-share-end',{id:this.id});
  }
  close() {
    if(this.closed)return;
    this.closed=true;
    if(this.localConfig){
      this.unsubscribe?.();
      void this.api.stopLocalSharePreview(this.id).catch(console.error);
    }else{
      this.socket.off('direct-share-offer',this.offer);
      this.socket.off('direct-share-ended',this.ended);
      this.end();
    }
    this.native?.close();
  }
}
