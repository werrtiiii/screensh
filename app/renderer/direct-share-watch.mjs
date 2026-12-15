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
  constructor({socket,request,target,host,video,localConfig,onConnected,onFailure,onNetwork,audioEnabled,shareId,relayVersion,allowRelay,hevcSupported}) {
    Object.assign(this,{socket,request,target,host,video,localConfig,onConnected,onFailure,onNetwork,audioEnabled,shareId,relayVersion,allowRelay,hevcSupported});
    this.api=window.electronAPI;
    this.lastSource={};
    this.activeAt={};
    this.failedOffline=new Set();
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
      if (leg.relay && !(await reportDirectRoutes(this.socket)).some(row=>row.ip===leg.host&&row.route==='p2p')) throw Error('与转发成员的连接已断开，正在切换');
      if (this.closed || this.pending!==leg) return answer({});
      const output=this.watchId ? this.legOutput(leg) : undefined;
      const view=leg.view=new NativeDirectView({
        id,sdp,host:leg.host,video:this.video,audioEnabled:this.audioEnabled,output,relayTransport:!!this.watchId,fromRelay:leg.relay,
        onConnected:()=>{this.connected=true;this.onConnected?.();},
        onFailure:error=>this.fail(leg,error),
        onNetwork:stats=>{if(!this.watchId || this.active===leg) this.onNetwork?.(stats);},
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
    const media=(kind,sourceUs,due,present)=>{
      if (this.closed) return;
      if (this.pending===leg && this.switching!==leg) {
        const count=kind+'Count';
        if (Number.isFinite(sourceUs)) {
          if (leg[kind]===undefined || sourceUs>leg[kind]) { leg[count]++; leg[kind]=sourceUs; leg[kind+'At']=Date.now(); }
        } else {
          leg[count]++;
          leg[kind+'At'] ??= Date.now();
        }
        this.prepare(leg);
      }
      const selected=kind+'Selected';
      const trial=this.switching;
      const initialPending=!this.active && !trial && this.pending===leg;
      if (initialPending) {
        if (!this.startedOutput) { this.startedOutput=true; this.playout.start(); }
      } else if (leg===trial) {
        if (kind==='audio' && !leg.videoSelected) return;
      } else if (this.active!==leg || trial?.[selected]) return;
      if (kind==='video' && !this.playout.canWriteVideo(due)) return;
      if (Number.isFinite(sourceUs)) {
        if (sourceUs<=(this.lastSource[kind]??-Infinity)) return;
        this.lastSource[kind]=sourceUs;
        this.activeAt[kind]=Date.now();
      }
      if (leg===trial) leg[selected]=true;
      return present(leg===trial ? leg.id : undefined);
    };
    return {
      video:unit=>media('video',unit.sourceUs,unit.due,id=>this.playout.video(unit,id)),
      gpu:(frame,due,at,sourceUs)=>media('video',sourceUs,due,id=>this.playout.gpu(frame,due,at,id)),
      audio:unit=>media('audio',unit.sourceUs,unit.due,id=>this.playAudio(unit,id)),
      needsTrialVideo:()=>this.switching===leg && !leg.videoPresented && !leg.failed,
      nativeAudioActive:()=>leg===(this.switching?.audioPresented ? this.switching : this.active ?? this.pending),
      stats:()=>this.playout.stats(),
      resumeAudio:()=>this.playout.resumeAudio(),
    };
  }
  playAudio(unit, id) {
    if (!Number.isFinite(unit.sourceUs)) return this.playout.audio(unit,id);
    const samples=unit.width, channels=unit.height, samplesPerMicrosecond=48_000/1_000_000;
    const end=unit.sourceUs+samples/samplesPerMicrosecond;
    const skip=Math.min(samples,Math.max(0,Math.round(((this.audioEnd??unit.sourceUs)-unit.sourceUs)*samplesPerMicrosecond)));
    if (skip===samples) return;
    this.audioEnd=end;
    if (!skip) return this.playout.audio(unit,id);
    // Independent Opus streams can place the same samples in different packets.
    const length=samples-skip;
    const pcm=new Float32Array(unit.data.buffer,unit.data.byteOffset,samples*channels);
    const trimmed=new Float32Array(length*channels);
    for (let channel=0;channel<channels;channel++) trimmed.set(pcm.subarray(channel*samples+skip,(channel+1)*samples),channel*length);
    return this.playout.audio({...unit,width:length,data:new Uint8Array(trimmed.buffer),due:unit.due+skip/48},id);
  }
  prepare(leg) {
    const tracks=this.audioEnabled?['video','audio']:['video'];
    const initial=!this.active;
    if (leg.committing || leg.videoCount<1) return;
    // WASAPI consumes audio in the receiver, so no PCM may ever reach this leg.
    leg.firstVideoAt ??= leg.videoAt;
    if (!initial && this.audioEnabled && leg.audioCount<1 && Date.now()-leg.firstVideoAt<120) return;
    const hasAlignedFrames=()=>initial || tracks.every(kind=>{
      const source=leg[kind], active=this.lastSource[kind], now=Date.now();
      if (!Number.isFinite(source) || !Number.isFinite(active)) return true;
      return now-leg[kind+'At']<=SWITCH_BUDGET_US/1000 &&
        Math.abs(source-active+(now-leg[kind+'At'])*1000-(now-this.activeAt[kind])*1000)<=SWITCH_BUDGET_US;
    });
    if (!hasAlignedFrames()) return;
    leg.committing=true;
    void (async()=>{
      try {
        if (leg.relay && !(await reportDirectRoutes(this.socket)).some(row=>row.ip===leg.host && row.route==='p2p')) throw Error('与转发成员的连接已断开，正在切换');
        if (this.closed || this.pending!==leg) return;
        if (!hasAlignedFrames()) { leg.committing=false; return; }
        await this.request('direct-share-relay-ready',{id:leg.id});
      } catch (error) { this.fail(leg,error); }
    })();
  }
  presented(id, kind) {
    const leg=this.switching;
    if (!leg || leg.id!==id || leg.failed) return;
    if (leg[kind+'Presented']) return;
    leg[kind+'Presented']=true;
    if (kind==='video') {
      leg.view.syncVideoDelivery?.();
      if (this.audioEnabled && !leg.audioPresented) leg.view.confirmNativeAudio?.(()=>this.presented(id,'audio'));
    }
    if (kind==='audio') {
      leg.audioSelected=true;
      leg.view.cancelAudioProbe?.();
      this.active?.view.syncNativeVolume?.();
      leg.view.syncNativeVolume?.();
    }
    if (!leg.videoPresented || this.audioEnabled && !leg.audioPresented || leg.confirming) return;
    leg.confirming=true;
    void this.request('direct-share-relay-presented',{id}).catch(error=>this.fail(leg,error));
  }
  commit({id,watchId,provisional}) {
    if (this.closed || this.watchId!==watchId || this.pending?.id!==id) return;
    if (provisional) {
      this.switching=this.pending;
      // Waiting for another 500 ms sample after one late frame can exhaust the 1 s deadline.
      this.switching.view.syncVideoDelivery?.();
      return;
    }
    this.switching=null;
    this.active?.view?.close();
    this.active=this.pending;
    this.pending=null;
    this.active.view?.syncVideoDelivery?.();
    this.active.view?.cancelAudioProbe?.();
    this.active.view?.syncNativeVolume?.();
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
    if (this.switching===leg) this.disconnect();
    if(this.active===leg) this.active=null;
    leg.view?.close();
  }
  fail(leg,error) {
    if (this.closed || this.pending!==leg && this.active!==leg) return;
    if (!this.socket?.connected && !this.localConfig) {
      this.failedOffline.add(leg.id);
      this.remove(leg);
      return;
    }
    if (!this.watchId) { this.onFailure(error); return; }
    if (leg.failed) return;
    leg.failed=true;
    leg.view?.syncVideoDelivery?.();
    console.warn('[Direct share]',error.message);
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
    if (notify && !this.socket.connected) this.failedOffline.add(entry.id);
    if (notify && this.socket.connected) this.socket.emit('direct-share-end',{id:entry.id},()=>{});
  }
  async setAllowRelay(value) {
    this.allowRelay=value;
    if (!value) this.closeDownstream(true);
    if (this.watchId && this.socket.connected) await this.request('direct-share-relay-consent',{watchId:this.watchId,allowRelay:value});
  }
  disconnect() {
    // A commit can reach the server just before signaling drops. Keep both
    // receivers until the rejoin reply identifies the authoritative leg.
    if (this.switching) {
      const trial=this.switching;
      this.playout.discardAudioLeg(trial.id);
      this.switching=null;
      trial.view.syncVideoDelivery?.();
      trial.view.cancelAudioProbe?.();
      trial.view.syncNativeVolume?.();
      this.active?.view.syncNativeVolume?.();
    }
  }
  bindSocket() {
    this.socket.on('direct-share-offer',this.offer);
    this.socket.on('direct-share-ended',this.ended);
    this.socket.on('direct-share-relay-commit',this.commit);
    this.socket.on('direct-share-relay-ended',this.intentEnded);
    this.socket.on('direct-share-relay-request',this.publish);
    this.socket.on('disconnect',this.disconnect);
  }
  unbindSocket() {
    this.socket.off('direct-share-offer',this.offer);
    this.socket.off('direct-share-ended',this.ended);
    this.socket.off('direct-share-relay-commit',this.commit);
    this.socket.off('direct-share-relay-ended',this.intentEnded);
    this.socket.off('direct-share-relay-request',this.publish);
    this.socket.off('disconnect',this.disconnect);
  }
  resume(socket, target, saved) {
    if (this.closed) return false;
    if (this.pending?.id===saved.active) this.commit({id:saved.active,watchId:this.watchId});
    else this.remove(this.pending);
    if (this.active?.id!==saved.active && !this.failedOffline.has(saved.active)) return false;
    this.unbindSocket();
    this.socket=socket;
    this.target=target;
    this.bindSocket();
    if (this.downstream && !saved.outputs.includes(this.downstream.id)) this.closeDownstream();
    for (const id of this.failedOffline) socket.emit('direct-share-end',{id},()=>{});
    this.failedOffline.clear();
    if (this.watchId) {
      void reportDirectRoutes(socket);
      void this.setAllowRelay(this.allowRelay).catch(error=>console.warn('[Direct relay]',error.message));
    }
    return true;
  }
  start() {
    if (this.localConfig) {
      this.id=crypto.randomUUID();
      this.unsubscribe=this.api.onLocalSharePreview(offer=>this.offer(offer,answer=>this.api.answerLocalSharePreview(answer)),this.ended);
      return this.api.startLocalSharePreview(this.id,this.localConfig);
    }
    this.bindSocket();
    this.unsubscribe=this.api.onNativeDirectRelayEnded?.(({id})=>{
      if(id===this.downstream?.id) this.closeDownstream(true);
    });
    this.reservation=(async()=>{
      const native = await this.api.canUseNativeDirectRelay?.().catch(()=>false);
      const canRelay = this.relayVersion===1 && native;
      if (this.closed) throw Error('观看已取消');
      if (canRelay) {
        const playout=await createDirectTrackPlayout(this.video,{
          audioEnabled:this.audioEnabled,onFailure:this.onFailure,
          onLegVideo:id=>this.presented(id,'video'),onLegAudio:id=>this.presented(id,'audio'),
          onFrame:()=>{if (!this.connected) {this.connected=true;this.onConnected?.();}},
        });
        if (this.closed) { playout.close();throw Error('观看已取消'); }
        this.playout=playout;
        this.resumeAudio=()=>playout.resumeAudio();
        this.video.addEventListener('click',this.resumeAudio);
        await Promise.race([reportDirectRoutes(this.socket),new Promise(resolve=>setTimeout(resolve,250))]);
        if (this.closed) throw Error('观看已取消');
      }
      const allowRelay=canRelay && this.allowRelay===true;
      const {id,watchId}=await this.request('direct-share-watch',{
        target:this.target,videoCodecs:native && this.hevcSupported ? ['h264','hevc','av1'] : ['h264','av1'],relayVersion:canRelay ? 1 : 0,allowRelay,shareId:this.shareId,
        confirmPlayback:true,directResume:true,
      });
      this.id=id;
      this.watchId=watchId;
      if (this.closed) this.end();
      else if (watchId) {
        this.routesTimer=setInterval(()=>void reportDirectRoutes(this.socket),ROUTE_INTERVAL);
        if ((this.allowRelay===true)!==allowRelay) {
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
      this.unbindSocket();
      this.end();
    }
    this.closeDownstream();
    this.pending?.view?.close();
    this.active?.view?.close();
    if (this.resumeAudio) this.video.removeEventListener('click',this.resumeAudio);
    this.playout?.close();
  }
}
