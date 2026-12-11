// User-space UDP relay between the real publisher and the real receivers. Runs in
// its own process so decoded frames moving through the runner cannot delay packets.
const dgram = require('node:dgram');
const { performance } = require('node:perf_hooks');

const HEADER = 32, MAGIC = 0x53485546, IP_UDP_OVERHEAD = 28;
const now = () => performance.now();
const epochOffset = Date.now() - now();

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// One direction of a link: loss -> drop-tail bottleneck queue -> delay/jitter.
class Shaper {
  constructor({ delayMs = 0, loss = 0, burst, capKbps, capSteps = [], queueMs = 200, jitterMs = 0, reorder }, seed, send) {
    Object.assign(this, { delayMs, loss, burst, capKbps, capSteps, queueMs, jitterMs, reorder, send });
    this.random = random(seed);
    this.jitterRandom = random(seed ^ 0x5bd1e995);
    this.burstPhase = random(seed ^ 0x1b873593)();
    this.queue = [];
    this.busyUntil = this.lastDepart = this.jitterAt = 0;
    this.jitterFrom = this.jitterTo = 0;
    this.active = false;
  }
  inBurst(t) {
    if (!this.burst) return false;
    const { everySec, ms } = this.burst, period = everySec * 1000;
    const shifted = t - this.burstPhase * 500;
    return shifted >= 0 && shifted % period < ms[Math.floor(shifted / period) % ms.length];
  }
  cap(t) {
    let cap = this.capKbps;
    for (const step of this.capSteps) if (t >= step.at * 1000) cap = step.capKbps;
    return cap;
  }
  jitter(t) {
    if (!this.jitterMs) return 0;
    if (this.reorder) return this.jitterRandom() * this.jitterMs;
    // A new target delay every 100 ms with linear interpolation.
    this.jitterAt ||= t - 100;
    while (t >= this.jitterAt + 100) {
      this.jitterAt += 100;
      this.jitterFrom = this.jitterTo;
      this.jitterTo = this.jitterRandom() * this.jitterMs;
    }
    return this.jitterFrom + (this.jitterTo - this.jitterFrom) * (t - this.jitterAt) / 100;
  }
  // scenarioMs is relative to the measured window. The result says why a packet was dropped.
  push(bytes, t, scenarioMs) {
    let depart = t, queueDelay = 0;
    if (this.active) {
      if (this.loss && this.random() < this.loss || this.inBurst(scenarioMs)) return { drop:'loss' };
      const cap = this.cap(scenarioMs);
      if (cap) {
        const start = Math.max(t, this.busyUntil);
        queueDelay = start - t;
        if (queueDelay > this.queueMs) return { drop:'queue', queueDelay };
        depart = this.busyUntil = start + (bytes.length + IP_UDP_OVERHEAD) * 8 / cap;
      }
      depart += this.jitter(t);
    }
    depart += this.delayMs;
    if (!this.reorder) depart = this.lastDepart = Math.max(depart, this.lastDepart);
    let i = this.queue.length;
    while (i && this.queue[i - 1].depart > depart) i--;
    this.queue.splice(i, 0, { depart, bytes });
    return { queueDelay };
  }
  flush(t) {
    let n = 0;
    while (n < this.queue.length && this.queue[n].depart <= t) this.send(this.queue[n++].bytes);
    if (n) this.queue.splice(0, n);
    return this.queue.length;
  }
}

function bind(host) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, host, () => {
      socket.off('error', reject);
      socket.on('error', () => {});
      socket.setRecvBufferSize(8 * 1024 * 1024);
      socket.setSendBufferSize(8 * 1024 * 1024);
      resolve(socket);
    });
  });
}

async function createProxy({ viewers, publisherHost, seed, dataFirst }) {
  const shapers = [];
  let windowStart = Infinity, spinning = false;
  // Windows timers fire every ~15 ms, so poll the event loop while packets wait.
  function spin() {
    const t = now();
    let left = 0;
    for (const shaper of shapers) left += shaper.flush(t);
    if (left) setImmediate(spin); else spinning = false;
  }
  function kick() { if (!spinning) { spinning = true; setImmediate(spin); } }
  function second(link, t) {
    const key = Math.floor((t + epochOffset) / 1000);
    let entry = link.seconds.get(key);
    if (!entry) link.seconds.set(key, entry = { t:key * 1000, in:0, out:0, packets:0, loss:0, queue:0 });
    return entry;
  }
  const links = await Promise.all(viewers.map(async () => ({
    publisherSide:await bind(publisherHost), viewerSide:await bind('127.0.0.1'), publisherPort:0, viewerPort:0,
    frames:new Map(), seconds:new Map(), feedback:[], control:[], queueDelays:[],
  })));
  links.forEach((link, i) => {
    const profile = viewers[i], { publisherSide, viewerSide } = link;
    const down = new Shaper(profile, seed + i * 1000, bytes => {
      viewerSide.send(bytes, link.viewerPort, '127.0.0.1');
      second(link, now()).out += bytes.length + IP_UDP_OVERHEAD;
    });
    // Control packets share loss, bursts and delay with media. Only the media direction is rate limited.
    const up = new Shaper({ ...profile, capKbps:undefined, capSteps:[] }, seed + i * 1000 + 500,
      bytes => publisherSide.send(bytes, link.publisherPort, '127.0.0.1'));
    shapers.push(down, up);
    function forward(bytes, frame) {
      const t = now(), result = down.push(bytes, t, t - windowStart), sec = second(link, t);
      sec.in += bytes.length + IP_UDP_OVERHEAD;
      sec.packets++;
      if (result.drop) sec[result.drop]++;
      kick();
      if (!frame) return;
      frame.packets++;
      frame.bytes += bytes.length + IP_UDP_OVERHEAD;
      if (result.drop) {
        frame[result.drop]++;
        if (!(bytes[9] & 4)) frame.lostData++;
      }
      if (result.queueDelay !== undefined) link.queueDelays.push([t + epochOffset, result.queueDelay]);
    }
    let held = [], heldFrame;
    function release() {
      for (const bytes of held) forward(bytes, heldFrame);
      held = [];
    }
    publisherSide.on('message', (bytes, from) => {
      if (from.port !== link.publisherPort) return;
      if (bytes.length < HEADER || bytes.readUInt32LE(0) !== MAGIC || bytes[8] !== 1) return forward(bytes);
      const id = bytes.readUInt32LE(16), parity = bytes[9] & 4;
      let frame = link.frames.get(id);
      if (!frame) link.frames.set(id, frame = { id, t:now() + epochOffset, key:!!(bytes[9] & 1), data:bytes.readUInt16LE(12),
        parity:bytes.readUInt16LE(14), size:bytes.readUInt32LE(20), packets:0, bytes:0, loss:0, queue:0, lostData:0, seenData:0 });
      if (!parity) frame.seenData++;
      if (!dataFirst) return forward(bytes, frame);
      // What-if: act like a sender that puts all data shards of a frame before its parity.
      if (frame !== heldFrame) { release(); heldFrame = frame; }
      if (parity && frame.seenData < frame.data) { held.push(bytes); return; }
      forward(bytes, frame);
      if (frame.seenData === frame.data) release();
    });
    viewerSide.on('message', (bytes, from) => {
      if (from.port !== link.viewerPort) return;
      const t = now(), dropped = !!up.push(bytes, t, t - windowStart).drop, type = bytes[8];
      kick();
      if (type === 6 || type === 9) link.control.push([t + epochOffset, type === 6 ? 'idr' : 'rfi', dropped]);
      if (type === 8 && bytes.length === HEADER + 12) link.feedback.push({ t:t + epochOffset, dropped,
        lossPermille:bytes.readUInt16LE(32), framesDropped:bytes.readUInt16LE(34), framesRecovered:bytes.readUInt16LE(36),
        jitterMs:bytes.readUInt16LE(38), rttMs:bytes.readUInt16LE(40), congested:bytes[42], hasSamples:bytes[43] });
    });
  });
  return {
    ports:links.map(link => ({ publisherSide:link.publisherSide.address().port, viewerSide:link.viewerSide.address().port })),
    connect({ viewer, ...ports }) { Object.assign(links[viewer], ports); },
    // Impair the links now. Scheduled events count from settleMs later.
    impair(settleMs) {
      windowStart = now() + settleMs;
      for (const shaper of shapers) shaper.active = true;
      return windowStart + epochOffset;
    },
    report:() => links.map(link => ({ frames:[...link.frames.values()], seconds:[...link.seconds.values()],
      feedback:link.feedback, control:link.control, queueDelays:link.queueDelays })),
  };
}

if (require.main === module) {
  let proxy;
  process.on('message', async ({ id, method, args }) => {
    try {
      const value = method === 'open' ? (proxy = await createProxy(args)).ports : proxy[method](args);
      process.send({ id, value });
    } catch (error) { process.send({ id, error:error.message }); }
  });
  process.on('disconnect', () => process.exit(0));
}

module.exports = { Shaper };
