// Verifies that channel voice really carries stereo accompaniment over WebRTC.
// Left 431 Hz, right 769 Hz go through Opus with the app's SDP and bitrate helpers.
// A control run without the stereo SDP must collapse both tones into both channels.
const { app, BrowserWindow } = require('electron');
const path = require('path'), assert = require('assert/strict');
const root = path.resolve(__dirname, '../..');
app.setPath('userData', path.join(root, '.runtime-probe', 'voice-stereo-' + process.pid));
app.on('window-all-closed', () => {});

const page = (stereo, late = false) => `(async () => {
  const { allowOpusStereo, setVoiceBitrate, preferVoiceRed } = await import('./voice-encoding.mjs');
  const { preferVoicePacketTime } = await import('./voice-latency.mjs');
  const sdp = d => (${stereo} ? { type: d.type, sdp: preferVoicePacketTime(allowOpusStereo(d.sdp)) } : d);
  const send = new AudioContext({ sampleRate: 48000 }); await send.resume();
  const merger = send.createChannelMerger(2), out = send.createMediaStreamDestination();
  out.channelCount = ${late} ? 1 : 2; out.channelCountMode = 'explicit'; merger.connect(out);
  [431, 769].forEach((hz, i) => { const o = send.createOscillator(), g = send.createGain(); o.frequency.value = hz; g.gain.value = 0.3; o.connect(g).connect(merger, 0, i); o.start(); });
  const a = new RTCPeerConnection(), b = new RTCPeerConnection();
  a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate);
  const track = new Promise(r => { b.ontrack = e => r(e.streams[0] || new MediaStream([e.track])); });
  a.addTrack(out.stream.getAudioTracks()[0], out.stream);
  preferVoiceRed(a);
  const offer = sdp(await a.createOffer()); await a.setLocalDescription(offer); await b.setRemoteDescription(offer);
  // Model an old peer that can only answer with plain Opus in the mono run.
  if (!${stereo}) b.getTransceivers()[0].setCodecPreferences(
    RTCRtpReceiver.getCapabilities('audio').codecs.filter(c => c.mimeType === 'audio/opus'));
  const answer = sdp(await b.createAnswer()); await b.setLocalDescription(answer); await a.setRemoteDescription(answer);
  const stream = await track;
  // The app creates the mixer before it marks accompaniment active.
  if (${late}) out.channelCount = 2;
  const sink = new Audio(); sink.muted = true; sink.srcObject = stream; await sink.play();
  ${stereo} && await setVoiceBitrate(a, 96);
  const recv = new AudioContext({ sampleRate: 48000 }); await recv.resume();
  const split = recv.createChannelSplitter(2); recv.createMediaStreamSource(stream).connect(split);
  const analysers = [0, 1].map(i => { const n = recv.createAnalyser(); n.fftSize = 8192; split.connect(n, i); return n; });
  await new Promise(r => setTimeout(r, 4000));
  const level = (n, hz) => { const bins = new Float32Array(n.frequencyBinCount); n.getFloatFrequencyData(bins); const i = Math.round(hz / (24000 / bins.length)); return Math.max(bins[i - 1], bins[i], bins[i + 1]); };
  const stats = []; (await b.getStats()).forEach(s => { if (s.type === 'codec' && /opus/i.test(s.mimeType)) stats.push(s.sdpFmtpLine); });
  const result = { leftLow: level(analysers[0], 431), leftHigh: level(analysers[0], 769), rightLow: level(analysers[1], 431), rightHigh: level(analysers[1], 769),
    preferred: a.getSenders()[0].getParameters().codecs[0].mimeType, maxBitrate: a.getSenders()[0].getParameters().encodings?.[0]?.maxBitrate ?? null, fmtp: stats[0] || '' };
  a.close(); b.close(); send.close(); recv.close();
  return result;
})()`;

app.whenReady().then(async () => {
  let code = 0;
  try {
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' } });
    win.webContents.setAudioMuted(true);
    await win.loadFile(path.join(root, 'renderer/index.html'));
    const stereo = await win.webContents.executeJavaScript(page(true), true);
    const mono = await win.webContents.executeJavaScript(page(false), true);
    const late = await win.webContents.executeJavaScript(page(true, true), true);
    console.log('LATE_SWITCH', JSON.stringify(late));
    console.log('STEREO', JSON.stringify(stereo));
    console.log('MONO_CONTROL', JSON.stringify(mono));
    // Each tone must stay at least 20 dB louder in its own channel than in the other one.
    assert.ok(stereo.leftLow - stereo.rightLow > 20 && stereo.rightHigh - stereo.leftHigh > 20, 'stereo channels are separated');
    assert.ok(late.leftLow - late.rightLow > 20 && late.rightHigh - late.leftHigh > 20, 'switching a live mono mixer to stereo takes effect');
    assert.equal(mono.preferred, 'audio/opus');
    assert.equal(stereo.preferred, 'audio/red');
    assert.equal(stereo.maxBitrate, 96000);
    assert.match(stereo.fmtp, /stereo=1/);
    assert.ok(Math.abs(mono.leftLow - mono.rightLow) < 6 && Math.abs(mono.leftHigh - mono.rightHigh) < 6, 'control run without stereo SDP is mono');
    console.log('VOICE_STEREO_OK');
  } catch (error) { console.error(error); code = 1; }
  app.exit(code);
});
