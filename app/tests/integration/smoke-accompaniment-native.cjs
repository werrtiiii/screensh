// The test runner is the external player. A separate process represents the
// app tree, including the child that renders a synthetic remote voice.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { ProcessAudio } = require('../../main/process-audio.cjs');

const { app, BrowserWindow } = require('electron');
app.setPath('userData', path.resolve(__dirname, '../../.runtime-probe/music-' + process.pid));
app.on('window-all-closed', () => {});

if (process.argv.includes('--voice-host')) {
  const capture = new ProcessAudio(path.resolve(__dirname, '../../res/screensh-process-audio.exe'),
    message => process.send(message.data), reason => { throw Error(reason); });
  app.whenReady().then(async () => {
    const peer = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    await peer.loadURL('data:text/html,<title>Hidden voice output</title>');
    await peer.webContents.executeJavaScript(`window.ctx = new AudioContext({ sampleRate: 48000 });
      const tone = ctx.createOscillator(), gain = ctx.createGain();
      tone.frequency.value = 1123; gain.gain.value = 0.01;
      tone.connect(gain).connect(ctx.destination); tone.start(); ctx.resume()`, true);
    process.send('playing');
  });
  process.on('disconnect', () => app.exit());
  process.on('message', async command => {
    if (command === 'stop') { await capture.stop(); app.exit(); return; }
    await capture.startSource('__system__');
    process.send('ready');
  });
} else {
  app.whenReady().then(async () => {
    const host = spawn(process.execPath, ['--no-sandbox', __filename, '--voice-host'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true });
    const player = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    const timeout = setTimeout(() => { host.kill(); app.exit(1); }, 24000);
    const run = code => player.webContents.executeJavaScript(code, true);
    let chunks = [];
    host.on('message', data => { if (data instanceof Uint8Array) chunks.push(data); });
    async function measure() {
      await delay(350); chunks = []; await delay(1100);
      const bytes = Buffer.concat(chunks);
      function amplitude(channel, hz) {
        let x = 0, y = 0;
        for (let i = 0; i < bytes.length / 4; i++) {
          const value = bytes.readInt16LE(4 * i + channel * 2), angle = 2 * Math.PI * hz * i / 48000;
          x += Math.sin(angle) * value; y += Math.cos(angle) * value;
        }
        return 8 * Math.hypot(x, y) / (bytes.length || 1);
      }
      return [amplitude(0, 431), amplitude(1, 769), amplitude(0, 769), amplitude(1, 431), amplitude(0, 1123)];
    }
    try {
      assert.equal((await once(host, 'message'))[0], 'playing');
      const control = new ProcessAudio(path.resolve(__dirname, '../../res/screensh-process-audio.exe'),
        message => chunks.push(message.data), reason => { throw Error(reason); });
      try {
        await control.start(host.pid);
        const voice = (await measure())[4];
        console.log('Voice control', voice);
        assert.ok(voice > 10);
      } finally { await control.stop(); }
      await player.loadURL('data:text/html,<title>Hidden stereo player</title>');
      await run(`window.ctx = new AudioContext({ sampleRate: 48000 });
        const stereo = ctx.createChannelMerger(2); window.level = ctx.createGain();
        level.gain.value = 0.01; stereo.connect(level).connect(ctx.destination);
        [431, 769].forEach((hz, i) => { const tone = ctx.createOscillator(); tone.frequency.value = hz; tone.connect(stereo, 0, i); tone.start(); });
        ctx.resume()`);
      host.send('start');
      while ((await once(host, 'message'))[0] !== 'ready') {}
      const first = await measure();
      await run('level.gain.value = 0'); const muted = await measure();
      await run('level.gain.value = 0.01'); const resumed = await measure();
      console.log('Stereo, muted, resumed', first, muted, resumed);
      for (const [left, right, crossL, crossR, voice] of [first, resumed]) {
        assert.ok(left > 10 && right > 10 && Math.max(crossL, crossR, voice) < Math.min(left, right) / 10);
      }
      assert.ok(muted.every(value => value < 5));
    } catch (error) { console.error(error); process.exitCode = 1; }
    finally {
      player.destroy();
      if (host.connected) { host.send('stop'); await once(host, 'exit'); }
      clearTimeout(timeout); app.exit(process.exitCode || 0);
    }
  });
}
