export async function createDirectTrackPlayout(video, { audioEnabled, onFrame, onFailure, onLegVideo=()=>{}, onLegAudio=()=>{} }) {
  if (typeof MediaStreamTrackGenerator !== 'function' || typeof VideoFrame !== 'function')
    throw Error('当前 Electron 不支持直连解码帧的视频轨道');
  const track = new MediaStreamTrackGenerator({ kind:'video' });
  const writer = track.writable.getWriter();
  let clock, output, volume, callback, closed = false, timestamp = 0;
  const stats = { displayed:0, dropped:0, audio:null, decodeToPresentMs:null };
  const frameTimes = new Map();
  const pendingAudio = [];
  const presentDelays = [];
  const tracing = globalThis.localStorage?.getItem('screenshTrace') === '1';
  const updateVolume = () => { if (volume) volume.gain.value = video.muted ? 0 : video.volume; };
  function close() {
    if (closed) return;
    closed = true;
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    video.removeEventListener('volumechange', updateVolume);
    if (video.srcObject === stream) video.srcObject = null;
    track.stop();
    void writer.abort().catch(() => {});
    pendingAudio.length = 0;
    if (output) {
      output.port.onmessage = null;
      output.disconnect();
    }
    void clock?.close().catch(() => {});
  }
  const stream = new MediaStream([track]);
  function postAudio({ data, width:samples, height:channels, due }, leg) {
    const left = new Float32Array(data.buffer, data.byteOffset, samples);
    const right = channels === 1 ? left : new Float32Array(data.buffer, data.byteOffset + samples*4, samples);
    output.port.postMessage({ due, left, right, leg }, [data.buffer]);
  }
  // WASAPI never sends PCM. Only a fallback receiver needs this worklet.
  async function openAudio() {
    try {
      clock = new AudioContext({ latencyHint:'interactive', sampleRate:48000 });
      await clock.audioWorklet.addModule(new URL('./direct-playout-audio.js', import.meta.url).href);
      if (closed) return;
      output = new AudioWorkletNode(clock, 'screensh-direct-playout', {
        numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[2],
      });
      volume = clock.createGain();
      output.connect(volume).connect(clock.destination);
      output.port.onmessage = ({ data }) => {
        if (data.playedLeg) onLegAudio(data.playedLeg);
        else stats.audio = data;
      };
      updateVolume();
      video.addEventListener('volumechange', updateVolume);
      for (const {unit,leg} of pendingAudio) postAudio(unit,leg);
      pendingAudio.length = 0;
      await clock.resume();
    } catch (error) {
      if (!closed) { close(); onFailure?.(error); }
    }
  }

  function presented(_time, info) {
    if (closed) return;
    stats.displayed = info.presentedFrames;
    stats.sourceWidth = info.width;
    stats.sourceHeight = info.height;
    const key=Math.round(info.mediaTime*1e6), frameTime=frameTimes.get(key);
    if(frameTime!==undefined){
      frameTimes.delete(key);
      if (frameTime.leg) onLegVideo(frameTime.leg);
      const presentedAtMs=performance.timeOrigin + info.presentationTime;
      const delay=presentedAtMs-frameTime.decodedAtMs;
      if(delay>=0&&delay<1000){
        presentDelays.push(delay);
        if(presentDelays.length>120)presentDelays.shift();
        stats.decodeToPresentMs=presentDelays.reduce((sum,value)=>sum+value,0)/presentDelays.length;
      }
      if(tracing)console.info(`[ScreenSh TRACE] presented frame_id=${frameTime.frameId} epoch_us=${Math.round(presentedAtMs*1000)}`);
    }
    callback = video.requestVideoFrameCallback(presented);
    onFrame();
  }
  const videoWritable=due=>!closed && Date.now()-due<=50 && writer.desiredSize>0;
  function canPresent(due) {
    if (closed) return false;
    if (videoWritable(due)) return true;
    stats.dropped++;
    return false;
  }

  return {
    canWriteVideo:videoWritable,
    start() {
      video.srcObject = stream;
      callback = video.requestVideoFrameCallback(presented);
      void video.play().catch(() => {});
      void clock?.resume().catch(() => {});
    },
    async video(unit, leg) {
      if (!canPresent(unit.due)) return;
      const { width, height, format, flags, data, timestampUs } = unit;
      timestamp = Math.max(timestamp + 1, timestampUs);
      frameTimes.set(timestamp, { decodedAtMs:Number.isFinite(unit.decodedAtMs)?unit.decodedAtMs:Date.now(), frameId:unit.timestampUs, leg });
      if(frameTimes.size>120)frameTimes.delete(frameTimes.keys().next().value);
      const frame = new VideoFrame(data, {
        format:format === 2 ? 'NV12' : 'I420', codedWidth:width, codedHeight:height, timestamp,
        colorSpace:{ matrix:flags & 4 ? 'bt709' : 'smpte170m', fullRange:!!(flags & 2) },
      });
      try { await writer.write(frame); }
      finally { frame.close(); }
    },
    async gpu(frame,due,decodedAtMs,leg) {
      if (!canPresent(due)) return;
      timestamp=Math.max(timestamp+1,frame.timestamp);
      frameTimes.set(timestamp, { decodedAtMs:Number.isFinite(decodedAtMs)?decodedAtMs:Date.now(), frameId:frame.timestamp, leg });
      if(frameTimes.size>120)frameTimes.delete(frameTimes.keys().next().value);
      if (timestamp===frame.timestamp) { await writer.write(frame); return; }
      const timed=new VideoFrame(frame,{timestamp});
      try { await writer.write(timed); }
      finally { timed.close(); }
    },
    audio(unit, leg) {
      if (!audioEnabled || closed) return;
      if (output) return postAudio(unit,leg);
      if (pendingAudio.length>=32) pendingAudio.shift();
      pendingAudio.push({unit,leg});
      if (!clock) void openAudio();
    },
    discardAudioLeg(leg) {
      for (let i=pendingAudio.length-1;i>=0;i--) {
        if (pendingAudio[i].leg===leg) pendingAudio.splice(i,1);
      }
      output?.port.postMessage({discardLeg:leg});
    },
    resumeAudio() { void clock?.resume().catch(onFailure); },
    stats: () => stats,
    close,
  };
}
