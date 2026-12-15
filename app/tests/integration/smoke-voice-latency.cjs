// Measures channel-voice latency from the sender's audio graph to the receiver's
// decoded audio, using the app's SDP and receive-latency helpers. One AudioContext
// schedules 1 kHz clicks and detects them after WebRTC, so both ends share a clock.
// Phases: steady, network jitter (encoded frames delayed 0-SCREENSH_VOICE_JITTER_MS, default 120 ms), then recovery.
// Device capture and speaker buffers are outside this path; outputLatency is reported.
const { app, BrowserWindow } = require('electron');
const path = require('path'), assert = require('assert/strict');
const root = path.resolve(__dirname, '../..');
app.setPath('userData', path.join(root, '.runtime-probe', 'voice-latency-' + process.pid));
app.on('window-all-closed', () => {});
// NetEQ trials are process-wide. Run once with SCREENSH_VOICE_BASELINE=1
// and once without it. Both use the existing liveAudioBuffer and 10 ms ptime.
const baseline = process.env.SCREENSH_VOICE_BASELINE === '1';
require('../../main/realtime-policy.cjs').configureRealtimeScheduling(app.commandLine, { adaptiveAudio: !baseline });
const PHASE_MS = Number(process.env.SCREENSH_VOICE_PHASE_MS) || 6000;
const JITTER_MS = Number(process.env.SCREENSH_VOICE_JITTER_MS) || 120;

const measure = (lossPercent) => `(async () => { try {
  const { preferVoicePacketTime, preferVoiceReceiveLatency } = await import('../../renderer/voice-latency.mjs');
  const { liveAudioBuffer } = await import('../../renderer/video-latency.mjs');
  const { allowOpusStereo, preferVoiceRed, setVoiceBitrate } = await import('../../renderer/voice-encoding.mjs');
  const options = liveAudioBuffer;
  const loss = ${lossPercent};
  let seed = 12345;
  const random = () => (seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296;
  const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 }); await ctx.resume();
  const worklet = 'registerProcessor("click-detector", class extends AudioWorkletProcessor { constructor(){super();this.armed=true;} process(inputs){ const x=inputs[0][0]; if(!x) return true; let peak=0; for(const v of x) peak=Math.max(peak,Math.abs(v)); if(this.armed&&peak>0.05){this.port.postMessage(currentFrame/sampleRate);this.armed=false;} else if(!this.armed&&peak<0.005) this.armed=true; return true; } });';
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' })));
  const out = ctx.createMediaStreamDestination(); out.channelCount = 1;
  const a = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', encodedInsertableStreams: true, ...options });
  const b = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', encodedInsertableStreams: true, ...options });
  a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate);
  const sender = a.addTrack(out.stream.getAudioTracks()[0], out.stream);
  if (!${baseline}) preferVoiceRed(a);
  let dropping = false, packets = 0, dropped = 0, redundant = 0, bytes = 0;
  // Simulated network jitter: hold each encoded packet for a random delay.
  let jitterMs = 0; const { readable, writable } = sender.createEncodedStreams(); const writer = writable.getWriter();
  readable.pipeTo(new WritableStream({ write(frame) {
    // Drop whole RFC 2198 packets, after the encoder added the previous frame.
    if (dropping) {
      packets++;
      bytes += frame.data.byteLength;
      if (frame.getMetadata().payloadType === redPt && (new Uint8Array(frame.data)[0] & 128)) redundant++;
      if (random() * 100 < loss) { dropped++; return; }
    }
    if (jitterMs) setTimeout(() => writer.write(frame), random() * jitterMs);
    else writer.write(frame);
  } }));
  const track = new Promise(r => { b.ontrack = e => { preferVoiceReceiveLatency(e.receiver); const s = e.receiver.createEncodedStreams(); s.readable.pipeTo(s.writable); r(e.streams[0]); }; });
  const desc = d => ({ type: d.type, sdp: preferVoicePacketTime(allowOpusStereo(d.sdp)) });
  const offer = desc(await a.createOffer()); await a.setLocalDescription(offer); await b.setRemoteDescription(offer);
  const answer = desc(await b.createAnswer()); await b.setLocalDescription(answer); await a.setRemoteDescription(answer);
  await setVoiceBitrate(a, 32);
  const redPt = sender.getParameters().codecs.find(c => c.mimeType === 'audio/red')?.payloadType;
  const stream = await track; const sink = new Audio(); sink.muted = true; sink.srcObject = stream; await sink.play();
  if (loss) {
    // Continuous tone keeps silent concealment from dominating the proxy.
    const tone = ctx.createOscillator(); tone.connect(out); tone.start();
    const stats = async () => [...(await b.getStats()).values()].find(s => s.type === 'inbound-rtp' && s.kind === 'audio');
    await new Promise(r => setTimeout(r, 1500));
    const start = await stats();
    dropping = true;
    await new Promise(r => setTimeout(r, ${PHASE_MS * 3}));
    dropping = false;
    const end = await stats();
    const samples = end.totalSamplesReceived - start.totalSamplesReceived;
    const concealed = end.concealedSamples - start.concealedSamples;
    a.close(); b.close(); ctx.close();
    return { loss, packets, dropped, redundant, payloadKbps: Math.round(8 * bytes / (end.timestamp - start.timestamp)),
      concealedPct: +(100 * concealed / samples).toFixed(2) };
  }
  const detector = new AudioWorkletNode(ctx, 'click-detector'); ctx.createMediaStreamSource(stream).connect(detector);
  const sent = [], got = []; detector.port.onmessage = e => got.push(e.data);
  const click = when => { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = 1000; g.gain.value = 0.5; o.connect(g).connect(out); o.start(when); o.stop(when + 0.02); sent.push(when); };
  const phase = async ms => { const start = ctx.currentTime + 0.1; const n = Math.floor(ms / 250); for (let i = 0; i < n; i++) click(start + i * 0.25); await new Promise(r => setTimeout(r, ms + 400)); return [start, start + n * 0.25]; };
  await new Promise(r => setTimeout(r, 1500)); // let the jitter buffer settle
  const steady = await phase(${PHASE_MS}); jitterMs = ${JITTER_MS};
  const jitter = await phase(${PHASE_MS}); jitterMs = 0;
  const recovery = await phase(${PHASE_MS * 2});
  // Pair each sent click with the first detection inside its 250 ms slot.
  const lat = ([from, to]) => sent.filter(t => t >= from && t < to).map(t => {
    const arrival = got.find(g => g > t && g < t + 0.25);
    return arrival === undefined ? null : (arrival - t) * 1000;
  });
  const sum = xs => {
    const s = xs.filter(x => x !== null).sort((x, y) => x - y);
    return { n: s.length, median: +s[Math.floor(s.length / 2)]?.toFixed(1), p95: +s[Math.floor(s.length * 0.95)]?.toFixed(1) };
  };
  const normal = sum(lat(steady));
  const rec = lat(recovery), half = Math.floor(rec.length / 2);
  // First click within 30 ms of steady that stays there through the end (>=1 s).
  const recovered = rec.findIndex((_, i) => i + 4 <= rec.length &&
    rec.slice(i).every(v => v !== null && v <= normal.median + 30));
  let jb = {}; (await b.getStats()).forEach(s => { if (s.type === 'inbound-rtp' && s.kind === 'audio') jb = { avgJitterBufferMs: +(1000 * s.jitterBufferDelay / s.jitterBufferEmittedCount).toFixed(1), concealed: s.concealedSamples }; });
  const result = { baseline: ${baseline}, recoveredMs: recovered < 0 ? null : 100 + recovered * 250, steady: normal, jitter: sum(lat(jitter)), recoveryFirstHalf: sum(rec.slice(0, half)), recoverySecondHalf: sum(rec.slice(half)),
    outputLatencyMs: +((ctx.outputLatency + ctx.baseLatency) * 1000).toFixed(1), ...jb };
  a.close(); b.close(); ctx.close();
  return result;
} catch (e) { return { error: String(e && (e.stack || e.message) || e) }; } })()`;

app.whenReady().then(async () => {
  let code = 0;
  try {
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' } });
    win.webContents.setAudioMuted(true);
    await win.loadFile(path.join(__dirname, 'smoke-player.html'));
    const [latency, ...losses] = await Promise.all([0, 5, 10].map(percent =>
      win.webContents.executeJavaScript(measure(percent), true)));
    for (const r of [latency, ...losses]) {
      console.log('VOICE_LATENCY', JSON.stringify(r));
      if (r.error) throw Error(r.error);
    }
    assert.ok(latency.steady.n > 10 && latency.recoverySecondHalf.n > 5, 'clicks were detected');
    for (const r of losses) {
      assert.ok(r.dropped > 0 && Number.isFinite(r.concealedPct));
      if (!baseline) assert.ok(r.redundant > r.packets / 2, 'RED carries redundant payloads');
    }
    console.log('VOICE_LATENCY_OK');
  } catch (error) { console.error(error); code = 1; }
  app.exit(code);
});
