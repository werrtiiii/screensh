// 独立进程 UDP-FEC 代理：转发发送端与观看端之间的包，支持固定单向延迟和按时长静默丢弃音频包。
const dgram = require('node:dgram');
const { performance } = require('node:perf_hooks');

const HEADER = 32;
const MAGIC = 0x53485546; // "SHUF"
const PKT_VIDEO = 1;
const PKT_AUDIO_DATA = 2;
const PKT_AUDIO_FEC = 3;

const now = () => performance.now();

class DelayQueue {
  constructor(delayMs, send) {
    this.delayMs = delayMs;
    this.send = send;
    this.queue = [];
    this.lastDepart = 0;
  }
  push(bytes, t) {
    const depart = Math.max(t + this.delayMs, this.lastDepart);
    this.lastDepart = depart;
    this.queue.push({ depart, bytes });
  }
  flush(t) {
    let n = 0;
    while (n < this.queue.length && this.queue[n].depart <= t) {
      this.send(this.queue[n++].bytes);
    }
    if (n) this.queue.splice(0, n);
    return this.queue.length;
  }
}

function bindSocket(host) {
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

async function createProxy({ publisherHost = '127.0.0.2', delayMs = 15 }) {
  const publisherSide = await bindSocket(publisherHost);
  const viewerSide = await bindSocket('127.0.0.1');
  let publisherPort = 0;
  let viewerPort = 0;
  let dropAudioUntil = -Infinity;
  let spinning = false;

  const stats = {
    downVideoPackets: 0,
    downAudioPackets: 0,
    downAudioDropped: 0,
    downOtherPackets: 0,
    upPackets: 0,
    dropEvents: [],
  };

  const downQueue = new DelayQueue(delayMs, bytes => {
    if (viewerPort) viewerSide.send(bytes, viewerPort, '127.0.0.1');
  });
  const upQueue = new DelayQueue(delayMs, bytes => {
    if (publisherPort) publisherSide.send(bytes, publisherPort, '127.0.0.1');
  });

  function spin() {
    const t = now();
    const left = downQueue.flush(t) + upQueue.flush(t);
    if (left) setImmediate(spin);
    else spinning = false;
  }
  function kick() {
    if (!spinning) {
      spinning = true;
      setImmediate(spin);
    }
  }

  publisherSide.on('message', (bytes, from) => {
    if (from.port !== publisherPort) return;
    const t = now();
    if (bytes.length >= HEADER && bytes.readUInt32LE(0) === MAGIC) {
      const type = bytes[8];
      if (type === PKT_AUDIO_DATA || type === PKT_AUDIO_FEC) {
        stats.downAudioPackets++;
        if (t < dropAudioUntil) {
          stats.downAudioDropped++;
          return;
        }
      } else if (type === PKT_VIDEO) {
        stats.downVideoPackets++;
      } else {
        stats.downOtherPackets++;
      }
    } else {
      stats.downOtherPackets++;
    }
    downQueue.push(bytes, t);
    kick();
  });

  viewerSide.on('message', (bytes, from) => {
    if (from.port !== viewerPort) return;
    stats.upPackets++;
    upQueue.push(bytes, now());
    kick();
  });

  return {
    ports: {
      publisherSide: publisherSide.address().port,
      viewerSide: viewerSide.address().port,
    },
    connect({ publisherPort: pPort, viewerPort: vPort }) {
      publisherPort = pPort;
      viewerPort = vPort;
    },
    dropAudio({ durationMs = 260 }) {
      const t = now();
      dropAudioUntil = t + durationMs;
      stats.dropEvents.push({ atMs: t, durationMs });
      return { startedAtMs: t, untilMs: dropAudioUntil };
    },
    report() {
      return { ...stats };
    },
    close() {
      try { publisherSide.close(); } catch {}
      try { viewerSide.close(); } catch {}
    },
  };
}

if (require.main === module) {
  let proxy;
  process.on('message', async ({ id, method, args }) => {
    try {
      let value;
      if (method === 'open') {
        proxy = await createProxy(args || {});
        value = proxy.ports;
      } else {
        value = proxy[method](args || {});
      }
      process.send({ id, value });
    } catch (error) {
      process.send({ id, error: error.message });
    }
  });
  process.on('disconnect', () => {
    proxy?.close();
    process.exit(0);
  });
}
