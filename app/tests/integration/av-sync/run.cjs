// 直连观看（原生接收）音画同步偏差测量脚本。
// 进程树彻底隔离：独立 source Electron 进程、screensh-direct-publisher.exe、UDP 代理、独立 viewer Electron 进程。
// 用法：
//   node tests/integration/av-sync/run.cjs --mode calibrate
//   node tests/integration/av-sync/run.cjs --mode step-up --delay-ms 15
//   node tests/integration/av-sync/run.cjs --mode shrink-80 --delay-ms 15
//   node tests/integration/av-sync/run.cjs --mode shrink-50 --delay-ms 15
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { encode, decoder } = require('../weak-network/wire.cjs');

const appDir = path.resolve(__dirname, '../../..');
const WIDTH = 1920;
const HEIGHT = 1080;
const HARD_GUARD_MS = 27000;

const { values: options } = parseArgs({
  options: {
    mode: { type: 'string', default: 'step-up' },
    'delay-ms': { type: 'string' },
    'audio-lead-ms': { type: 'string', default: '0' },
    encoder: { type: 'string', default: 'nvenc' },
    bitrate: { type: 'string' },
    'pulse-amp': { type: 'string', default: '0.15' },
    volume: { type: 'string', default: '0.05' },
    out: { type: 'string' },
  },
});

const mode = options.mode;
if (!['calibrate', 'step-up', 'shrink-80', 'shrink-50'].includes(mode)) {
  throw Error('未知 mode: ' + mode);
}
const delayMs = options['delay-ms'] !== undefined
  ? Number(options['delay-ms'])
  : (mode === 'calibrate' ? 0 : 15);
const audioLeadMs = Number(options['audio-lead-ms']);
const pulseAmp = Number(options['pulse-amp']);
const volume = Number(options.volume);
const isCalibrate = mode === 'calibrate';

const cleanup = [];
function track(fn) {
  cleanup.push(fn);
}
async function cleanAll() {
  for (const fn of [...cleanup].reverse()) {
    try { await fn(); } catch {}
  }
  cleanup.length = 0;
}
async function endProcess(child, ask) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = once(child, 'exit');
  try { ask?.(); } catch {}
  await Promise.race([exited, sleep(450)]);
  if (child.exitCode === null && !child.signalCode) {
    try { child.kill(); } catch {}
    await Promise.race([exited, sleep(200)]);
  }
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function p95(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
}
const round1 = v => (v === null || v === undefined || !Number.isFinite(v)) ? null : Number(v.toFixed(1));
function summarizeArray(values) {
  if (!values.length) return { n: 0, median: null, p95: null, min: null, max: null };
  return {
    n: values.length,
    median: round1(median(values)),
    p95: round1(p95(values)),
    min: round1(Math.min(...values)),
    max: round1(Math.max(...values)),
  };
}

const candidateRe = /^a=candidate:udpfec 1 udp \d+ \S+ (\d+) typ host\r?\n/gm;
function redirectSdp(sdp, host, port) {
  const matches = [...sdp.matchAll(candidateRe)];
  if (!matches.length) throw Error('SDP 缺少 udpfec candidate');
  return {
    port: Number(matches[0][1]),
    sdp: sdp.replace(candidateRe, '') + `a=candidate:udpfec 1 udp 2122260223 ${host} ${port} typ host\r\n`,
  };
}

async function startProxy({ publisherHost, delay }) {
  const child = fork(path.join(__dirname, 'proxy.cjs'), { serialization: 'advanced' });
  const pending = new Map();
  let next = 0;
  child.on('message', ({ id, value, error }) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    error ? entry.reject(Error(error)) : entry.resolve(value);
  });
  child.on('exit', () => {
    for (const entry of pending.values()) entry.reject(Error('代理进程已退出'));
    pending.clear();
  });
  track(() => endProcess(child, () => child.connected && child.disconnect()));
  const call = (method, args) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    child.send({ id, method, args });
  });
  const ports = await call('open', { publisherHost, delayMs: delay });
  return {
    ports,
    connect: info => call('connect', info),
    dropAudio: durationMs => call('dropAudio', { durationMs }),
    report: () => call('report'),
  };
}

async function startSource(store) {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = {
    ...process.env,
    AV_SYNC_PORT: String(server.address().port),
    AV_SYNC_PROFILE: path.join(store, 'source-profile'),
    AV_SYNC_PULSE_AMP: String(pulseAmp),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), ['--no-sandbox', path.join(__dirname, 'source-main.cjs')], {
    env,
    stdio: 'ignore',
  });
  const pending = new Map();
  let socket = null;
  let next = 0;
  track(async () => {
    await endProcess(child, () => socket && !socket.destroyed && socket.write(encode({ type: 'close' })));
    server.close();
  });

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('合成源 Electron 启动超时')), 15000);
    child.once('exit', code => {
      clearTimeout(timer);
      const err = Error(`合成源 Electron 退出 (${code})`);
      reject(err);
      for (const p of pending.values()) p.reject(err);
    });
    server.once('connection', conn => {
      socket = conn;
      socket.on('error', () => {});
      socket.on('data', decoder(msg => {
        if (msg.ready) {
          clearTimeout(timer);
          resolve(msg);
          return;
        }
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          entry.resolve(msg);
        }
      }));
    });
  });

  assert.equal(info.width, WIDTH, '源窗口宽度必须为 1920');
  assert.equal(info.height, HEIGHT, '源窗口高度必须为 1080');
  assert.equal(info.dpr, 1, '源窗口 DPR 必须为 1');

  const call = message => new Promise((resolve, reject) => {
    if (!socket || socket.destroyed) return reject(Error('合成源连接已关闭'));
    const id = ++next;
    pending.set(id, { resolve, reject });
    socket.write(encode({ ...message, id }));
  });

  return {
    hwnd: Number(info.hwnd),
    info,
    pulse: (seq, leadMs = 0) => call({ type: 'pulse', seq, audioLeadMs: leadMs }),
  };
}

async function startPublisher({ hwnd, bitrate }) {
  const child = spawn(path.join(appDir, 'res/screensh-direct-publisher.exe'), [], {
    cwd: path.dirname(require.resolve('obs-studio-node/package.json')),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const offers = new Map();
  const stats = [];
  let stderr = '';
  let buffer = Buffer.alloc(0);
  let statsTimer = null;

  const send = msg => {
    const body = Buffer.from(JSON.stringify(msg));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    if (child.stdin.writable) child.stdin.write(Buffer.concat([header, body]));
  };
  child.stdin.on('error', () => {});
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
  track(async () => {
    clearInterval(statsTimer);
    await endProcess(child, () => send({ type: 'stop' }));
  });

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('发布端启动超时 ' + stderr)), 10000);
    child.once('error', reject);
    child.once('exit', code => reject(Error(`发布端提前退出 (${code}) ${stderr}`)));
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const size = buffer.readUInt32LE(0);
        const message = JSON.parse(buffer.subarray(4, 4 + size).toString('utf8'));
        buffer = buffer.subarray(4 + size);
        if (message.type === 'ready') {
          clearTimeout(timer);
          resolve(message);
        } else if (message.type === 'fallback') {
          clearTimeout(timer);
          reject(Error('发布端回退: ' + message.reason));
        } else if (message.type === 'offer') {
          offers.get(message.peerId)?.(message.sdp);
        } else if (message.type === 'stats') {
          stats.push({ t: performance.now(), kbps: message.configuredBitrate, encoded: message.encodedFrames });
        }
      }
    });
    send({
      type: 'start',
      sourceType: 'window',
      sourceId: '',
      sourceHwnd: hwnd,
      captureMethod: 'auto',
      videoEncoder: options.encoder,
      width: WIDTH,
      height: HEIGHT,
      frameRate: 60,
      bitrate,
      dynamicBitrate: true,
      shareAudio: true,
      audioBitrate: 128,
    });
  });

  assert.equal(info.width, WIDTH, '编码宽度必须为 1920');
  assert.equal(info.height, HEIGHT, '编码高度必须为 1080');
  assert.match(info.actualEncoder || '', /nvenc/i, '必须走 NVENC 编码器');
  assert.match(info.actualEncoder || '', /h264/i, '必须走 H.264 编码');

  statsTimer = setInterval(() => send({ type: 'stats' }), 250);
  return {
    info,
    stats,
    send,
    stderr: () => stderr,
    offer: peerId => new Promise((resolve, reject) => {
      const wait = setTimeout(() => reject(Error('发布端 offer 超时')), 8000);
      offers.set(peerId, sdp => {
        clearTimeout(wait);
        resolve(sdp);
      });
      send({ type: 'openPeer', peerId, loopback: false });
    }),
  };
}

async function startViewer(store) {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = {
    ...process.env,
    AV_SYNC_PORT: String(server.address().port),
    AV_SYNC_PROFILE: path.join(store, 'viewer-profile'),
    AV_SYNC_GPU: isCalibrate ? '0' : '1',
    AV_SYNC_VOLUME: String(volume),
    SCREENSH_DISABLE_NATIVE_AUDIO: isCalibrate ? '1' : '0',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), ['--no-sandbox', path.join(__dirname, 'viewer-main.cjs')], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let viewerStderr = '';
  child.stderr.on('data', chunk => { viewerStderr = (viewerStderr + chunk).slice(-2000); });
  const pending = new Map();
  const events = [];
  let socket = null;
  let next = 0;

  track(async () => {
    await endProcess(child, () => socket && !socket.destroyed && socket.write(encode({ type: 'close' })));
    server.close();
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('观看端 Electron 启动超时 ' + viewerStderr)), 15000);
    child.once('exit', code => {
      clearTimeout(timer);
      const err = Error(`观看端 Electron 退出 (${code}) ${viewerStderr}`);
      reject(err);
      for (const p of pending.values()) p.reject(err);
    });
    server.once('connection', conn => {
      socket = conn;
      socket.on('error', () => {});
      socket.on('data', decoder(msg => {
        if (msg.ready) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.event) {
          events.push({ ...msg.event, recvRunAt: performance.now() });
          return;
        }
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          msg.ok ? entry.resolve(msg) : entry.reject(Error(msg.error || 'viewer error'));
        }
      }));
    });
  });

  const call = message => new Promise((resolve, reject) => {
    if (!socket || socket.destroyed) return reject(Error('观看端连接已关闭'));
    const id = ++next;
    pending.set(id, { resolve, reject });
    socket.write(encode({ ...message, id }));
  });

  let bestRtt = Infinity;
  let viewerToRunOffset = 0;
  for (let i = 0; i < 6; i++) {
    const t0 = performance.now();
    const res = await call({ type: 'clock-ping' });
    const t1 = performance.now();
    if (t1 - t0 < bestRtt) {
      bestRtt = t1 - t0;
      viewerToRunOffset = (t0 + t1) / 2 - res.mainPerfMs;
    }
  }

  return {
    events,
    viewerToRunOffset,
    startWatch: (offer, host) => call({ type: 'start-watch', offer, host }),
    queryStats: () => call({ type: 'query-stats' }),
  };
}

async function waitForTargetMs(viewer, expectedTargetMs, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const st = await viewer.queryStats();
    if (st.nativeStats && st.nativeStats.targetMs >= expectedTargetMs) return st.nativeStats;
    await sleep(40);
  }
  const last = await viewer.queryStats();
  throw Error(`音频目标缓冲未升至 ${expectedTargetMs} ms，当前: ${JSON.stringify(last.nativeStats)}`);
}

async function main() {
  const { recommendedVideoBitrate } = await import('../../../renderer/video-bitrate.mjs');
  const bitrate = Number(options.bitrate) || recommendedVideoBitrate(WIDTH, HEIGHT, 60);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(options.out || path.join(appDir, '.runtime-probe/av-sync', `${stamp}-${mode}`));
  fs.mkdirSync(outDir, { recursive: true });

  const guard = setTimeout(() => {
    console.error('AV_SYNC_TIMEOUT_30S');
    void cleanAll().finally(() => process.exit(1));
  }, HARD_GUARD_MS);
  guard.unref();

  try {
    const publisherHost = '127.0.0.2';
    const proxy = await startProxy({ publisherHost, delay: delayMs });
    const source = await startSource(outDir);
    const publisher = await startPublisher({ hwnd: source.hwnd, bitrate });
    const viewer = await startViewer(outDir);

    const rawOffer = await publisher.offer('viewer');
    const offerRedir = redirectSdp(rawOffer, '127.0.0.1', proxy.ports.viewerSide);
    const rawAnswer = (await viewer.startWatch(offerRedir.sdp, '127.0.0.1')).answerSdp;
    const answerRedir = redirectSdp(rawAnswer, publisherHost, proxy.ports.publisherSide);
    await proxy.connect({ publisherPort: offerRedir.port, viewerPort: answerRedir.port });
    publisher.send({ type: 'answerPeer', peerId: 'viewer', sdp: answerRedir.sdp });

    // 等待视频连上且（非 calibrate 模式）音频完成静音基线标定，并至少呈现 10 帧
    const readyDeadline = performance.now() + 8000;
    let initStats = null;
    while (performance.now() < readyDeadline) {
      const errEv = viewer.events.find(e => e.kind === 'viewer-error');
      if (errEv) throw Error('观看端报错: ' + errEv.message);
      const hasConn = viewer.events.some(e => e.kind === 'viewer-connected');
      const hasArmed = isCalibrate || viewer.events.some(e => e.kind === 'audio-armed');
      if (hasConn && hasArmed) {
        initStats = await viewer.queryStats();
        if (initStats.viewStats?.displayed > 10 && (isCalibrate || initStats.viewStats.decoder)) break;
      }
      await sleep(50);
    }
    initStats ||= await viewer.queryStats();
    if (!(initStats.viewStats?.displayed > 10)) {
      console.error('DEBUG_INIT_TIMEOUT', JSON.stringify({
        initStats,
        proxyReport: await proxy.report(),
        pubStats: publisher.stats.slice(-3),
        pubStderr: publisher.stderr(),
        events: viewer.events.slice(-20),
      }, null, 2));
    }
    assert.ok(initStats.viewStats?.displayed > 10, '观看端必须已开始显示画面');
    if (!isCalibrate) {
      assert.equal(initStats.nativeStats?.targetMs, 30, '初始原生音频目标缓冲必须为 30 ms');
      assert.match(initStats.viewStats?.decoder || '', /GPU 共享纹理/, '正式测量必须启用 GPU 共享纹理');
    }

    const pulses = [];
    let seq = 0;
    async function firePulse(phase, extra = {}) {
      const s = ++seq;
      const beforeStats = (await viewer.queryStats()).nativeStats;
      const tBeforeRun = performance.now();
      const srcRes = await source.pulse(s, audioLeadMs);
      assert.equal(srcRes.ok, true, srcRes.error);
      const tAfterRun = performance.now();
      pulses.push({
        seq: s,
        phase,
        tBeforeRun,
        firedAtRun: (tBeforeRun + tAfterRun) / 2,
        source: srcRes,
        beforeStats,
        ...extra,
      });
    }

    if (mode === 'calibrate') {
      await sleep(500);
      for (let i = 0; i < 10; i++) {
        await firePulse('calibrate');
        await sleep(357);
      }
      await sleep(250);
    } else if (mode === 'step-up') {
      await sleep(300);
      for (let i = 0; i < 13; i++) {
        await firePulse('steady-30');
        await sleep(357);
      }
      let target = 30;
      for (let step = 0; step < 5; step++) {
        await proxy.dropAudio(300);
        target += 10;
        await sleep(310);
        await waitForTargetMs(viewer, target, 2000);
        await sleep(160);
        for (let k = 0; k < 2; k++) {
          await firePulse(`step-${target}`);
          await sleep(357);
        }
      }
      assert.equal((await viewer.queryStats()).nativeStats?.targetMs, 80, '必须升至 80 ms');
      for (let i = 0; i < 13; i++) {
        await firePulse('steady-80');
        await sleep(357);
      }
      await sleep(250);
    } else if (mode === 'shrink-80' || mode === 'shrink-50') {
      const steps = mode === 'shrink-80' ? 5 : 2;
      let target = 30;
      for (let step = 0; step < steps; step++) {
        await proxy.dropAudio(300);
        target += 10;
        await sleep(310);
        await waitForTargetMs(viewer, target, 2000);
        await sleep(160);
      }
      const observeMs = 19200;
      const startObs = performance.now();
      while (performance.now() - startObs < observeMs) {
        await firePulse(mode, { elapsedFromSteadyMs: Math.round(performance.now() - startObs) });
        await sleep(327);
      }
      await sleep(250);
    }

    const endStats = await viewer.queryStats();
    const proxyReport = await proxy.report();
    const encFirst = publisher.stats[0];
    const encLast = publisher.stats.at(-1);
    const encodedFps = encFirst && encLast && encLast !== encFirst
      ? round1((encLast.encoded - encFirst.encoded) * 1000 / (encLast.t - encFirst.t))
      : null;

    // 配对每次脉冲与其后窗口内首个视频和音频事件
    const paired = pulses.map((p, idx) => {
      const winStart = (p.tBeforeRun ?? p.firedAtRun) - 10;
      const nextFired = idx + 1 < pulses.length ? ((pulses[idx + 1].tBeforeRun ?? pulses[idx + 1].firedAtRun) - 15) : (p.firedAtRun + 400);
      const winEnd = Math.min(nextFired, p.firedAtRun + 400);
      const vFlash = viewer.events.find(e => e.kind === 'video-flash' && e.recvRunAt >= winStart && e.recvRunAt < winEnd);
      const aPulse = viewer.events.find(e => e.kind === 'audio-pulse' && e.recvRunAt >= winStart && e.recvRunAt < winEnd);
      const vDec = viewer.events.find(e => e.kind === 'video-decoded' && e.recvRunAt >= winStart && e.recvRunAt < winEnd);
      const aDec = viewer.events.find(e => e.kind === 'audio-decoded' && e.recvRunAt >= winStart && e.recvRunAt < winEnd);

      const avOffsetMs = (vFlash && aPulse) ? round1(aPulse.t - vFlash.t) : null;
      const avOffsetCallbackMs = (vFlash && aPulse) ? round1(aPulse.t - vFlash.tCallback) : null;
      const decSourceDiffMs = (vDec?.sourceUs && aDec?.sourceUs)
        ? round1((aDec.sourceUs - vDec.sourceUs) / 1000)
        : null;
      const decDecodedDiffMs = (vDec && aDec) ? round1(aDec.t - vDec.t) : null;

      return {
        seq: p.seq,
        phase: p.phase,
        elapsedFromSteadyMs: p.elapsedFromSteadyMs ?? null,
        targetMs: aPulse?.targetMs ?? p.beforeStats?.targetMs ?? null,
        queuedMs: aPulse?.queuedMs ?? p.beforeStats?.queuedMs ?? null,
        underruns: aPulse?.underruns ?? p.beforeStats?.underruns ?? null,
        discarded: aPulse?.discarded ?? p.beforeStats?.discarded ?? null,
        avOffsetMs,
        avOffsetCallbackMs,
        decodeToPresentMs: round1(vFlash?.decodeToPresentMs),
        statsRttMs: round1(aPulse?.statsRttMs),
        audioPeak: aPulse ? Number(aPulse.peak.toFixed(5)) : null,
        decSourceDiffMs,
        decDecodedDiffMs,
        ctxToOutMs: round1(p.source.ctxToOutMs),
        actualLeadMs: round1(p.source.visualPerfMs ? (p.source.visualPerfMs - p.source.trigPerfMs) : audioLeadMs),
      };
    });

    const groups = {};
    for (const row of paired) {
      const key = mode === 'step-up' ? row.phase : `${row.phase}@${row.targetMs}`;
      groups[key] ??= [];
      if (row.avOffsetCallbackMs !== null) groups[key].push(row.avOffsetCallbackMs);
    }
    const summaryByGroup = Object.fromEntries(
      Object.entries(groups).map(([k, vals]) => [k, summarizeArray(vals)])
    );

    const output = {
      mode,
      config: { width: WIDTH, height: HEIGHT, fps: 60, bitrate, encoder: options.encoder, delayMs, audioLeadMs, pulseAmp, volume },
      publisher: publisher.info,
      encodedFps,
      source: source.info,
      initStats,
      endStats,
      proxyReport,
      metric: 'avOffsetCallbackMs = native audio peak poll - green pixel readback (positive means audio late)',
      summaryByGroup,
      calibrateSummary: isCalibrate ? {
        decSourceDiffMs: summarizeArray(paired.map(r => r.decSourceDiffMs).filter(v => v !== null)),
        decDecodedDiffMs: summarizeArray(paired.map(r => r.decDecodedDiffMs).filter(v => v !== null)),
        ctxToOutMs: summarizeArray(paired.map(r => r.ctxToOutMs).filter(v => v !== null)),
        decodeToPresentMs: summarizeArray(paired.map(r => r.decodeToPresentMs).filter(v => v !== null)),
      } : null,
      paired,
    };

    fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(output, null, 2));
    console.log('AV_SYNC_MODE', mode, 'DELAY_MS', delayMs, 'AUDIO_LEAD_MS', audioLeadMs);
    console.log('PUBLISHER', JSON.stringify({ ...publisher.info, encodedFps }));
    console.log('VIEWER_END', JSON.stringify(endStats));
    if (isCalibrate) console.log('CALIBRATE_SUMMARY', JSON.stringify(output.calibrateSummary));
    else console.log('CALLBACK_SUMMARY_BY_GROUP', JSON.stringify(summaryByGroup));
    if (mode === 'shrink-80' || mode === 'shrink-50') {
      console.log('SHRINK_TIMELINE', JSON.stringify(paired.map(r => ({
        t: r.elapsedFromSteadyMs, target: r.targetMs, queued: r.queuedMs,
        discarded: r.discarded, underruns: r.underruns, av: r.avOffsetCallbackMs,
      }))));
    }
    console.log('RESULT_FILE', path.join(outDir, 'results.json'));
  } finally {
    clearTimeout(guard);
    await cleanAll();
    fs.rmSync(path.join(outDir, 'source-profile'), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    fs.rmSync(path.join(outDir, 'viewer-profile'), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

process.once('SIGINT', () => void cleanAll().finally(() => process.exit(130)));
main().catch(async error => {
  console.error(error);
  await cleanAll();
  process.exitCode = 1;
});
