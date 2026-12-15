// Voice chain under change: three real renderers, real signaling and WebRTC.
// Checks that audio keeps flowing both ways after a microphone switch, a channel
// switch and a signaling reconnect, and that accompaniment settings (96 kbps,
// RED, stereo) reach every peer, including one that joins late.
// EasyTier is mocked as in smoke-voice-ui; smoke-no-tun covers real no-TUN routing.
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path'), os = require('os'), assert = require('assert/strict');
const { createSignalingServer } = require('../../../server/server');
app.disableHardwareAcceleration(); app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
const root = path.resolve(__dirname, '../..');
app.setPath('userData', path.join(root, '.runtime-probe', `voice-chain-${process.pid}`));
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const ip = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))?.address;
  const windows = [], addresses = new Map(), log = {};
  const { server, io } = createSignalingServer({ initialPeers: 'test.example:11010' });
  for (const [name, value] of Object.entries({ 'set-voice-timing': undefined, 'get-hardware-acceleration': false, 'lolping-get': { config: { enabled: false } },
    'lolping-sync': undefined, 'get-member-routes': { rows: [] }, 'get-tunnel-mode': 'tun', 'leave-runtime': undefined, 'stop-sharing': undefined }))
    ipcMain.handle(name, () => value);
  ipcMain.handle('ping-member', (_event, target) => ({ ip: target, rttMs: 1 }));
  ipcMain.handle('start-easytier', event => addresses.get(event.sender.id));
  const run = (w, code) => w.webContents.executeJavaScript(code, true);
  const wait = async (w, condition, what = condition) => {
    for (let i = 0; i < 150; i++) { if (await run(w, condition)) return; await new Promise(r => setTimeout(r, 100)); }
    throw new Error('Voice chain timeout: ' + what);
  };
  const connected = 'voicePCs.filter(pc => pc.connectionState === "connected")';
  // Per connected peer: packets and audio energy received during 1.2 s.
  const flow = w => run(w, `(async () => {
    const snap = async () => { const r = []; for (const pc of ${connected}) for (const s of (await pc.getStats()).values())
      if (s.type === 'inbound-rtp' && s.kind === 'audio') r.push({ pc: voicePCs.indexOf(pc), p: s.packetsReceived, e: s.totalAudioEnergy || 0 }); return r; };
    const a = await snap(); await new Promise(r => setTimeout(r, 1200)); const b = await snap();
    return b.map(x => { const y = a.find(z => z.pc === x.pc) || { p: 0, e: 0 }; return { packets: x.p - y.p, energy: +(x.e - y.e).toFixed(6) }; });
  })()`);
  async function allHear(step, members = windows) {
    const result = [];
    for (const w of members) {
      await wait(w, `${connected}.length === ${members.length - 1}`, `${step}: ${members.length - 1} connected peers`);
      const f = await flow(w); result.push(f);
      assert.equal(f.length, members.length - 1, `${step}: one inbound audio stream per peer`);
      assert.ok(f.every(x => x.packets > 60 && x.energy > 0), `${step}: audio flows from every peer ${JSON.stringify(f)}`);
    }
    log[step] = result.map(f => f.map(x => x.packets));
  }
  async function join(i) {
    const win = new BrowserWindow({ show: false, webPreferences: { partition: 'voice-chain-' + process.pid + '-' + i, preload: path.join(root, 'preload.js'), contextIsolation: true, nodeIntegration: false } });
    win.webContents.setAudioMuted(true); windows.push(win); addresses.set(win.webContents.id, '10.144.1.' + (i + 1));
    await win.loadFile(path.join(root, 'renderer/index.html'));
    await run(win, `(async () => { await import('./renderer.js');
      window.toneContext = new AudioContext(); await toneContext.resume();
      const osc = toneContext.createOscillator(), gain = toneContext.createGain(), out = toneContext.createMediaStreamDestination();
      osc.frequency.value = ${400 + 300 * i}; gain.gain.value = 0.05; osc.connect(gain).connect(out); osc.start();
      window.capturedMicrophones = []; window.captureConstraints = [];
      navigator.mediaDevices.getUserMedia = async constraints => { captureConstraints.push(constraints); const s = out.stream.clone(); capturedMicrophones.push(s); return s; };
      navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'audiooutput', deviceId: 'default', label: 'Test output' }, { kind: 'audioinput', deviceId: 'default', label: 'Test signal' }, { kind: 'audioinput', deviceId: 'alternate', label: 'Alternate signal' }];
      window.voicePCs = []; const PC = RTCPeerConnection;
      window.RTCPeerConnection = class extends PC { constructor(...args) { super(...args); voicePCs.push(this); }
        get localDescription() { const d = super.localDescription; return d && { type: d.type, sdp: d.sdp.split('${ip}').join('10.144.1.${i + 1}') }; }
        set onicecandidate(fn) { super.onicecandidate = fn && (e => { if (!e.candidate) return fn(e); const c = e.candidate.toJSON(); c.candidate = c.candidate.split('${ip}').join('10.144.1.${i + 1}'); fn({ candidate: { ...c, toJSON: () => c } }); }); }
        async setRemoteDescription(d) { return super.setRemoteDescription({ type: d.type, sdp: d.sdp.replace(/10\\.144\\.1\\.[1-9]/g, '${ip}') }); }
        async addIceCandidate(c) { return super.addIceCandidate({ ...c, candidate: c.candidate.replace(/10\\.144\\.1\\.[1-9]/g, '${ip}') }); } };
      document.querySelector('#serverUrl').value = 'http://127.0.0.1:${server.address().port}'; document.querySelector('#userName').value = 'Chain ${i}'; document.querySelector('#btnConnect').click();
    })()`);
    await wait(win, `document.querySelector('#room').classList.contains('active')`, `client ${i} joins`);
    await wait(win, `(async () => { const { state } = await import('./shared.js'); return state.serverUsers.some(u => u.name === 'Chain ${i}' && u.voiceEnabled); })()`, `client ${i} voice on`);
    return win;
  }
  const senders = `${connected}.flatMap(pc => pc.getSenders().filter(s => s.track?.kind === 'audio'))`;
  const guard = setTimeout(() => { console.error('Voice chain guard timeout', JSON.stringify(log)); app.exit(1); }, 85000);
  try {
    assert.ok(ip, 'needs an IPv4 interface');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    for (let i = 0; i < 3; i++) await join(i);
    const [a, b, c] = windows;
    await allHear('baseline');

    // 2a. Switch microphone during a call.
    await run(b, `document.querySelector('#btnSettings').click(); document.querySelector('#btnVoiceDevices').click()`);
    await wait(b, `document.querySelector('#voiceMicrophone').options.length > 1`, 'device list');
    const before = await run(b, 'capturedMicrophones.length');
    await run(b, `document.querySelector('#voiceMicrophone').value = 'alternate'; document.querySelector('#voiceMicrophone').dispatchEvent(new Event('change'))`);
    await wait(b, `capturedMicrophones.length > ${before} && !document.querySelector('#voiceMicrophone').disabled`, 'microphone switched');
    await run(b, `document.querySelector('#btnCloseSettings').click()`);
    assert.equal(await run(b, `captureConstraints.at(-1).audio.deviceId.exact`), 'alternate');
    await wait(b, `${senders}.every(s => s.track === capturedMicrophones.at(-1).getAudioTracks()[0])`, 'all peers send the new microphone track');
    assert.equal(await run(b, `capturedMicrophones.slice(0, -1).every(s => s.getTracks().every(t => t.readyState === 'ended'))`), true, 'old microphone released');
    await allHear('after microphone switch');

    // 2b. Switch channel and come back.
    const other = await run(a, `(async () => (await (await import('./signaling.js')).requestServer('create-channel', { name: 'Chain B' })).channel.id)()`);
    await run(b, `(async () => { const { switchChannel } = await import('./room.js'); await switchChannel('${other}'); })()`);
    await wait(b, `${connected}.length === 0`, 'left main channel peers');
    await wait(a, `${connected}.length === 1`, 'main channel keeps the other peer');
    await allHear('two left in main', [a, c]);
    await run(b, `(async () => { const { switchChannel } = await import('./room.js'); await switchChannel('main'); })()`);
    await allHear('after channel switch back');

    // 1. Signaling reconnect: drop the transport from the server side.
    const oldId = await run(b, `(async () => (await import('./signaling.js')).socket.id)()`);
    io.sockets.sockets.get(oldId).conn.close();
    await wait(b, `(async () => { const s = (await import('./signaling.js')).socket; return s.connected && s.id !== '${oldId}'; })()`, 'socket reconnected');
    await allHear('after reconnect');

    // 3. Accompaniment across three peers, then a late joiner.
    await run(a, `(async () => {
      const { createPCMSource } = await import('./pcm-audio.mjs'); const pcm = await createPCMSource(); let frame = 0;
      const feed = () => { const x = new Int16Array(1920); for (let i = 0; i < 960; i++, frame++) { x[i * 2] = Math.sin(frame * 700 * Math.PI * 2 / 48000) * 5000; x[i * 2 + 1] = Math.sin(frame * 1300 * Math.PI * 2 / 48000) * 5000; } pcm.feed(new Uint8Array(x.buffer)); };
      feed(); const timer = setInterval(feed, 20);
      window.music = { mix: await channelVoice.mix(pcm.stream, 1), stop: async () => { clearInterval(timer); await pcm.dispose(); } };
      await channelVoice.accompanimentState(true);
    })()`);
    await wait(a, `${senders}.length === 2 && ${senders}.every(s => s.getParameters().encodings[0].maxBitrate === 96000)`, 'accompaniment raises bitrate for both peers');
    const late = await join(3);
    await wait(a, `${connected}.length === 3 && ${senders}.every(s => s.getParameters().encodings[0].maxBitrate === 96000)`, 'late joiner gets 96 kbps');
    // outbound-rtp stats name the Opus payload inside RED, so check the negotiation:
    // RED must be the first audio payload in both descriptions and the active send codec.
    const red = await run(a, `${connected}.map(pc => { const first = d => { const pt = (d.sdp.match(/^m=audio \\S+ \\S+ (\\d+)/m) || [])[1]; return new RegExp('^a=rtpmap:' + pt + ' red/48000/2', 'mi').test(d.sdp); };
      return first(pc.localDescription) && first(pc.remoteDescription) && pc.getSenders().find(s => s.track?.kind === 'audio').getParameters().codecs[0].mimeType === 'audio/red'; })`);
    assert.deepEqual(red, [true, true, true], 'RED is negotiated toward every peer');
    assert.equal(await run(late, `${connected}.every(pc => /a=fmtp:\\d+ [^\\r\\n]*stereo=1/.test(pc.remoteDescription.sdp))`), true, 'late joiner negotiated stereo');
    await allHear('accompaniment with late joiner');
    await run(a, `(async () => { music.mix.dispose(); await channelVoice.accompanimentState(false); await music.stop(); })()`);
    await wait(a, `${senders}.every(s => s.getParameters().encodings[0].maxBitrate === 32000)`, 'bitrate returns to channel setting');
    console.log('VOICE_CHAIN', JSON.stringify(log));
    console.log('VOICE_CHAIN_OK', JSON.stringify({ microphoneSwitch: true, channelSwitch: true, reconnect: true, accompanimentAllPeers: true, lateJoiner: true, red: true, bitrateRestored: true }));
  } catch (error) { console.error(error.stack, JSON.stringify(log)); process.exitCode = 1; }
  finally { clearTimeout(guard); windows.forEach(w => w.destroy()); await new Promise(resolve => io.close(resolve)); app.exit(process.exitCode || 0); }
});
