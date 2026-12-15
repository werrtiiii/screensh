import { observeWatchVisibility } from './live-playback.mjs';
import { createDirectTrackPlayout } from './direct-track-playout.mjs';
import { sampleNativeDirectNetwork } from './native-direct-metrics.mjs';

export class NativeDirectView {
  constructor({ id,sdp,host,video,onConnected,onFailure,onNetwork,audioEnabled=true,output,relayTransport,fromRelay }) {
    Object.assign(this,{id,sdp,host,video,onConnected,onFailure,onNetwork,audioEnabled,output,relayTransport,fromRelay});
    this.api=window.electronAPI;
  }
  async start() {
    const playout=this.output ?? await createDirectTrackPlayout(this.video,{
      audioEnabled:this.audioEnabled,onFailure:this.onFailure,
      onFrame:()=>{
        if(this.closed||this.startedAt)return;
        this.startedAt=Date.now();
        this.onConnected?.();
      },
    });
    if(this.closed){if (!this.output) playout.close();throw Error('观看已取消');}
    this.playout=playout;
    const gain = () => this.audioEnabled && !this.video.muted && playout.nativeAudioActive?.() !== false ? this.video.volume : 0;
    this.syncNativeVolume = () => {
      this.port?.postMessage({ kind: 'volume', gain:gain() });
    };
    this.video.addEventListener('volumechange', this.syncNativeVolume);
    this.resumeAudio=()=>playout.resumeAudio();
    if (!this.output) this.video.addEventListener('click',this.resumeAudio);
    let generation=0;
    this.onPort=async event=>{
      if(event.source===window&&event.data?.type==='screensh-native-direct-texture'){
        const data=event.data;
        if(data.id!==this.id || !(data.frame instanceof VideoFrame))return;
        if(this.closed || data.generation<generation){data.frame.close();return;}
        generation=data.generation;
        this.lastFrame=Date.now();
        try { await playout.gpu(data.frame,data.due,data.decodedAtMs,data.sourceUs); }
        catch(error){ if(!this.closed)this.onFailure(error); }
        finally { data.frame.close(); }
        return;
      }
      if(event.source!==window||event.data?.type!=='screensh-native-direct-port'||event.data.id!==this.id)return;
      if(this.closed||this.port){event.ports[0]?.close();return;}
      const port=this.port=event.ports[0];
      this.stopVisibility=observeWatchVisibility(this.video,background=>{
        this.background=background;
        this.syncVideoDelivery();
      });
      this.syncNativeVolume();
      port.onmessage=async ({data})=>{
        if(this.closed)return;
        switch(data.kind){
          case 'stats':
            this.transportStats=data;
            this.reportNetwork(data);
            if (this.audioProbe && Number.isFinite(data.nativeAudioFramesPlayed)) {
              const probe=this.audioProbe;
              if (probe.baseline!==undefined && data.nativeAudioFramesPlayed>probe.baseline) {
                this.cancelAudioProbe();
                probe.played();
              } else {
                probe.baseline=data.nativeAudioFramesPlayed;
                clearTimeout(probe.timer);
                if (Date.now()<probe.deadline) probe.timer=setTimeout(()=>port.postMessage('stats'),50);
              }
            }
            return;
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
    const answer=await this.api.openNativeDirectWatch({id:this.id,initialGain:gain(),sdp:this.sdp,host:this.host,relayTransport:this.relayTransport,fromRelay:this.fromRelay});
    if(this.closed)throw Error('观看已取消');
    if (!this.output) playout.start();
    this.timer=setInterval(()=>{
      this.port?.postMessage('stats');
      if(this.lastFrame&&Date.now()-this.lastFrame>(this.fromRelay ? 4500 : 8000))this.onFailure(Error('低延迟画面持续停滞'));
    },1000);
    return answer;
  }
  syncVideoDelivery() {
    if (this.closed || !this.port) return;
    const background=!!this.background && !this.output?.needsTrialVideo?.();
    if (background===this.sentBackground) return;
    this.sentBackground=background;
    this.port.postMessage({kind:'background',background});
  }
  // A provisional switch expires before the next regular one-second stats tick.
  confirmNativeAudio(played) {
    if (this.closed || this.audioProbe) return;
    this.audioProbe={played,deadline:Date.now()+900};
    this.port?.postMessage('stats');
  }
  cancelAudioProbe() {
    clearTimeout(this.audioProbe?.timer);
    this.audioProbe=null;
  }
  elapsed() { return this.startedAt?(Date.now()-this.startedAt)/1000:0; }
  reportNetwork(stats) {
    const readyForFeedback=this.output ? this.lastFrame : this.startedAt;
    if (!this.onNetwork || !readyForFeedback || !Number.isFinite(stats.packetsReceived) || !Number.isFinite(stats.packetsLost)) return;
    const sample={ ...stats, at:Date.now() };
    const previous=this.networkSample;
    if (previous && sample.at-previous.at<1950) return;
    this.networkSample=sample;
    if (!previous) return;
    const feedback=sampleNativeDirectNetwork(sample,previous);
    if(feedback)this.onNetwork(feedback);
  }
  stats() {
    const output=this.playout?.stats();
    if(!output)return;
    const transport=this.transportStats;
    return {
      ...output, received:transport?.received, decoded:transport?.decoded, decoder:transport?.decoder,
      videoBytesReceived:transport?.videoBytesReceived, rttMs:transport?.rttMs, rttVarianceMs:transport?.rttVarianceMs,
      packetsReceived:transport?.packetsReceived, packetsLost:transport?.packetsLost,
      audioPacketsReceived:transport?.audioPacketsReceived, audioSamplesReceived:transport?.audioSamplesReceived,
      nativeAudioFramesPlayed:transport?.nativeAudioFramesPlayed, nativeAudioPeak:transport?.nativeAudioPeak, nativeAudioUnderruns:transport?.nativeAudioUnderruns, nativeAudioDiscardedFrames:transport?.nativeAudioDiscardedFrames, nativeAudioQueuedMs:transport?.nativeAudioQueuedMs, nativeAudioTargetMs:transport?.nativeAudioTargetMs,
      nackCount:transport?.nackCount, jitterMs:transport?.jitterMs,
      framesRecoveredByFec:transport?.framesRecoveredByFec,
      webrtcFramesReceived:transport?.webrtcFramesReceived,
      webrtcFramesDecoded:transport?.webrtcFramesDecoded,
      webrtcFramesDropped:transport?.webrtcFramesDropped,
      assemblySeconds:transport?.assemblySeconds, assemblyCount:transport?.assemblyCount,
      decodeInputToFfmpegMs:transport?.decodeInputToFfmpegMs,
      texturePoolDrops:transport?.texturePoolDrops,
      webrtcDecodeSeconds:transport?.webrtcDecodeSeconds, webrtcDecodeCount:transport?.webrtcDecodeCount,
      ffmpegDecodeSeconds:transport?.ffmpegDecodeSeconds, ffmpegFramesDecoded:transport?.ffmpegFramesDecoded,
      videoQueueDelaySeconds:transport?.videoQueueDelaySeconds, videoQueueDelayCount:transport?.videoQueueDelayCount,
      portQueueDelayMs:transport?.portQueueDelayMs, portQueueDelayCount:transport?.portQueueDelayCount,
      codec:transport?.codec, queuePeak:transport?.queuePeak ?? 0, resets:transport?.resets ?? 0,
      queueDropped:transport?.queueDropped ?? 0, lateDropped:transport?.lateDropped ?? 0,
      inputDropped:transport?.inputDropped ?? 0,
      transport:transport?.transport, bufferMs:transport?.bufferMs, audioBufferMs:transport?.audioBufferMs,
    };
  }
  rows() {
    const stats=this.stats();
    if(!stats)return [['状态','正在连接低延迟播放器…']];
    const now=Date.now(),previous=this.previous;
    const sample={
      now,
      displayed:stats.displayed,
      decoded:stats.decoded,
      received:stats.received,
      videoBytesReceived:stats.videoBytesReceived,
      webrtcFramesReceived:stats.webrtcFramesReceived,
      webrtcFramesDropped:stats.webrtcFramesDropped,
      queueDropped:stats.queueDropped,
      lateDropped:stats.lateDropped,
      dropped:stats.dropped,
      ffmpegDecodeSeconds:stats.ffmpegDecodeSeconds,
      ffmpegFramesDecoded:stats.ffmpegFramesDecoded,
      videoQueueDelaySeconds:stats.videoQueueDelaySeconds,
      videoQueueDelayCount:stats.videoQueueDelayCount,
      portQueueDelayMs:stats.portQueueDelayMs,
      portQueueDelayCount:stats.portQueueDelayCount,
    };
    const delta=(key)=>(Number.isFinite(sample[key])&&Number.isFinite(previous?.[key])&&sample[key]>=previous[key])?sample[key]-previous[key]:null;
    if(!previous||now-previous.now>=750){
      if(previous&&now>previous.now){
        const dtMs=now-previous.now;
        const fpsOf=(key)=>{const d=delta(key);return d!==null?(d*1000/dtMs):null;};
        const dNetRx=delta('webrtcFramesReceived'), dNetDrop=delta('webrtcFramesDropped');
        const netDropPct=(dNetRx!==null&&dNetDrop!==null)?((dNetRx+dNetDrop)>0?(dNetDrop*100/(dNetRx+dNetDrop)):0):null;
        const dQDrop=delta('queueDropped')??0, dLDrop=delta('lateDropped')??0, dRDrop=delta('dropped')??0;
        const dRx=delta('received');
        const jitterDrops=dQDrop+dLDrop+dRDrop;
        const jitterDropPct=dRx!==null?((dRx+jitterDrops)>0?(jitterDrops*100/(dRx+jitterDrops)):0):null;
        const dDecSec=delta('ffmpegDecodeSeconds'), dDecFrames=delta('ffmpegFramesDecoded');
        const decodeMs=(dDecSec!==null&&dDecFrames!==null&&dDecFrames>0)?(dDecSec*1000/dDecFrames):null;
        const dVqSec=delta('videoQueueDelaySeconds'), dVqCnt=delta('videoQueueDelayCount');
        const dPqMs=delta('portQueueDelayMs'), dPqCnt=delta('portQueueDelayCount');
        const vqMs=(dVqSec!==null&&dVqCnt!==null&&dVqCnt>0)?(dVqSec*1000/dVqCnt):null;
        const pqMs=(dPqMs!==null&&dPqCnt!==null&&dPqCnt>0)?(dPqMs/dPqCnt):null;
        const queueMs=(vqMs!==null||pqMs!==null)?((vqMs??0)+(pqMs??0)):null;
        const dBytes=delta('videoBytesReceived');
        const bitrateKbps=dBytes!==null?Math.round(dBytes*8/dtMs):null;
        this.metrics={
          rxFps:fpsOf('received'),
          decFps:fpsOf('decoded'),
          renFps:fpsOf('displayed'),
          bitrateKbps,
          netDropPct,
          jitterDropPct,
          decodeMs,
          queueMs,
        };
      }
      this.previous=sample;
    }
    const m=this.metrics;
    const diag=this.transportStats?.senderDiag||'';
    const fpsMatch=diag.match(/([\d.]+)fps/);
    const streamFps=fpsMatch?String(Math.round(Number(fpsMatch[1]))):(Number.isFinite(m?.renFps)?m.renFps.toFixed(1):'—');
    const rawCodec=stats.codec||'';
    const codecLabel=/^avc1/i.test(rawCodec)?'H.264 8-bit SDR':/^hvc1/i.test(rawCodec)?'HEVC 8-bit SDR':/^av01/i.test(rawCodec)?'AV1 8-bit SDR':(rawCodec||'等待码流…');
    const resText=stats.sourceWidth&&stats.sourceHeight?`${stats.sourceWidth}×${stats.sourceHeight}`:'等待画面…';
    const procMatch=diag.match(/proc=([\d.]+)\/([\d.]+)\/([\d.]+)/);
    const procText=procMatch?`${procMatch[1]} / ${procMatch[2]} / ${procMatch[3]} ms`:'—';
    const rttText=Number.isFinite(stats.rttMs)?`${stats.rttMs.toFixed(1)} ms`:'—';
    const rttVarText=Number.isFinite(stats.rttVarianceMs)?`${stats.rttVarianceMs.toFixed(1)} ms`:'—';
    const decodeMsText=Number.isFinite(m?.decodeMs)?`${m.decodeMs.toFixed(2)} ms`:'—';
    const queueMsText=Number.isFinite(m?.queueMs)?`${m.queueMs.toFixed(2)} ms`:'—';
    const renderMsText=Number.isFinite(stats.decodeToPresentMs)?`${stats.decodeToPresentMs.toFixed(2)} ms`:'—';
    return [
      ['视频流', `${resText} ${streamFps} FPS（编码：${codecLabel}）`],
      ['视频接收码率', Number.isFinite(m?.bitrateKbps)?`${m.bitrateKbps} kbps`:'—'],
      ['网络接收帧率', Number.isFinite(m?.rxFps)?`${m.rxFps.toFixed(1)} FPS`:'采样中…'],
      ['解码帧率', Number.isFinite(m?.decFps)?`${m.decFps.toFixed(1)} FPS`:'采样中…'],
      ['渲染帧率', Number.isFinite(m?.renFps)?`${m.renFps.toFixed(1)} FPS`:'采样中…'],
      ['共享者处理延迟（最小 / 最大 / 平均）', procText],
      ['网络丢帧率', Number.isFinite(m?.netDropPct)?`${m.netDropPct.toFixed(2)}%`:'—'],
      ['网络抖动丢帧率', Number.isFinite(m?.jitterDropPct)?`${m.jitterDropPct.toFixed(2)}%`:'—'],
      ['平均网络延迟', `${rttText}（抖动：${rttVarText}）`],
      ['平均解码耗时', decodeMsText],
      ['平均帧队列延迟', queueMsText],
      ['平均渲染耗时（含显示器垂直同步）', renderMsText],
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
    this.cancelAudioProbe();
    if(this.onPort)window.removeEventListener('message',this.onPort);
    if(this.resumeAudio)this.video.removeEventListener('click',this.resumeAudio);
    if(this.syncNativeVolume)this.video.removeEventListener('volumechange',this.syncNativeVolume);
    this.stopVisibility?.();
    this.unsubscribe?.();
    this.port?.close();
    if (!this.output) this.playout?.close();
    void this.api.closeNativeDirectWatch?.(this.id)?.catch(()=>{});
  }
}
