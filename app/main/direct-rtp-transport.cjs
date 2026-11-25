function createDirectRtpTransport({ PeerConnection, RtcpReceivingSession, cleanup }, { onPacket, onReport, onFailure, loopback } = {}) {
  const pc = new PeerConnection('ScreenSh direct', { iceServers:[], forceMediaTransport:true, disableAutoNegotiation:true,
    ...(loopback?{bindAddress:'127.0.0.1'}:{}) });
  const tracks = [];
  let closed, cancelAnswer, disconnectTimer;
  pc.onStateChange(state => {
    if (closed) return;
    clearTimeout(disconnectTimer);
    if (state === 'disconnected') {
      disconnectTimer = setTimeout(() => {
        if (!closed && pc.state() === 'disconnected') onFailure?.('原生直连媒体连接恢复超时');
      }, 5000);
    } else if (state === 'failed' || state === 'closed') onFailure?.('原生直连媒体连接已中断');
  });
  pc.onTrack(track => {
    const handler = new RtcpReceivingSession();
    tracks.push({track,handler});
    track.setMediaHandler(handler);
    const kind = track.type();
    let lastReport = 0n, nextPoll = 0;
    track.onMessage(message => {
      if (closed) return;
      const now=Date.now();
      if (onReport && now>=nextPoll) {
        nextPoll=now+100;
        const report=handler.getSyncTimestamps();
        if (report.ntpTimestamp && report.ntpTimestamp!==lastReport) {
          lastReport=report.ntpTimestamp;
          onReport(kind,report);
        }
      }
      const packet=Buffer.isBuffer(message)?message:Buffer.from(message);
      if (packet.length>=12 && packet[0]>>>6===2) onPacket?.(kind,packet,now);
    });
  });
  return {
    requestKeyframe() {
      if (!closed) tracks.find(({track})=>track.type()==='video'&&track.isOpen())?.track.requestKeyframe();
    },
    answer(offer) {
      return new Promise((resolve,reject)=>{
        const candidates=[];
        let finished=false;
        function finish(error,value) {
          if (finished) return;
          finished=true;
          clearTimeout(timer); cancelAnswer=null;
          error ? reject(error) : resolve(value);
        }
        const timer=setTimeout(()=>finish(Error('原生 ICE 候选地址收集超时')),3500);
        cancelAnswer=()=>finish(Error('观看已取消'));
        pc.onLocalCandidate((candidate,mid)=>candidates.push({candidate,mid}));
        pc.onGatheringStateChange(state=>{
          if (state!=='complete'||finished) return;
          const description=pc.localDescription()?.sdp;
          if (!description) return finish(Error('原生接收端未返回 SDP'));
          const sections=description.split('\r\nm=');
          if (!description.includes('a=candidate:')) {
            for (const [i,section] of sections.entries()) {
              const mid=section.match(/(?:^|\r\n)a=mid:([^\r\n]+)/)?.[1];
              const lines=candidates.filter(candidate=>candidate.mid===mid).map(({candidate})=>candidate.startsWith('a=')?candidate:'a='+candidate);
              if(lines.length)sections[i]=section.trimEnd()+'\r\n'+lines.join('\r\n')+'\r\n';
            }
          }
          finish(null,sections.join('\r\nm='));
        });
        try { pc.setRemoteDescription(offer,'offer'); pc.setLocalDescription('answer'); }
        catch(error){finish(error);}
      });
    },
    state:()=>pc.state(),
    rtt:()=>closed ? undefined : pc.rtt?.(),
    close() {
      if(closed)return;
      closed=true;
      clearTimeout(disconnectTimer);
      cancelAnswer?.();
      pc.close();
    },
    dispose(){this.close();cleanup();},
  };
}
module.exports={createDirectRtpTransport};
