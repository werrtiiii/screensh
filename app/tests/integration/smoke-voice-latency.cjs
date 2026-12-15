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
require('../../main/realtime-policy.cjs').configureRealtimeScheduling(app.commandLine);
const PHASE_MS = Number(process.env.SCREENSH_VOICE_PHASE_MS) || 6000;
const JITTER_MS = Number(process.env.SCREENSH_VOICE_JITTER_MS) || 120;

const measure = (label, pcOptions) => `(async () => { try {
  const { preferVoicePacketTime, preferVoiceReceiveLatency } = await import('../../renderer/voice-latency.mjs');
  const { liveAudioBuffer } = await import('../../renderer/video-latency.mjs');
  const options = ${pcOptions};
  const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 }); await ctx.resume();
  const worklet = 'registerProcessor("click-detector", class extends AudioWorkletProcessor { constructor(){super();this.armed=true;} process(inputs){ const x=inputs[0][0]; if(!x) return true; let peak=0; for(const v of x) peak=Math.max(peak,Math.abs(v)); if(this.armed&&peak>0.05){this.port.postMessage(currentFrame/sampleRate);this.armed=false;} else if(!this.armed&&peak<0.005) this.armed=true; return true; } });';
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' })));
  const out = ctx.createMediaStreamDestination(); out.channelCount = 1;
  const a = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', encodedInsertableStreams: true, ...options });
  const b = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', encodedInsertableStreams: true, ...options });
  a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate);
  const sender = a.addTrack(out.stream.getAudioTracks()[0], out.stream);
  // Simulated network jitter: hold each encoded packet for a random delay.
  let jitterMs = 0; const { readable, writable } = sender.createEncodedStreams(); const writer = writable.getWriter();
  readable.pipeTo(new WritableStream({ write(frame) { const d = jitterMs ? Math.random() * jitterMs : 0; if (d) setTimeout(() => writer.write(frame), d); else writer.write(frame); } }));
  const track = new Promise(r => { b.ontrack = e => { preferVoiceReceiveLatency(e.receiver); const s = e.receiver.createEncodedStreams(); s.readable.pipeTo(s.writable); r(e.streams[0]); }; });
  const desc = d => ({ type: d.type, sdp: preferVoicePacketTime(d.sdp) });
  const offer = desc(await a.createOffer()); await a.setLocalDescription(offer); await b.setRemoteDescription(offer);
  const answer = desc(await b.createAnswer()); await b.setLocalDescription(answer); await a.setRemoteDescription(answer);
  const stream = await track; const sink = new Audio(); sink.muted = true; sink.srcObject = stream; await sink.play();
  const detector = new AudioWorkletNode(ctx, 'click-detector'); ctx.createMediaStreamSource(stream).connect(detector);
  const sent = [], got = []; detector.port.onmessage = e => got.push(e.data);
  const click = when => { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = 1000; g.gain.value = 0.5; o.connect(g).connect(out); o.start(when); o.stop(when + 0.02); sent.push(when); };
  const phase = async ms => { const start = ctx.currentTime + 0.1; const n = Math.floor(ms / 250); for (let i = 0; i < n; i++) click(start + i * 0.25); await new Promise(r => setTimeout(r, ms + 400)); return [start, start + n * 0.25]; };
  await new Promise(r => setTimeout(r, 1500)); // let the jitter buffer settle
  const steady = await phase(${PHASE_MS}); jitterMs = ${JITTER_MS};
  const jitter = await phase(${PHASE_MS}); jitterMs = 0;
  const recovery = await phase(${PHASE_MS * 2});
  // Pair each sent click with the first detection inside its 250 ms slot.
  const lat = ([from, to]) => sent.filter(t => t >= from && t < to).map(t => got.find(g => g > t && g < t + 0.6)).map((g, i, arr) => g === undefined ? null : g).map((g, i) => g === null ? null : (g - sent.filter(t => t >= from && t < to)[i]) * 1000).filter(v => v !== null);
  const sum = xs => { const s = [...xs].sort((x, y) => x - y); return { n: s.length, median: +s[Math.floor(s.length / 2)]?.toFixed(1), p95: +s[Math.floor(s.length * 0.95)]?.toFixed(1) }; };
  const rec = lat(recovery), half = Math.floor(rec.length / 2);
  let jb = {}; (await b.getStats()).forEach(s => { if (s.type === 'inbound-rtp' && s.kind === 'audio') jb = { avgJitterBufferMs: +(1000 * s.jitterBufferDelay / s.jitterBufferEmittedCount).toFixed(1), concealed: s.concealedSamples }; });
  const result = { label: ${JSON.stringify(label)}, steady: sum(lat(steady)), jitter: sum(lat(jitter)), recoveryFirstHalf: sum(rec.slice(0, half)), recoverySecondHalf: sum(rec.slice(half)),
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
    const [before, after] = await Promise.all([
      win.webContents.executeJavaScript(measure('without buffer cap', '{}'), true),
      win.webContents.executeJavaScript(measure('with liveAudioBuffer', 'liveAudioBuffer'), true),
    ]);
    for (const r of [before, after]) console.log('VOICE_LATENCY', JSON.stringify(r));
    if (before.error || after.error) throw Error(before.error || after.error);
    assert.ok(after.steady.n > 10 && after.recoverySecondHalf.n > 5, 'clicks were detected');
    console.log('VOICE_LATENCY_OK');
  } catch (error) { console.error(error); code = 1; }
  app.exit(code);
});
