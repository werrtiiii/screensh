import { createDirectTrackPlayout } from './direct-track-playout.mjs';

export class NativeDirectView {
  constructor({ id,sdp,host,video,onConnected,onFailure,onNetwork,audioEnabled=true }) {
    Object.assign(this,{id,sdp,host,video,onConnected,onFailure,onNetwork,audioEnabled});
    this.api=window.electronAPI;
  }
  async start() {
    const playout=await createDirectTrackPlayout(this.video,{
      audioEnabled:this.audioEnabled,onFailure:this.onFailure,
      onFrame:()=>{
        if(this.closed||this.startedAt)return;
        this.startedAt=Date.now();
        this.onConnected?.();
      },
    });
    if(this.closed){playout.close();throw Error('观看已取消');}
    this.playout=playout;
    this.resumeAudio=()=>playout.resumeAudio();
    this.video.addEventListener('click',this.resumeAudio);
    let generation=0;
    this.onPort=event=>{
      if(event.source===window&&event.data?.type==='screensh-native-direct-texture'){
        const data=event.data;
        if(data.id!==this.id || !(data.frame instanceof VideoFrame))return;
        if(this.closed || data.generation<generation){data.frame.close();return;}
        generation=data.generation;
        this.lastFrame=Date.now();
        void playout.gpu(data.frame,data.due).catch(error=>{
          if(!this.closed)this.onFailure(error);
        }).finally(()=>data.frame.close());
        return;
      }
      if(event.source!==window||event.data?.type!=='screensh-native-direct-port'||event.data.id!==this.id)return;
      if(this.closed||this.port){event.ports[0]?.close();return;}
      const port=this.port=event.ports[0];
      port.onmessage=async ({data})=>{
        if(this.closed)return;
        switch(data.kind){
          case 'stats': this.transportStats=data; this.reportNetwork(data); return;
          case 'reset': generation=Math.max(generation,data.generation); return;
          case 'video':
            try{
              if(data.generation===generation){
                this.lastFrame=Date.now();
                await playout.video(data);
              }
            }
            catch(error){if(!this.closed)this.onFailure(error);}
            finally{if(!this.closed)port.postMessage('video');}
            return;
          case 'audio':
            try{playout.audio(data);}
            catch(error){if(!this.closed)this.onFailure(error);}
            finally{if(!this.closed)port.postMessage('audio');}
        }
      };
    };
    window.addEventListener('message',this.onPort);
    this.unsubscribe=this.api.onNativeDirectEnded(({id,message})=>{if(id===this.id&&!this.closed)this.onFailure(Error(message));});
    const answer=await this.api.openNativeDirectWatch({id:this.id,sdp:this.sdp,host:this.host});
    if(this.closed)throw Error('观看已取消');
    playout.start();
    this.timer=setInterval(()=>{
      this.port?.postMessage('stats');
      if(this.lastFrame&&Date.now()-this.lastFrame>8000)this.onFailure(Error('低延迟画面持续停滞'));
    },1000);
    return answer;
  }
  elapsed() { return this.startedAt?(Date.now()-this.startedAt)/1000:0; }
  reportNetwork({ received, videoDrops, nativeDrops, bufferMs }) {
    if (!this.onNetwork || !this.startedAt || (!videoDrops && nativeDrops === undefined)) return;
    const sample={ at:Date.now(), received, lost:nativeDrops ?? videoDrops.incomplete+videoDrops.waitingForKey };
    const previous=this.networkSample;
    if (previous && sample.at-previous.at<1950) return;
    this.networkSample=sample;
    if (!previous) return;
    const lost=sample.lost-previous.lost, total=sample.received-previous.received+(videoDrops?lost:0);
    if (lost>=0 && total>=10)
      this.onNetwork({loss:Math.min(100,100*lost/total),rtt:null,buffer:bufferMs??null,jitter:null});
  }
  stats() {
    const output=this.playout?.stats();
    if(!output)return;
    const transport=this.transportStats;
    return {
      ...output, received:transport?.received, decoded:transport?.decoded, decoder:transport?.decoder,
      codec:transport?.codec, queuePeak:transport?.queuePeak ?? 0, resets:transport?.resets ?? 0,
      scheduledDrops:transport?.dropped ?? 0,
      transport:transport?.transport, bufferMs:transport?.bufferMs, audioBufferMs:transport?.audioBufferMs,
    };
  }
  rows() {
    const stats=this.stats();
    if(!stats)return [['状态','正在连接低延迟播放器…']];
    const now=Date.now(),previous=this.previous;
    const sample={now,displayed:stats.displayed,decoded:stats.decoded,received:stats.received};
    if(!previous||now-previous.now>=750){
      this.fps=previous?['received','decoded','displayed'].map(key=>{
        const delta=sample[key]-previous[key];
        return Number.isFinite(delta)?`${(delta*1000/(now-previous.now)).toFixed(1)} FPS`:'采样中…';
      }):null;
      this.previous=sample;
    }
    const native = this.transportStats?.transport === 'libwebrtc';
    const duration = value => Number.isFinite(value) ? `${value.toFixed(1)} ms` : '—';
    return [
      ['播放路径',native ? 'libwebrtc · FFmpeg · 视频轨道' : '原生 RTP · FFmpeg · 视频轨道'],
      ['实际解码器',stats.decoder||'等待首帧…'],
      ['视频编码',stats.codec||'等待码流…'],
      ['实际分辨率',stats.sourceWidth?`${stats.sourceWidth} × ${stats.sourceHeight}`:'等待画面…'],
      ['收到完整帧',this.fps?.[0]??'采样中…'],
      ['解码帧率',this.fps?.[1]??'采样中…'],
      ['呈现帧率',this.fps?.[2]??'采样中…'],
      ...(native ? [
        ['视频接收缓冲',duration(this.transportStats.bufferMs)],
        ['音频接收缓冲',duration(this.transportStats.audioBufferMs)],
      ] : []),
      ['视频队列峰值',`${stats.queuePeak} / 8 帧`],
      ['音频队列峰值',stats.audio?`${Math.round(stats.audio.maxQueuedMs)} ms`:'—'],
      ['音画时间轴',this.transportStats?.senderClock?'RTCP 已同步':'等待发送端时钟'],
      native ? ['接收端累计丢帧',`${this.transportStats.nativeDrops ?? '—'} 帧`] :
        ['组帧失败 / 等待关键帧',`${this.transportStats?.videoDrops?.incomplete||0} / ${this.transportStats?.videoDrops?.waitingForKey||0} 帧`],
      ['解码器重置',`${stats.resets} 次`],
      ['接收调度 / 轨道丢帧',`${stats.scheduledDrops} / ${stats.dropped} 帧`],
    ];
  }
  pictureInPicture() {
    if(document.pictureInPictureElement)return document.exitPictureInPicture();
    return this.video.requestPictureInPicture();
  }
  close() {
    if(this.closed)return;
    this.closed=true;
    clearInterval(this.timer);
    if(this.onPort)window.removeEventListener('message',this.onPort);
    if(this.resumeAudio)this.video.removeEventListener('click',this.resumeAudio);
    this.unsubscribe?.();
    this.port?.close();
    this.playout?.close();
    void this.api.closeNativeDirectWatch?.(this.id)?.catch(()=>{});
  }
}
