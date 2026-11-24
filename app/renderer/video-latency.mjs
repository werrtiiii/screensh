// Bound the packet budget for screen-share audio while allowing jitter recovery.
export const liveAudioBuffer = {
  rtcAudioJitterBufferMaxPackets: 12,
  rtcAudioJitterBufferFastAccelerate: true,
  rtcAudioJitterBufferMinDelayMs: 0,
};

export function preferVideoReceiveLatency(receiver) {
  if (!['video', 'audio'].includes(receiver?.track?.kind)) return null;
  // Configure both synchronized tracks: the larger A/V target can otherwise
  // override the video preference. Zero requests no additional minimum delay.
  for (const property of ['jitterBufferTarget', 'playoutDelayHint']) {
    if (!(property in receiver)) continue;
    try { receiver[property] = 0; return property; } catch {}
  }
  return null;
}

export function watchVideoDecode(pc, onFailure, { startupMs=10000, stallMs=6000 } = {}) {
  if (typeof pc.getStats !== 'function') return () => {};
  let connectedAt, previous, lastProgress, pending = false, stopped = false;
  const stop = () => { stopped = true; clearInterval(timer); };
  const fail = message => { stop(); onFailure(Error(message)); };
  const timer = setInterval(async () => {
    if (stopped || pending) return;
    if (pc.connectionState !== 'connected') {
      connectedAt = previous = lastProgress = undefined;
      return;
    }
    connectedAt ??= Date.now();
    pending = true;
    try {
      const report = await pc.getStats();
      if (stopped) return;
      const videos = [...report.values()].filter(row => row.type === 'inbound-rtp' && row.kind === 'video');
      const video = videos.find(row => row.framesDecoded > 0);
      const time = Date.now();
      if (video) {
        // Static sources may stop sending. Report a stall when new RTP keeps
        // arriving but the decoder stops producing frames.
        if (!previous || previous.id !== video.id || previous.framesDecoded !== video.framesDecoded || video.bytesReceived <= previous.bytesReceived)
          lastProgress = time;
        if (time - lastProgress >= stallMs) fail('视频数据仍在接收但画面持续停滞，正在重新连接视频');
        previous = { id:video.id, framesDecoded:video.framesDecoded, bytesReceived:video.bytesReceived };
      } else if (time - connectedAt >= startupMs) {
        fail(videos.some(row => row.bytesReceived > 0) ? '已收到视频数据但未能解码，重新连接视频以请求关键帧' : '媒体已连接但未收到可播放的视频帧');
      }
    } catch {} finally { pending = false; }
  }, 1000);
  return stop;
}
