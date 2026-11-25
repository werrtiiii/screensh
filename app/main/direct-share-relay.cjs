const { randomInt, randomUUID } = require('node:crypto');
const { directRtpTracks } = require('./direct-rtp-playout.cjs');

function createDirectRelay(rtc, upstream, { loopback, requestKeyframe, onFailure }) {
  const tracks = directRtpTracks(upstream);
  const pc = new rtc.PeerConnection('ScreenSh peer relay', {
    iceServers:[], forceMediaTransport:true, disableAutoNegotiation:true,
    ...(loopback ? { bindAddress:'127.0.0.1' } : {}),
  });
  const cname=randomUUID();
  let closed=false, cancelOffer, lastKey=0;
  function askKey() {
    if (Date.now()-lastKey<300) return;
    lastKey=Date.now();
    requestKeyframe();
  }
  function close() {
    if (closed) return;
    closed=true;
    cancelOffer?.();
    pc.close();
  }
  function fail(message) {
    if (closed) return;
    close();
    onFailure(message);
  }
  pc.onStateChange(state=>{
    if (['disconnected','failed','closed'].includes(state)) fail('分流媒体连接已中断');
  });
  try {
    for (const [kind,config] of Object.entries(tracks)) {
      const video=kind==='video';
      const description=video ? new rtc.Video('0','SendOnly') : new rtc.Audio('1','SendOnly');
      if (!video) description.addOpusCodec(config.pt);
      else if (config.format==='H264') description.addH264Codec(config.pt,...(config.profile ? [config.profile] : []));
      else description.addAV1Codec(config.pt);
      config.ssrc=randomInt(1,2**32);
      description.addSSRC(config.ssrc,cname,cname,kind);
      config.track=pc.addTrack(description);
      config.track.setMediaHandler(new rtc.RtcpNackResponder(512));
      config.track.onError(fail);
      config.track.onOpen(()=>{ if (video) askKey(); });
      config.track.onMessage(packet=>{
        if (video && packet.length>=12 && packet[1]===206 && [1,4].includes(packet[0]&31)) askKey();
      });
      config.packets=0;
      config.octets=0;
    }
  } catch (error) { close(); throw error; }
  function report(kind, value, force=false) {
    const config=tracks[kind];
    if (!config || closed) return;
    config.report=value;
    if (!config.track.isOpen() || (!force && config.ntp===value.ntpTimestamp)) return;
    const packet=Buffer.alloc(28);
    packet[0]=128; packet[1]=200; packet.writeUInt16BE(6,2);
    packet.writeUInt32BE(config.ssrc,4);
    packet.writeBigUInt64BE(value.ntpTimestamp,8);
    packet.writeUInt32BE(value.rtpTimestamp,16);
    packet.writeUInt32BE(config.packets>>>0,20);
    packet.writeUInt32BE(config.octets>>>0,24);
    if (config.track.sendMessageBinary(packet)) config.ntp=value.ntpTimestamp;
  }
  return {
    offer() {
      return new Promise((resolve,reject)=>{
        function finish(error,sdp) {
          if (!cancelOffer) return;
          cancelOffer=null;
          clearTimeout(timer);
          error ? reject(error) : resolve(sdp);
        }
        const timer=setTimeout(()=>finish(Error('分流 ICE 地址收集超时')),3500);
        cancelOffer=()=>finish(Error('分流已取消'));
        pc.onGatheringStateChange(state=>{
          if (state!=='complete') return;
          const sdp=pc.localDescription()?.sdp;
          finish(sdp ? null : Error('没有分流媒体描述'),sdp);
        });
        try { pc.setLocalDescription('offer'); }
        catch (error) { finish(error); }
      });
    },
    answer(sdp) { if (!closed) pc.setRemoteDescription(sdp,'answer'); },
    report,
    packet(kind, packet) {
      const config=tracks[kind];
      if (closed || !config?.track.isOpen() || (packet[1]&127)!==config.pt) return;
      if (config.track.bufferedAmount?.()>256*1024) { fail('分流发送持续积压'); return; }
      const offset=12+4*(packet[0]&15);
      const payloadOffset=packet[0]&16 ? offset+4+4*(packet.length>=offset+4 ? packet.readUInt16BE(offset+2) : packet.length) : offset;
      if (payloadOffset>=packet.length) return;
      let forwarded;
      if (packet[0]&16) {
        // Extension identifiers belong to the upstream SDP, not this connection.
        forwarded=Buffer.allocUnsafe(offset+packet.length-payloadOffset);
        packet.copy(forwarded,0,0,offset);
        packet.copy(forwarded,offset,payloadOffset);
        forwarded[0]&=~16;
      } else forwarded=Buffer.from(packet);
      forwarded.writeUInt32BE(config.ssrc,8);
      if (config.report && config.ntp===undefined) report(kind,config.report,true);
      if (config.track.sendMessageBinary(forwarded)) {
        config.packets++;
        config.octets+=packet.length-payloadOffset;
      }
    },
    close,
  };
}
module.exports={createDirectRelay};
