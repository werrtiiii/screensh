export async function createDirectTrackPlayout(video, { audioEnabled, onFrame, onFailure }) {
  if (typeof MediaStreamTrackGenerator !== 'function' || typeof VideoFrame !== 'function')
    throw Error('当前 Electron 不支持直连解码帧的视频轨道');
  const track = new MediaStreamTrackGenerator({ kind:'video' });
  const writer = track.writable.getWriter();
  let clock, output, volume, callback, closed = false, timestamp = 0;
  const stats = { displayed:0, dropped:0, audio:null };
  const updateVolume = () => { if (volume) volume.gain.value = video.muted ? 0 : video.volume; };
  function close() {
    if (closed) return;
    closed = true;
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    video.removeEventListener('volumechange', updateVolume);
    if (video.srcObject === stream) video.srcObject = null;
    track.stop();
    void writer.abort().catch(() => {});
    output?.disconnect();
    void clock?.close().catch(() => {});
  }
  const stream = new MediaStream([track]);
  try {
    if (audioEnabled) {
      clock = new AudioContext({ latencyHint:'interactive', sampleRate:48000 });
      await clock.audioWorklet.addModule(new URL('./direct-playout-audio.js', import.meta.url).href);
      output = new AudioWorkletNode(clock, 'screensh-direct-playout', {
        numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[2],
      });
      volume = clock.createGain();
      output.connect(volume).connect(clock.destination);
      output.port.onmessage = ({ data }) => { stats.audio = data; };
      updateVolume();
      video.addEventListener('volumechange', updateVolume);
    }
  } catch (error) { close(); throw error; }

  function presented(_time, info) {
    if (closed) return;
    stats.displayed = info.presentedFrames;
    stats.sourceWidth = info.width;
    stats.sourceHeight = info.height;
    callback = video.requestVideoFrameCallback(presented);
    onFrame();
  }
  function canPresent(due) {
    if (closed) return false;
    if (Date.now()-due<=50 && writer.desiredSize>0) return true;
    stats.dropped++;
    return false;
  }

  return {
    start() {
      video.srcObject = stream;
      callback = video.requestVideoFrameCallback(presented);
      void video.play().catch(() => {});
      void clock?.resume().catch(() => {});
    },
    async video(unit) {
      if (!canPresent(unit.due)) return;
      const { width, height, format, flags, data, timestampUs } = unit;
      timestamp = Math.max(timestamp + 1, timestampUs);
      const frame = new VideoFrame(data, {
        format:format === 2 ? 'NV12' : 'I420', codedWidth:width, codedHeight:height, timestamp,
        colorSpace:{ matrix:flags & 4 ? 'bt709' : 'smpte170m', fullRange:!!(flags & 2) },
      });
      try { await writer.write(frame); }
      finally { frame.close(); }
    },
    async gpu(frame,due) {
      if (!canPresent(due)) return;
      timestamp=Math.max(timestamp+1,frame.timestamp);
      if (timestamp===frame.timestamp) { await writer.write(frame); return; }
      const timed=new VideoFrame(frame,{timestamp});
      try { await writer.write(timed); }
      finally { timed.close(); }
    },
    audio({ data, width:samples, height:channels, due }) {
      if (!output || closed) return;
      const left = new Float32Array(data.buffer, data.byteOffset, samples);
      const right = channels === 1 ? left : new Float32Array(data.buffer, data.byteOffset + samples*4, samples);
      output.port.postMessage({ due, left, right }, [data.buffer]);
    },
    resumeAudio() { void clock?.resume().catch(onFailure); },
    stats: () => stats,
    close,
  };
}
