const net = require('node:net');
const { once } = require('node:events');
const { createDirectTextureBridge } = require('./direct-texture-bridge.cjs');

const FRAME_BYTES = 40;
const SLOT_COUNT = 3;

function createLocalScenePreview(runtime) {
  let active, stopping;

  function close(id) {
    if (!active || (id !== undefined && active.id !== id)) return stopping;
    const session = active;
    active = null;
    clearTimeout(session.disconnectTimer);
    session.abort.abort(Error('本机预览已取消'));
    session.socket?.destroy();
    session.server.close();
    const cleanup = Promise.all([stopping, runtime.stopPreview(session.id)]).finally(() => {
      if (stopping === cleanup) stopping = null;
    });
    return stopping = cleanup;
  }

  async function open({ id, config, sender }) {
    const bridge = createDirectTextureBridge(sender);
    if (!bridge) throw Error('原始画面预览需要启用硬件加速');
    const previous = close();
    const server = net.createServer();
    const session = active = { id, server, abort:new AbortController() };
    const signal = session.abort.signal;
    const fail = error => {
      if (active !== session) return;
      if (session.ready && !sender.isDestroyed()) sender.send('native-direct-ended', {id, message:error.message});
      session.abort.abort(error);
      void close(id)?.catch(console.error);
    };
    let firstFrame;
    const displayed = new Promise(resolve => { firstFrame = resolve; });
    server.on('error', fail);
    server.on('connection', socket => {
      if (active !== session || session.socket) { socket.destroy(); return; }
      session.socket = socket;
      const token = runtime.previewToken;
      let latest, sending = false, authenticated = false;
      let remainder = Buffer.alloc(0);
      socket.setTimeout(1000, () => socket.destroy());

      function sendLatest() {
        if (sending || !latest || active !== session) return;
        const { unit, release } = latest;
        latest = null;
        sending = true;
        void bridge(id, unit, release).then(firstFrame, error => {
          release();
          fail(Error('本机画面纹理导入失败：' + error.message));
        }).finally(() => {
          sending = false;
          sendLatest();
        });
      }
      socket.on('data', chunk => {
        const frames = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
        let offset = 0;
        if (!authenticated) {
          offset = token.length;
          if (frames.length < offset) { remainder = frames; return; }
          if (!frames.subarray(0, offset).equals(token)) { socket.destroy(); return; }
          authenticated = true;
          clearTimeout(session.disconnectTimer);
          socket.setTimeout(0);
        }
        for (; offset + FRAME_BYTES <= frames.length; offset += FRAME_BYTES) {
          const frame = frames.subarray(offset, offset + FRAME_BYTES);
          const handle = frame.readBigUInt64LE();
          const timestampUs = Number(frame.readBigUInt64LE(8));
          const pid = frame.readUInt32LE(16), width = frame.readUInt32LE(20), height = frame.readUInt32LE(24);
          const slot = frame.readUInt32LE(28), format = frame.readUInt32LE(32);
          if (!handle || !pid || slot >= SLOT_COUNT || !width || !height || width > 8192 || height > 8192 ||
              !Number.isSafeInteger(timestampUs) || (format !== 1 && format !== 2)) {
            fail(Error('本机画面预览收到无效纹理'));
            return;
          }
          let released = false;
          const release = () => {
            if (released || socket.destroyed) return;
            released = true;
            socket.write(Buffer.from([slot]));
          };
          latest?.release();
          // Native TimeMicros is monotonic. The renderer compares due with Date.now().
          latest = { release, unit:{ width, height, timestampUs, due:Date.now(),
            generation:0, flags:0, texture:{ pid,handle,codedWidth:width,codedHeight:height,
              pixelFormat:format === 1 ? 'bgra' : 'rgba' } } };
        }
        remainder = frames.subarray(offset);
        sendLatest();
      });
      // A native crash may close the pipe just before the child exit event.
      // Give the owner time to rebind this subscription to the OBS pipe.
      socket.once('error', () => socket.destroy());
      socket.once('close', () => {
        if (session.socket !== socket) return;
        session.socket = null;
        if (authenticated && active === session) session.disconnectTimer = setTimeout(()=>fail(Error('本机画面预览已断开')),300);
      });
    });
    const listen = async () => {
      signal.throwIfAborted();
      await once(server.listen(runtime.previewPipe), 'listening', {signal});
    };
    function reopen(ready) {
      clearTimeout(session.disconnectTimer);
      const socket = session.socket;
      session.socket = null;
      socket?.destroy();
      server.close();
      void ready.then(listen).catch(fail);
    }
    try {
      await previous;
      signal.throwIfAborted();
      const result = await runtime.startPreview(id, config, reopen);
      await listen();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
      await Promise.race([displayed, once(deadline, 'abort').then(() => { throw deadline.reason; })]);
      signal.throwIfAborted();
      session.ready = true;
      return result;
    } catch (error) {
      await close(id);
      if (error.name === 'TimeoutError') throw Error('未收到原始画面，请检查显卡与共享来源');
      throw error;
    }
  }
  return { open, close };
}

module.exports = { createLocalScenePreview };
