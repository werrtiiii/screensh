const { createDirectDecoder } = require('./direct-decoder.cjs');
const { createDirectRtp } = require('./direct-rtp-playout.cjs');

const PLAYOUT_DELAY_MS = 50;
const MAX_VIDEO_QUEUE = 8;
const MAX_VIDEO_IN_FLIGHT = 2;

function createDirectDecodedPort(port, offer, requestKeyframe, onFailure, sendTexture, openNative, readRtt) {
  const videoQueue = [];
  const videoTimes=new Map(), audioTimes=new Map();
  function remember(times,unit) {
    if (!Number.isFinite(unit.sourceUs)) return;
    times.set(Math.round(unit.time*1000),unit.sourceUs);
    if (times.size>128) times.delete(times.keys().next().value);
  }
  function sourceTime(times,key) {
    const value=times.get(key);
    times.delete(key);
    return value;
  }
  let closed = false, timer, audio, video, generation = 0, sequence = 0, formatGeneration = 0;
  let waitingForKey = true, pending = 0, pendingAudio = 0, frameFormat, codecName;
  let dropped = 0, droppedAudio = 0, queueDropped = 0, lateDropped = 0, inputDropped = 0;
  let queuePeak = 0, received = 0, decoded = 0, resets = 0;
  let decodeInputToFfmpegMs = 0, decodeTimingCount = 0;
  let portQueueDelayMs = 0, portQueueDelayCount = 0;
  let decoder = '等待首帧', lastKeyRequest = -Infinity;
  let gpuEnabled=!!sendTexture, nativeStats, bufferMs, audioBufferMs;
  const bridgeDelay = openNative ? 0 : PLAYOUT_DELAY_MS;
  const maxVideoQueue = openNative ? 3 : MAX_VIDEO_QUEUE;
  const maxVideoInFlight = openNative ? 2 : MAX_VIDEO_IN_FLIGHT;
  const nativeQueueHistory = [];
  let background=false, nextSample=0;
  function visibility(hidden) {
    if (hidden===background) return;
    background=hidden;
    nextSample=0;
    if (background) {
      clearTimeout(timer);
      clearVideoQueue();
    }
  }
  function release(frame) {
    if (frame.texture) video.releaseTexture(frame.texture.handle);
  }
  function clearVideoQueue() {
    for (const frame of videoQueue) release(frame);
    dropped += videoQueue.length;
    queueDropped += videoQueue.length;
    videoQueue.length = 0;
    nativeQueueHistory.length = 0;
  }

  function askKey() {
    const now = Date.now();
    if (now - lastKeyRequest < 250) return;
    lastKeyRequest = now;
    requestKeyframe();
  }
  function reset(request = true) {
    waitingForKey = true;
    if (!openNative) generation++;
    formatGeneration++;
    resets++;
    clearVideoQueue();
    clearTimeout(timer);
    timer = undefined;
    port.postMessage({ kind:'reset', generation:formatGeneration });
    if (request) askKey();
  }
  function deliver() {
    clearTimeout(timer);
    timer = undefined;
    if (closed || pending >= maxVideoInFlight || !videoQueue.length) return;
    const now = Date.now();
    if (openNative) {
      nativeQueueHistory.push({ ts: now, len: videoQueue.length });
      while (nativeQueueHistory.length && now - nativeQueueHistory[0].ts > 500) {
        nativeQueueHistory.shift();
      }
      const frameDropTarget = (nativeQueueHistory.length < 2 || nativeQueueHistory.some(entry => entry.len <= 1)) ? 3 : 1;
      while (videoQueue.length > frameDropTarget) {
        release(videoQueue.shift());
        dropped++;
        queueDropped++;
      }
    } else {
      while (videoQueue.length > 1 && videoQueue[1].due <= now) {
        release(videoQueue.shift());
        dropped++;
        queueDropped++;
      }
    }
    const next = videoQueue[0];
    if (next.due > now) {
      timer = setTimeout(deliver, next.due - now);
      return;
    }
    videoQueue.shift();
    if (now - next.due > PLAYOUT_DELAY_MS) { dropped++; lateDropped++; release(next); }
    else {
      pending++;
      if (Number.isFinite(next.queuedAtMs)) {
        portQueueDelayMs += Math.max(0, performance.now() - next.queuedAtMs);
        portQueueDelayCount++;
      }
      if (next.texture) sendTexture(next);
      else port.postMessage(next);
    }
    if (videoQueue.length) deliver();
  }

  function audioFrame(frame) {
    if (closed) return;
    const due = frame.timestampUs / 1000 + bridgeDelay;
    if (pendingAudio >= 32 || (!openNative && due < Date.now() - 60)) { droppedAudio++; return; }
    pendingAudio++;
    port.postMessage({ kind:'audio', ...frame, due, sourceUs:Number.isFinite(frame.sourceUs) ? frame.sourceUs : sourceTime(audioTimes,frame.timestampUs) });
  }

  const receiver = openNative ? null : createDirectRtp(offer, {
    requestKeyframe: askKey,
    emit(unit) {
      if (closed) return;
      if (unit.kind === 'audio') {
        audio ??= createDirectDecoder('opus', audioFrame, onFailure);
        if (!audio.push(unit, 0)) droppedAudio++;
        else remember(audioTimes,unit);
        return;
      }
      received++;
      if (unit.key && unit.codec) codecName = unit.codec;
      if (unit.reset && !waitingForKey) reset(false);
      if (waitingForKey && !unit.key) { dropped++; inputDropped++; askKey(); return; }
      if (!video.push(unit, generation)) {
        dropped++;
        inputDropped++;
        if (!waitingForKey) reset();
        else askKey();
        return;
      }
      remember(videoTimes,unit);
      waitingForKey = false;
    },
  });
  function videoFrame(frame) {
    if (closed) return;
    if (openNative && frame.format && Number.isFinite(frame.decodeMs)) {
      decodeInputToFfmpegMs += frame.decodeMs;
      decodeTimingCount++;
    }
    if (frame.generation !== generation || frame.texture && !gpuEnabled) { release(frame); inputDropped++; return; }
    if (!frame.format) { reset(!openNative); return; }
    decoded++;
    decoder = frame.texture ? 'FFmpeg · D3D11VA · GPU 共享纹理' : frame.flags & 1 ? 'FFmpeg · D3D11VA' : 'FFmpeg · 软件解码';
    const signature = `${frame.width}x${frame.height}`;
    if (frameFormat && frameFormat !== signature) {
      formatGeneration++;
      clearVideoQueue();
      port.postMessage({ kind:'reset', generation:formatGeneration });
    }
    frameFormat = signature;
    // Keep real frames flowing for startup, network feedback and stall detection.
    // Drop before queueing, structured clone or importing shared GPU handles.
    if (background) {
      const now=Date.now();
      if (now<nextSample) { release(frame); dropped++; return; }
      nextSample=now+500;
    }
    const due = openNative ? Date.now() : frame.timestampUs / 1000 + bridgeDelay;
    videoQueue.push({ ...frame, sourceUs:Number.isFinite(frame.sourceUs) ? frame.sourceUs : sourceTime(videoTimes,frame.timestampUs), decodedAtMs:frame.decodedAtMs || Date.now(), queuedAtMs:performance.now(), kind:'video', generation:formatGeneration, sequence:++sequence, due });
    videoQueue.sort((a,b) => a.due - b.due || a.sequence - b.sequence);
    if (videoQueue.length > maxVideoQueue) { release(videoQueue.shift()); dropped++; queueDropped++; }
    queuePeak = Math.max(queuePeak, videoQueue.length);
    deliver();
  }
  video = openNative ? openNative(frame => {
    if (frame.stats) {
      const intervalBuffer = prefix => {
        const count = frame.stats[prefix + 'Count'] - (nativeStats?.[prefix + 'Count'] ?? 0);
        const seconds = frame.stats[prefix + 'Seconds'] - (nativeStats?.[prefix + 'Seconds'] ?? 0);
        return count > 0 && seconds >= 0 ? seconds * 1000 / count : undefined;
      };
      bufferMs = intervalBuffer('videoBuffer') ?? bufferMs;
      audioBufferMs = intervalBuffer('audioBuffer') ?? audioBufferMs;
      nativeStats = frame.stats;
      publishStats();
    } else if (frame.format === 3) {
      audioFrame(frame);
    } else if (!frame.format) {
      videoFrame(frame);
    } else {
      received++;
      codecName = (frame.flags & 16) ? 'hvc1' : (frame.flags & 8) ? 'av01.0' : 'avc1';
      videoFrame(frame);
    }
  }) : createDirectDecoder(receiver.videoFormat, videoFrame, onFailure, gpuEnabled);
  function acknowledgeVideo() { pending = Math.max(0, pending-1); deliver(); }
  function publishStats() {
    if (closed) return;
    port.postMessage({
      kind:'stats', received:nativeStats?.received ?? received, decoded, dropped, droppedAudio,
      queueDropped, lateDropped, inputDropped, queuePeak,
      videoBytesReceived:nativeStats?.videoBytesReceived ?? receiver?.videoBytesReceived ?? null,
      rttMs:nativeStats?.rttMs ?? readRtt?.(),
      rttVarianceMs:nativeStats?.rttVarianceMs,
      packetsReceived:nativeStats?.packetsReceived ?? receiver?.packetsReceived,
      packetsLost:nativeStats?.packetsLost ?? receiver?.packetsLost,
      rawPacketsLost:nativeStats?.rawPacketsLost, rawPacketsExpected:nativeStats?.rawPacketsExpected,
      framesRecoveredByFec:nativeStats?.framesRecoveredByFec,
      audioPacketsReceived:nativeStats?.audioPacketsReceived, audioSamplesReceived:nativeStats?.audioSamplesReceived,
      nativeAudioFramesPlayed:nativeStats?.nativeAudioFramesPlayed, nativeAudioPeak:nativeStats?.nativeAudioPeak, nativeAudioUnderruns:nativeStats?.nativeAudioUnderruns, nativeAudioDiscardedFrames:nativeStats?.nativeAudioDiscardedFrames, nativeAudioQueuedMs:nativeStats?.nativeAudioQueuedMs, nativeAudioTargetMs:nativeStats?.nativeAudioTargetMs,
      nackCount:nativeStats?.nackCount, jitterMs:nativeStats?.jitterMs,
      webrtcFramesReceived:nativeStats?.webrtcFramesReceived,
      webrtcFramesDecoded:nativeStats?.webrtcFramesDecoded,
      webrtcFramesDropped:nativeStats?.webrtcFramesDropped,
      ffmpegFramesDecoded:nativeStats?.ffmpegFramesDecoded,
      texturePoolDrops:nativeStats?.texturePoolDrops,
      assemblySeconds:nativeStats?.assemblySeconds, assemblyCount:nativeStats?.assemblyCount,
      webrtcDecodeSeconds:nativeStats?.webrtcDecodeSeconds, webrtcDecodeCount:nativeStats?.webrtcDecodeCount,
      ffmpegDecodeSeconds:nativeStats?.ffmpegDecodeSeconds,
      videoQueueDelaySeconds:nativeStats?.videoQueueDelaySeconds,
      videoQueueDelayCount:nativeStats?.videoQueueDelayCount,
      portQueueDelayMs,
      portQueueDelayCount,
      decodeInputToFfmpegMs:decodeTimingCount ? decodeInputToFfmpegMs / decodeTimingCount : null,
      resets, decoder, codec:codecName, transport:nativeStats?.transport || (openNative ? 'libwebrtc' : 'libdatachannel'),
      senderDiag:nativeStats?.senderDiag,
      senderClock:nativeStats?.senderClock ?? receiver?.synchronized,
      videoDrops:receiver?.videoDrops, bufferMs, audioBufferMs,
    });
  }
  port.on('message', ({ data }) => {
    if (closed) return;
    if (data === 'video') acknowledgeVideo();
    else if (data === 'audio') pendingAudio = Math.max(0, pendingAudio-1);
    else if (data?.kind==='background') visibility(data.background===true);
    else if (data === 'stats') {
      if (openNative) video.stats();
      else publishStats();
    } else if (data && typeof data === 'object' && data.kind === 'volume') video.setAudioVolume?.(data.gain);
  });
  port.start();
  return {
    packet:receiver?.push,
    report:receiver?.report,
    acknowledgeVideo,
    releaseTexture:handle=>video.releaseTexture(handle),
    disableGpu() {
      if (!gpuEnabled) return;
      gpuEnabled=false;
      clearVideoQueue();
      video.releaseTexture(0n);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      receiver?.close();
      clearVideoQueue();
      video.close();
      audio?.close();
      port.close();
    },
  };
}

module.exports = { createDirectDecodedPort };
