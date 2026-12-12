// 内置原生直连共享的弱网测试。只启动仓库内的真实发送端和接收端，全部流量留在本机回环地址。
//   npm run test:weak-network                                          3 个关键场景各 1 次，半分钟内
//   npm run test:weak-network -- --scenario all                        全部场景各 1 次，约 110 秒
//   npm run test:weak-network -- --scenario loss-3,two-loss --runs 3   只跑指定场景，多次取波动
//   npm run test:weak-network -- --data-first                          假设修复：每帧先发数据片再发冗余片（由代理重排）
//   npm run test:weak-network -- --direct                              对照：不经过代理直接连接，只看两端自己的统计
//   npm run test:weak-network -- --list | --self-test                  列出场景 | 检查测试工具
// 其他选项: --duration 秒  --path tun|no-tun  --bitrate kbps  --encoder nvenc  --delay ms  --queue-ms ms  --seed n  --out 目录
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { fork, spawn, execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');
const { setTimeout:sleep } = require('node:timers/promises');
const { once } = require('node:events');
const { createDirectWebrtc } = require('../../../main/direct-decoder.cjs');
const { scenarios, quick } = require('./scenarios.cjs');
const { encode, decoder, readBar } = require('./wire.cjs');
const { analyzeViewer, compareLuma } = require('./metrics.cjs');
const { summarize } = require('./report.cjs');

const app = path.resolve(__dirname, '../../..');
const WIDTH = 1280, HEIGHT = 720, SETTLE_MS = 1000;
const { values:options } = parseArgs({ options:{
  scenario:{ type:'string', default:quick.join(',') }, runs:{ type:'string', default:'1' }, duration:{ type:'string', default:'4' },
  path:{ type:'string', default:'tun' }, encoder:{ type:'string', default:'nvenc' }, bitrate:{ type:'string' },
  delay:{ type:'string', default:'15' }, 'queue-ms':{ type:'string', default:'200' }, seed:{ type:'string', default:'20261212' },
  out:{ type:'string' }, 'data-first':{ type:'boolean', default:false }, direct:{ type:'boolean' }, list:{ type:'boolean' }, 'self-test':{ type:'boolean' }, help:{ type:'boolean' },
} });

// Everything started here registers its own close function; nothing is ever ended by name.
const cleanup = new Set();
function track(close) { cleanup.add(close); return async () => { if (cleanup.delete(close)) await close(); }; }
async function cleanAll() { for (const close of [...cleanup].reverse()) { cleanup.delete(close); await close(); } }
async function endProcess(child, ask) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = once(child, 'exit');
  ask();
  await Promise.race([exited, sleep(2000)]);
  if (child.exitCode === null && !child.signalCode) { child.kill(); await exited; }
}

async function startSource(store) {
  const server = net.createServer(), pending = new Map();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = { ...process.env, WEAK_NETWORK_PORT:String(server.address().port), WEAK_NETWORK_PROFILE:path.join(store, 'profile') };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), ['--no-sandbox', path.join(__dirname, 'source-main.cjs')], { env, stdio:'ignore' });
  let socket, next = 0;
  const close = track(async () => { await endProcess(child, () => socket?.end()); server.close(); });
  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('测试画面窗口启动超时')), 20000);
    child.once('exit', code => {
      const error = Error(`测试画面窗口已退出 (${code})`);
      reject(error);
      for (const call of pending.values()) call.reject(error);
    });
    server.once('connection', connection => {
      socket = connection;
      socket.on('error', () => {});
      socket.on('data', decoder((message, binary) => {
        if (message.ready) { clearTimeout(timer); resolve(message); return; }
        pending.get(message.id).resolve({ ...message, binary });
        pending.delete(message.id);
      }));
    });
  });
  if (info.width !== WIDTH || info.height !== HEIGHT || info.dpr !== 1) throw Error('测试画面尺寸异常: ' + JSON.stringify(info));
  const call = message => new Promise((resolve, reject) => {
    if (child.exitCode !== null) return reject(Error('测试画面窗口已关闭'));
    const id = ++next;
    pending.set(id, { resolve, reject });
    socket.write(encode({ ...message, id }));
  });
  return { hwnd:Number(info.hwnd), close,
    reference:async tick => (await call({ type:'reference', tick })).binary,
    async drawn() { const { drawn, clock } = await call({ type:'drawn' }); return { map:new Map(drawn.map(([tick, t]) => [tick, t + clock])), clock }; } };
}

async function startProxy(args) {
  const child = fork(path.join(__dirname, 'proxy.cjs'), { serialization:'advanced' }), pending = new Map();
  let next = 0;
  child.on('message', ({ id, value, error }) => {
    const { resolve, reject } = pending.get(id);
    pending.delete(id);
    error ? reject(Error(error)) : resolve(value);
  });
  child.on('exit', () => { for (const { reject } of pending.values()) reject(Error('代理进程已退出')); });
  const close = track(() => endProcess(child, () => child.connected && child.disconnect()));
  const call = (method, payload) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    child.send({ id, method, args:payload });
  });
  return { ports:await call('open', args), connect:value => call('connect', value), impair:ms => call('impair', ms), report:() => call('report'), close };
}

// Speaks the same stdin/stdout protocol as main/native-direct-publisher.cjs.
async function startPublisher({ hwnd, bitrate }) {
  const child = spawn(path.join(app, 'res/screensh-direct-publisher.exe'), [], {
    cwd:path.dirname(require.resolve('obs-studio-node/package.json')), windowsHide:true, stdio:['pipe', 'pipe', 'pipe'] });
  const stats = [], offers = new Map();
  let stderr = '', buffer = Buffer.alloc(0), timer;
  const send = message => {
    const body = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    if (child.stdin.writable) child.stdin.write(Buffer.concat([header, body]));
  };
  child.stdin.on('error', () => {});
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-2000); });
  const close = track(async () => { clearInterval(timer); await endProcess(child, () => send({ type:'stop' })); });
  const info = await new Promise((resolve, reject) => {
    const startTimer = setTimeout(() => reject(Error('发送端启动超时 ' + stderr)), 8000);
    child.once('error', reject);
    child.once('exit', code => reject(Error(`发送端退出 (${code}) ${stderr}`)));
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
        const size = buffer.readUInt32LE(), message = JSON.parse(buffer.subarray(4, 4 + size));
        buffer = buffer.subarray(4 + size);
        if (message.type === 'ready') { clearTimeout(startTimer); resolve(message); }
        else if (message.type === 'fallback') reject(Error('发送端回退: ' + message.reason));
        else if (message.type === 'offer') offers.get(message.peerId)?.(message.sdp);
        else if (message.type === 'stats') stats.push({ t:Date.now(), kbps:message.configuredBitrate, encoded:message.encodedFrames });
      }
    });
    send({ type:'start', sourceType:'window', sourceId:'', sourceHwnd:hwnd, captureMethod:'auto', videoEncoder:options.encoder,
      width:WIDTH, height:HEIGHT, frameRate:60, bitrate, dynamicBitrate:true, shareAudio:false, audioBitrate:128 });
  });
  timer = setInterval(() => send({ type:'stats' }), 200);
  return { info, stats, close, send, stderr:() => stderr,
    offer:peerId => new Promise((resolve, reject) => {
      const wait = setTimeout(() => reject(Error('发送端未返回 offer')), 8000);
      offers.set(peerId, sdp => { clearTimeout(wait); resolve(sdp); });
      send({ type:'openPeer', peerId, loopback:false });
    }) };
}

// Point one side's UDP-FEC address at the proxy and report the original port.
const candidate = /^a=candidate:udpfec 1 udp \d+ \S+ (\d+) typ host\r?\n/gm;
function redirect(sdp, host, port) {
  const original = [...sdp.matchAll(candidate)];
  if (!original.length) throw Error('SDP 中没有 UDP-FEC 地址，未走内置直连协议');
  return { port:Number(original[0][1]), sdp:sdp.replace(candidate, '') + `a=candidate:udpfec 1 udp 2122260223 ${host} ${port} typ host\r\n` };
}

async function startViewer(offer, onPicture) {
  let client, waiting, failure;
  const close = track(async () => client?.close());
  const answer = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('接收端未返回 answer')), 10000);
    client = createDirectWebrtc(offer, { loopback:true, gpu:false,
      onAnswer(sdp) { clearTimeout(timer); resolve(sdp); },
      onFailure(error) { failure = error; clearTimeout(timer); reject(error); waiting?.(); },
      onFrame(frame) {
        if (frame.stats) waiting?.(frame.stats);
        else if (frame.format === 1 || frame.format === 2) onPicture(frame);
      } });
  });
  return { answer, close, failure:() => failure,
    stats:() => new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const timer = setTimeout(() => reject(Error('接收端统计超时')), 3000);
      waiting = value => { clearTimeout(timer); waiting = null; value ? resolve(value) : reject(failure); };
      client.stats();
    }) };
}

const gpuLoad = () => new Promise(resolve => execFile('nvidia-smi',
  ['--query-gpu=utilization.gpu,utilization.encoder,utilization.decoder', '--format=csv,noheader,nounits'], { windowsHide:true },
  (error, stdout) => resolve(error ? null : stdout.trim().split(',').map(Number))));
function cpuTimes() {
  const all = os.cpus().map(cpu => cpu.times);
  return { idle:all.reduce((n, t) => n + t.idle, 0), total:all.reduce((n, t) => n + t.user + t.nice + t.sys + t.idle + t.irq, 0) };
}

async function measure({ name, scenario, run, source, bitrate }) {
  const duration = (scenario.duration ?? Number(options.duration)) * 1000, kbps = share => share ? Math.round(share * bitrate) : undefined;
  const profiles = scenario.viewers.map(v => ({ ...v, delayMs:Number(options.delay), queueMs:Number(options['queue-ms']),
    capKbps:kbps(v.cap), capSteps:v.capSteps?.map(s => ({ at:s.at, capKbps:kbps(s.cap) })) }));
  // The publisher skips pacing for 127.0.0.1, which is where the no-TUN port forward lives.
  // Any other address, including 127.0.0.2, takes the paced path used with a virtual adapter.
  const publisherHost = options.path === 'no-tun' ? '127.0.0.1' : '127.0.0.2';
  const seed = Number(options.seed) + run * 7919 + parseInt(createHash('sha1').update(name).digest('hex').slice(0, 6), 16);
  const open = [], started = item => { open.unshift(item); return item; };
  let measured;
  try {
    const proxy = started(await startProxy({ viewers:profiles, publisherHost, seed, dataFirst:options['data-first'] }));
    const publisher = started(await startPublisher({ hwnd:source.hwnd, bitrate }));
    if (publisher.info.width !== WIDTH || publisher.info.height !== HEIGHT) throw Error('发送端缩放了测试画面');
    const viewers = [];
    for (let i = 0; i < profiles.length; i++) {
      const peerId = 'viewer-' + i, pictures = [], samples = [];
      let lastSample = 0;
      const offer = redirect(await publisher.offer(peerId), '127.0.0.1', proxy.ports[i].viewerSide);
      const viewer = started(await startViewer(offer.sdp, frame => {
        if (frame.width !== WIDTH || frame.height !== HEIGHT) return;
        const tick = readBar(frame.data, WIDTH);
        pictures.push({ t:frame.decodedAtMs, tick });
        if (tick !== null && frame.decodedAtMs - lastSample >= 500) {
          lastSample = frame.decodedAtMs;
          samples.push({ t:frame.decodedAtMs, tick, luma:Buffer.from(frame.data.buffer, 0, WIDTH * HEIGHT) });
        }
      }));
      const answer = redirect(viewer.answer, publisherHost, proxy.ports[i].publisherSide);
      await proxy.connect({ viewer:i, publisherPort:offer.port, viewerPort:answer.port });
      publisher.send({ type:'answerPeer', peerId, sdp:answer.sdp });
      viewers.push({ viewer, pictures, samples });
    }
    // Impairments start only after a healthy session is established.
    const deadline = Date.now() + 15000;
    while (viewers.some(v => v.pictures.length < 30)) {
      for (const { viewer } of viewers) if (viewer.failure()) throw viewer.failure();
      if (Date.now() > deadline) throw Error('15 秒内没有建立正常画面 ' + publisher.stderr());
      await sleep(50);
    }
    const from = await proxy.impair(SETTLE_MS), to = from + duration;
    const allStats = () => Promise.all(viewers.map(v => v.viewer.stats()));
    await sleep(from - Date.now());
    const before = await allStats(), cpuBefore = cpuTimes();
    await sleep((to - Date.now()) / 2);
    const gpu = await gpuLoad();
    await sleep(to - Date.now());
    const after = await allStats(), cpuAfter = cpuTimes();
    await sleep(300);
    measured = { from, to, before, after, viewers, publisher, links:await proxy.report(), drawn:await source.drawn(),
      load:{ cpuPct:Math.round(100 * (1 - (cpuAfter.idle - cpuBefore.idle) / (cpuAfter.total - cpuBefore.total))), gpuPct:gpu } };
  } finally { for (const item of open) await item.close(); }

  const { from, to, before, after, viewers, publisher, links, drawn, load } = measured;
  const result = { scenario:name, run, seed, window:[from, to], clockOffsetMs:drawn.clock, load, publisher:publisher.info, viewers:[] };
  for (const [i, { pictures, samples }] of viewers.entries()) {
    const quality = [];
    for (const s of samples) if (s.t >= from && s.t < to) {
      quality.push({ t:s.t, ...compareLuma(await source.reference(s.tick), s.luma, WIDTH, HEIGHT) });
    }
    result.viewers.push({ ...analyzeViewer({ profile:profiles[i], link:links[i], pictures, drawn:drawn.map, quality, statsBefore:before[i],
      statsAfter:after[i], senderStats:publisher.stats, window:[from, to], configuredKbps:bitrate,
      limited:profiles.some(p => p.capKbps || p.capSteps) }), senderDiag:after[i].senderDiag });
  }
  result.problems = result.viewers.flatMap((v, i) => v.problems.map(p => `观众 ${i + 1}: ${p}`));
  return result;
}

// Control without the proxy: whatever shows up here cannot be caused by the test relay.
async function direct(source, bitrate) {
  const publisher = await startPublisher({ hwnd:source.hwnd, bitrate });
  const offer = redirect(await publisher.offer('viewer'), '127.0.0.1', 0);
  let pictures = 0;
  const viewer = await startViewer(offer.sdp.replace(/ 0 typ host/, ` ${offer.port} typ host`), () => pictures++);
  publisher.send({ type:'answerPeer', peerId:'viewer', sdp:viewer.answer });
  await sleep(3000);
  const before = await viewer.stats(), shown = pictures, seconds = Number(options.duration);
  await sleep(seconds * 1000);
  const after = await viewer.stats(), delta = key => after[key] - before[key];
  await cleanAll();
  console.log(JSON.stringify({ seconds, fps:(pictures - shown) / seconds, configuredKbps:bitrate, encoderTargetKbps:publisher.stats.at(-1).kbps,
    reportedLossPct:100 * delta('rawPacketsLost') / delta('rawPacketsExpected'), framesRecoveredByFec:delta('framesRecoveredByFec'),
    framesReceived:delta('received'), framesDropped:delta('webrtcFramesDropped') }, null, 1));
}

async function main() {
  if (options['self-test']) return require('./self-test.cjs');
  if (options.help || options.list) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(0, 8).map(line => line.slice(2)).join('\n') + '\n');
    for (const [name, { title }] of Object.entries(scenarios)) console.log(name.padEnd(16), title);
    return;
  }
  if (!['tun', 'no-tun'].includes(options.path)) throw Error('--path 只能是 tun 或 no-tun');
  const names = options.scenario === 'all' ? Object.keys(scenarios) : options.scenario.split(',');
  for (const name of names) if (!scenarios[name]) throw Error('未知场景 ' + name);
  const { recommendedVideoBitrate } = await import('../../../renderer/video-bitrate.mjs');
  const bitrate = Number(options.bitrate) || recommendedVideoBitrate(WIDTH, HEIGHT, 60), runs = Number(options.runs);
  const out = path.resolve(options.out ?? path.join(app, '.runtime-probe/weak-network', new Date().toISOString().replace(/[:.]/g, '-')));
  fs.mkdirSync(out, { recursive:true });
  const hash = name => createHash('sha256').update(fs.readFileSync(path.join(app, 'res', name))).digest('hex');
  const { version, screenshBuild } = require('../../../package.json');
  const report = { startedAt:new Date().toISOString(), version, build:screenshBuild,
    config:{ width:WIDTH, height:HEIGHT, fps:60, bitrateKbps:bitrate, encoder:options.encoder, path:options.path, dataFirst:options['data-first'], oneWayDelayMs:Number(options.delay),
      queueMs:Number(options['queue-ms']), seed:Number(options.seed), runs, durationSec:Number(options.duration), settleMs:SETTLE_MS },
    binaries:{ publisher:hash('screensh-direct-publisher.exe'), receiver:hash('screensh-direct-webrtc.exe') },
    machine:{ cpu:os.cpus()[0].model, os:os.release() }, results:[] };
  const save = () => fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(report));
  const source = await startSource(out);
  if (options.direct) return direct(source, bitrate);
  // Interleave scenarios so that a busy period does not hit every run of one scenario.
  for (let run = 1; run <= runs; run++) for (const name of names) for (let attempt = 1; attempt <= 2; attempt++) {
    let result;
    try { result = await measure({ name, scenario:scenarios[name], run, source, bitrate }); }
    catch (error) { result = { scenario:name, run, problems:[error.message], viewers:[] }; }
    result.attempt = attempt;
    result.discarded = result.problems.length > 0 && attempt < 2;
    report.results.push(result);
    save();
    console.log(`[${run}/${runs}] ${name}`, result.viewers.map(v => `${v.label}: ${v.fps} FPS，卡顿 ${v.stallCount} 次 ${v.stallTotalMs} ms，延迟 ${v.latencyP50Ms}/${v.latencyP95Ms} ms，视频 ${v.videoKbps} kbps，PSNR ${v.psnrDb}`).join(' | '),
      result.problems.length ? `不合格: ${result.problems.join('；')}` : '');
    if (!result.problems.length) break;
  }
  await cleanAll();
  fs.rmSync(path.join(out, 'profile'), { recursive:true, force:true, maxRetries:5, retryDelay:200 });
  const summary = summarize(report);
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary.json, null, 1));
  fs.writeFileSync(path.join(out, 'summary.md'), summary.markdown);
  console.log('\n' + summary.markdown + '\n结果目录: ' + out);
}

process.once('SIGINT', () => void cleanAll().finally(() => process.exit(130)));
main().catch(async error => { console.error(error); await cleanAll(); process.exitCode = 1; });
