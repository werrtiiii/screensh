const MAX_VIDEO_FRAMES = 3;
const MAX_VIDEO_AGE_MS = 100;
const MAX_AUDIO_AHEAD_MS = 80;
const MAX_VIDEO_SYNC_WAIT_MS = 8;

export async function createDirectPlayout(canvas, { delayMs = 30, muted = false, onFailure, onFrame, onVideoReady } = {}) {
  const context = canvas.getContext('2d', { alpha:false });
  const audioClock = new AudioContext({ latencyHint:'interactive', sampleRate:48000 });
  let output, volume, video, audio, animation, closed, videoCodec, audioChannels, layoutKey, readyForDelta = false;
  const frames = [];
  const videoArrivals = new Map();
  const audioDeadlines = [];
  let lastRefresh;
  const stats = { decoded:0, displayed:0, dropped:0, decodeResets:0, queuePeak:0, decodeQueuePeak:0, displayWaitMs:0, audioTimestampAdjustmentMs:0, audio:null };
  const closeFrames = () => { while (frames.length) frames.pop().frame.close(); };
  function resetVideo() {
    video.reset();
    stats.decodeResets++;
    videoArrivals.clear();
    closeFrames();
    readyForDelta = false;
  }
  function close() {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(animation);
    closeFrames();
    videoArrivals.clear();
    if (video && video.state !== 'closed') video.close();
    if (audio && audio.state !== 'closed') audio.close();
    output?.disconnect();
    void audioClock.close();
  }
  const fail = error => { close(); onFailure?.(error); };
  try {
    await audioClock.audioWorklet.addModule(new URL('./direct-playout-audio.js', import.meta.url).href);
    output = new AudioWorkletNode(audioClock,'screensh-direct-playout', {
      numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[2],
    });
    volume = audioClock.createGain();
    volume.gain.value = muted ? 0 : 1;
    output.connect(volume).connect(audioClock.destination);
    output.port.onmessage = ({data}) => { stats.audio = data; };
    const resumed=audioClock.resume();
    if(audioClock.state==='running')await resumed;
    else void resumed.catch(()=>{});
    audio = new AudioDecoder({ error:fail, output:pcm => {
      try {
        // The Opus decoder can interpolate its output timestamps across a
        // packet gap. The deadline belongs to the RTP packet we gave it.
        const due = audioDeadlines.shift();
        if (due === undefined) return;
        stats.audioTimestampAdjustmentMs = Math.max(stats.audioTimestampAdjustmentMs, Math.abs(due-pcm.timestamp/1000));
        if (due-Date.now() > MAX_AUDIO_AHEAD_MS) return;
        const left = new Float32Array(pcm.numberOfFrames);
        pcm.copyTo(left, {planeIndex:0, format:'f32-planar'});
        if (pcm.numberOfChannels === 1) { output.port.postMessage({due,left,right:left},[left.buffer]); return; }
        const right = new Float32Array(pcm.numberOfFrames);
        pcm.copyTo(right, {planeIndex:1, format:'f32-planar'});
        output.port.postMessage({due,left,right},[left.buffer,right.buffer]);
      } catch (error) { fail(error); }
      finally { pcm.close(); }
    } });
    video = new VideoDecoder({ error:fail, output:frame => {
      stats.decoded++;
      const receivedAt = videoArrivals.get(frame.timestamp);
      videoArrivals.delete(frame.timestamp);
      if (closed || receivedAt === undefined || Date.now() - receivedAt > MAX_VIDEO_AGE_MS) {
        stats.dropped++; frame.close(); return;
      }
      // Keep the shared RTP clock for A/V timing, but do not hold a freshly
      // decoded frame behind the audio queue for more than part of a refresh.
      frames.push({ frame, receivedAt, due:Math.min(frame.timestamp/1000,Date.now()+MAX_VIDEO_SYNC_WAIT_MS) });
      frames.sort((a,b) => a.frame.timestamp-b.frame.timestamp);
      if (frames.length > MAX_VIDEO_FRAMES) { frames.shift().frame.close(); stats.dropped++; }
      stats.queuePeak = Math.max(stats.queuePeak,frames.length);
    } });
    video.ondequeue=()=>{if(!closed)onVideoReady?.();};
  } catch (error) { close(); throw error; }

  function draw(refresh) {
    const now = Date.now();
    const interval = lastRefresh === undefined ? 1000/60 : Math.min(refresh-lastRefresh,1000/30);
    lastRefresh = refresh;
    // Preserve one refresh of slack so frames arriving together need not
    // consume the same refresh. Skip ahead if playback is falling behind.
    while (frames.length > 1 && frames[1].due <= now && now-frames[0].due >= interval) {
      stats.dropped++;
      frames.shift().frame.close();
    }
    const selected = frames[0]?.due <= now ? frames.shift() : undefined;
    if (selected) {
      const { frame, receivedAt } = selected;
      try {
        if (now - receivedAt <= MAX_VIDEO_AGE_MS) {
          const scale=Math.min(canvas.width/frame.displayWidth,canvas.height/frame.displayHeight);
          const width=frame.displayWidth*scale,height=frame.displayHeight*scale;
          const key=`${canvas.width}:${canvas.height}:${width}:${height}`;
          if(key!==layoutKey){context.clearRect(0,0,canvas.width,canvas.height);layoutKey=key;}
          context.drawImage(frame,(canvas.width-width)/2,(canvas.height-height)/2,width,height);
          stats.sourceWidth = frame.displayWidth;
          stats.sourceHeight = frame.displayHeight;
          stats.displayed++;
          stats.displayWaitMs = Math.max(stats.displayWaitMs,now-frame.timestamp/1000);
          onFrame?.();
        } else stats.dropped++;
      } catch (error) { fail(error); return; }
      finally { frame.close(); }
    }
    animation = requestAnimationFrame(draw);
  }
  animation = requestAnimationFrame(draw);

  return {
    push(unit) {
      if (closed) return;
      const timestamp = Math.round((unit.time + delayMs)*1000);
      const age = Date.now() - timestamp/1000;
      try {
        if (unit.kind === 'audio') {
          if (age > 40 || age < -MAX_AUDIO_AHEAD_MS || audioDeadlines.length >= 4) return;
          if (audioChannels !== unit.channels) {
            audio.configure({codec:'opus', sampleRate:48000, numberOfChannels:unit.channels});
            audioChannels = unit.channels;
          }
          audioDeadlines.push(timestamp/1000);
          audio.decode(new EncodedAudioChunk({type:'key', timestamp, data:unit.data}));
          return;
        }
        if (unit.codec) videoCodec = unit.codec;
        if (unit.reset && readyForDelta) resetVideo();
        // Compressed reference frames remain necessary after their display
        // deadline. Limit decoder input and discard stale decoded frames.
        if (video.decodeQueueSize >= 4) return false;
        if (!readyForDelta) {
          if (!unit.key || !videoCodec) return;
          video.configure({codec:videoCodec, optimizeForLatency:true, hardwareAcceleration:'prefer-hardware'});
          stats.codec=videoCodec;
          readyForDelta = true;
        }
        if(videoArrivals.size>=32)videoArrivals.delete(videoArrivals.keys().next().value);
        videoArrivals.set(timestamp,unit.receivedAt);
        video.decode(new EncodedVideoChunk({type:unit.key?'key':'delta', timestamp, data:unit.data}));
        stats.decodeQueuePeak = Math.max(stats.decodeQueuePeak,video.decodeQueueSize);
      } catch (error) { fail(error); }
    },
    stats: () => stats,
    setVolume: gain=>{ volume.gain.value=gain; },
    resumeAudio: ()=>audioClock.resume(),
    close,
  };
}
