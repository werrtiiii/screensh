import { NativeDirectView } from './native-direct-view.mjs';
import { createDirectTrackPlayout } from './direct-track-playout.mjs';

const ROUTE_INTERVAL=2000;
const SWITCH_BUDGET_US=70_000;

export async function reportDirectRoutes(socket) {
  const result=await window.electronAPI.getMemberRoutes().catch(()=>null);
  const rows=result?.available ? result.rows : [];
  if (socket?.connected) socket.emit('direct-share-relay-routes',{rows},()=>{});
  return rows;
}

export class DirectWatchSession {
  constructor({socket,request,target,host,video,localConfig,onConnected,onFailure,onNetwork,audioEnabled,shareId,relayVersion,allowRelay}) {
    Object.assign(this,{socket,request,target,host,video,localConfig,onConnected,onFailure,onNetwork,audioEnabled,shareId,relayVersion,allowRelay});
    this.api=window.electronAPI;
    this.lastSource={};
    this.activeAt={};
    this.offer=this.offer.bind(this);
    this.ended=this.ended.bind(this);
    this.commit=this.commit.bind(this);
    this.publish=this.publish.bind(this);
    this.intentEnded=this.intentEnded.bind(this);
    this.disconnect=this.disconnect.bind(this);
  }
  get native(){return this.active?.view ?? this.pending?.view;}
  get connectionState(){return this.connected?'connected':'connecting';}
  get relayed(){return !!this.active?.relay;}
  get distributing(){return !!this.downstream?.ready;}
  async offer({id,from,sdp,origin,watchId,virtualIp,relay},answer) {
    if (!this.localConfig) await this.reservation?.catch(()=>{});
    const known=watchId ? this.watchId===watchId && origin===this.target : from===this.target && id===this.id;
    if (this.closed || (!this.localConfig && !known) || this.pending || this.active?.id===id) return answer({});
    const leg=this.pending={id,from,relay:relay===true,host:watchId ? virtualIp : this.host,videoCount:0,audioCount:0};
    try {
      if (leg.relay && !(await reportDirectRoutes(this.socket)).some(row=>row.ip===leg.host&&row.route==='p2p')) throw Error('分流成员之间已没有 P2P 直连');
      if (this.closed || this.pending!==leg) return answer({});
      const output=this.watchId ? this.legOutput(leg) : undefined;
      const view=leg.view=new NativeDirectView({
        id,sdp,host:leg.host,video:this.video,audioEnabled:this.audioEnabled,output,relayTransport:!!this.watchId,fromRelay:leg.relay,
        onConnected:()=>{this.connected=true;this.onConnected?.();},
        onFailure:error=>this.fail(leg,error),
        onNetwork:stats=>{if(!leg.relay && (!this.watchId || this.active===leg)) this.onNetwork?.(stats);},
      });
      const description=await view.start();
      if (this.closed || this.pending!==leg) return answer({});
      await answer({id,sdp:description});
      if (!this.watchId) { this.active=leg; this.pending=null; }
    } catch (error) {
      await Promise.resolve(answer({id,sdp:null})).catch(()=>{});
      this.fail(leg,error);
    }
  }
  legOutput(leg) {
    const media=(kind,sourceUs,present)=>{
      if (this.closed) return;
      if (this.pending===leg) {
        const count=kind+'Count';
        if (Number.isFinite(sourceUs)) {
          if (leg[kind]===undefined || sourceUs>leg[kind]) { leg[count]++; leg[kind]=sourceUs; leg[kind+'At']=Date.now(); }
        } else if (!this.active && !leg.relay && this.lastSource[kind]===undefined) leg[count]++;
        this.prepare(leg);
      }
      if (this.active!==leg) return;
      if (Number.isFinite(sourceUs)) {
        if (sourceUs<=(this.lastSource[kind]??-Infinity)) return;
        this.lastSource[kind]=sourceUs;
        this.activeAt[kind]=Date.now();
      }
      return present();
    };
    return {
      video:unit=>media('video',unit.sourceUs,()=>this.playout.video(unit)),
      gpu:(frame,due,at,sourceUs)=>media('video',sourceUs,()=>this.playout.gpu(frame,due,at)),
      audio:unit=>media('audio',unit.sourceUs,()=>this.playAudio(unit)),
      stats:()=>this.playout.stats(),
      resumeAudio:()=>this.playout.resumeAudio(),
    };
  }
  playAudio(unit) {
    if (!Number.isFinite(unit.sourceUs)) return this.playout.audio(unit);
    const samples=unit.width, channels=unit.height, samplesPerMicrosecond=48_000/1_000_000;
    const end=unit.sourceUs+samples/samplesPerMicrosecond;
    const skip=Math.min(samples,Math.max(0,Math.round(((this.audioEnd??unit.sourceUs)-unit.sourceUs)*samplesPerMicrosecond)));
    if (skip===samples) return;
    this.audioEnd=end;
    if (!skip) return this.playout.audio(unit);
    // Independent Opus streams can place the same samples in different packets.
    const length=samples-skip;
    const pcm=new Float32Array(unit.data.buffer,unit.data.byteOffset,samples*channels);
    const trimmed=new Float32Array(length*channels);
    for (let channel=0;channel<channels;channel++) trimmed.set(pcm.subarray(channel*samples+skip,(channel+1)*samples),channel*length);
    return this.playout.audio({...unit,width:length,data:new Uint8Array(trimmed.buffer),due:unit.due+skip/48});
  }
  prepare(leg) {
    const tracks=this.audioEnabled?['video','audio']:['video'];
    if (leg.committing || leg.videoCount<3 || (this.audioEnabled && leg.audioCount<3)) return;
    const hasAlignedFrames=()=>!this.active || tracks.every(kind=>{
      const source=leg[kind], active=this.lastSource[kind], now=Date.now();
      return Number.isFinite(source) && Number.isFinite(active) && now-leg[kind+'At']<=SWITCH_BUDGET_US/1000 &&
        Math.abs(source-active+(now-leg[kind+'At'])*1000-(now-this.activeAt[kind])*1000)<=SWITCH_BUDGET_US;
    });
    if (!hasAlignedFrames()) return;
    leg.committing=true;
    void (async()=>{
      try {
        if (leg.relay && !(await reportDirectRoutes(this.socket)).some(row=>row.ip===leg.host && row.route==='p2p')) throw Error('分流成员之间已没有 P2P 直连');
        if (this.closed || this.pending!==leg) return;
        if (!hasAlignedFrames()) { leg.committing=false; return; }
        await this.request('direct-share-relay-ready',{id:leg.id});
      } catch (error) { this.fail(leg,error); }
    })();
  }
  commit({id,watchId}) {
    if (this.closed || this.watchId!==watchId || this.pending?.id!==id) return;
    this.active?.view?.close();
    this.active=this.pending;
    this.pending=null;
    if (!this.startedOutput) { this.startedOutput=true; this.playout.start(); }
  }
  async ended({id,message}) {
    if (id===this.downstream?.id) this.closeDownstream();
    if (!this.id) await this.reservation?.catch(()=>{});
    if (this.closed) return;
    const leg=this.pending?.id===id ? this.pending : this.active?.id===id ? this.active : null;
    if (!leg && id!==this.id) return;
    this.remove(leg);
    if (!this.watchId) { this.onFailure(Error(message||'直连媒体会话已结束')); return; }
  }
  async intentEnded({watchId}) {
    if (!this.watchId) await this.reservation?.catch(()=>{});
    if (!this.closed && watchId===this.watchId) this.onFailure(Error('直连媒体会话已结束'));
  }
  remove(leg) {
    if (!leg) return;
    if(this.pending===leg) this.pending=null;
    if(this.active===leg) this.active=null;
    leg.view?.close();
  }
  fail(leg,error) {
    if (this.closed || this.pending!==leg && this.active!==leg) return;
    if (!this.watchId) { this.onFailure(error); return; }
    if (leg.failed) return;
    leg.failed=true;
    console.warn('[Direct share]',error.message);
    if (!this.socket.connected) { this.disconnect(); return; }
    this.socket.emit('direct-share-end',{id:leg.id},()=>{});
  }
  async publish({id,upstream,virtualIp}) {
    if (this.closed || !this.allowRelay || this.active?.id!==upstream || this.active.relay || this.downstream) {
      if (this.socket.connected) this.socket.emit('direct-share-end',{id},()=>{});
      return;
    }
    const entry=this.downstream={id};
    try {
      const sdp=await this.api.openNativeDirectRelay({id,host:virtualIp,upstream});
      if (this.downstream!==entry) return;
      const answer=await this.request('direct-share-offer',{id,sdp});
      if (this.downstream!==entry) return;
      await this.api.answerNativeDirectRelay({id,sdp:answer.sdp});
      if (this.downstream===entry) entry.ready=true;
    } catch (error) {
      if (this.downstream===entry) { console.warn('[Direct relay]',error.message);this.closeDownstream(true); }
    }
  }
  closeDownstream(notify=false) {
    const entry=this.downstream;
    if (!entry) return;
    this.downstream=null;
    void this.api.closeNativeDirectRelay(entry.id).catch(()=>{});
    if (notify && this.socket.connected) this.socket.emit('direct-share-end',{id:entry.id},()=>{});
  }
  async setAllowRelay(value) {
    this.allowRelay=value;
    if (!value) this.closeDownstream(true);
    if (this.watchId && this.socket.connected) await this.request('direct-share-relay-consent',{watchId:this.watchId,allowRelay:value});
  }
  disconnect() { this.closeDownstream(); }
  start() {
    if (this.localConfig) {
      this.id=crypto.randomUUID();
      this.unsubscribe=this.api.onLocalSharePreview(offer=>this.offer(offer,answer=>this.api.answerLocalSharePreview(answer)),this.ended);
      return this.api.startLocalSharePreview(this.id,this.localConfig);
    }
    this.socket.on('direct-share-offer',this.offer);
    this.socket.on('direct-share-ended',this.ended);
    this.socket.on('direct-share-relay-commit',this.commit);
    this.socket.on('direct-share-relay-ended',this.intentEnded);
    this.socket.on('direct-share-relay-request',this.publish);
    this.socket.on('disconnect',this.disconnect);
    this.unsubscribe=this.api.onNativeDirectRelayEnded?.(({id})=>{
      if(id===this.downstream?.id) this.closeDownstream(true);
    });
    this.reservation=(async()=>{
      if (this.relayVersion===1) {
        const playout=await createDirectTrackPlayout(this.video,{
          audioEnabled:this.audioEnabled,onFailure:this.onFailure,
          onFrame:()=>{if (!this.connected) {this.connected=true;this.onConnected?.();}},
        });
        if (this.closed) { playout.close();throw Error('观看已取消'); }
        this.playout=playout;
        this.resumeAudio=()=>playout.resumeAudio();
        this.video.addEventListener('click',this.resumeAudio);
        await reportDirectRoutes(this.socket);
        if (this.closed) throw Error('观看已取消');
      }
      const allowRelay=this.allowRelay;
      const {id,watchId}=await this.request('direct-share-watch',{
        target:this.target,videoCodecs:['h264','av1'],relayVersion:this.relayVersion,allowRelay,shareId:this.shareId,
      });
      this.id=id;
      this.watchId=watchId;
      if (this.closed) this.end();
      else if (watchId) {
        this.routesTimer=setInterval(()=>void reportDirectRoutes(this.socket),ROUTE_INTERVAL);
        if (this.allowRelay!==allowRelay) {
          void this.setAllowRelay(this.allowRelay).catch(error=>console.warn('[Direct relay]',error.message));
        }
      }
    })();
    return this.reservation;
  }
  end() {
    if (!this.socket?.connected) return;
    if (this.watchId) this.socket.emit('direct-share-relay-leave',{watchId:this.watchId},()=>{});
    else if (this.id) this.socket.emit('direct-share-end',{id:this.id});
  }
  close() {
    if (this.closed) return;
    this.closed=true;
    this.connected=false;
    clearInterval(this.routesTimer);
    this.unsubscribe?.();
    if (this.localConfig) {
      void this.api.stopLocalSharePreview(this.id).catch(console.error);
    } else {
      this.socket.off('direct-share-offer',this.offer);
      this.socket.off('direct-share-ended',this.ended);
      this.socket.off('direct-share-relay-commit',this.commit);
      this.socket.off('direct-share-relay-ended',this.intentEnded);
      this.socket.off('direct-share-relay-request',this.publish);
      this.socket.off('disconnect',this.disconnect);
      this.end();
    }
    this.closeDownstream();
    this.pending?.view?.close();
    this.active?.view?.close();
    if (this.resumeAudio) this.video.removeEventListener('click',this.resumeAudio);
    this.playout?.close();
  }
}
