const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

function resource(name) {
  const packaged = path.join(process.resourcesPath || '', name);
  return fs.existsSync(packaged) ? packaged : path.resolve(__dirname, '../res', name);
}

function hasNativeDirectPublisher() {
  return process.platform === 'win32' &&
    process.env.SCREENSH_DISABLE_NATIVE_PUBLISHER !== '1' &&
    fs.existsSync(resource('screensh-direct-publisher.exe'));
}

function canUseNativeDirectPublisher(config) {
  if (!hasNativeDirectPublisher()) return false;
  if (config?.sourceType === 'obs') return true;
  if (!['screen', 'window'].includes(config?.sourceType)) return false;
  return ['nvenc', 'nvenc-av1', 'nvenc-hevc', 'amf', 'amf-av1', 'amf-hevc', 'qsv', 'qsv-hevc', 'x264'].includes(config?.videoEncoder);
}

function stripWhipSdp(sdp) {
  if (typeof sdp !== 'string') return sdp;
  return sdp
    .split('\r\n')
    .filter(line =>
      !line.startsWith('a=x-screensh-udpfec:') &&
      !line.startsWith('a=candidate:udpfec ') &&
      !/^a=rtcp-fb:\S+\s+(?:nack\s+pli|ccm\s+fir)\s*$/i.test(line)
    )
    .join('\r\n');
}

function createNativeDirectPublisher({ forwarder, previewPipe, previewToken, onFallback }) {
  let child, closed = false, starting, readyInfo, tunnelModules;
  let encodedFrames = 0, statsTimer;
  const peers = new Map();

  const imports = () => tunnelModules ??= Promise.all([
    import('../renderer/media-tunnel.mjs'),
    import('../renderer/direct-share-receiver.mjs'),
  ]);

  function sendJson(obj) {
    if (!child || closed || child.stdin.destroyed) return;
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(payload.length, 0);
    child.stdin.write(Buffer.concat([header, payload]));
  }

  function closePeer(id) {
    const entry = peers.get(id);
    if (!entry) return Promise.resolve();
    peers.delete(id);
    sendJson({ type: 'closePeer', peerId: id });
    if (entry.whipResource) {
      const resource = entry.whipResource;
      const token = entry.token;
      entry.whipResource = null;
      void fetch(resource, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    }
    return entry.tunnel ? entry.tunnel.close().catch(() => {}) : Promise.resolve();
  }

  async function stop() {
    closed = true;
    clearInterval(statsTimer);
    statsTimer = undefined;
    const activePeers = [...peers.keys()];
    await Promise.allSettled(activePeers.map(closePeer));
    if (child) {
      const proc = child;
      child = null;
      try {
        const payload = Buffer.from('{"type":"stop"}', 'utf8');
        const header = Buffer.allocUnsafe(4);
        header.writeUInt32LE(payload.length, 0);
        proc.stdin.write(Buffer.concat([header, payload]));
      } catch {}
      const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 1000);
      timer.unref?.();
      await new Promise(resolve => {
        if (proc.exitCode !== null) { clearTimeout(timer); resolve(); return; }
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    starting = null;
    readyInfo = null;
  }

  async function ensureStarted(config, { onWhipReady } = {}) {
    if (readyInfo) return readyInfo;
    if (starting) return starting;
    closed = false;
    starting = (async () => {
      const executable = resource('screensh-direct-publisher.exe');
      const obs = path.dirname(require.resolve('obs-studio-node/package.json'))
        .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
      const proc = child = spawn(executable, [], {
        cwd: obs, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let readyResolve, readyReject, settled = false;
      const readyPromise = new Promise((resolve, reject) => {
        readyResolve = v => { if (!settled) { settled = true; resolve(v); } };
        readyReject = e => { if (!settled) { settled = true; reject(e); } };
      });
      const startTimer = setTimeout(() => readyReject(Object.assign(Error('原生共享进程启动超时'), { fallback: true })),
        config?.sourceType === 'obs' ? 15000 : 5000);
      startTimer.unref?.();

      let rxBuf = Buffer.alloc(0);
      let stderr = '';
      proc.stderr.on('data', chunk => {
        stderr = (stderr + chunk).slice(-400);
        if (process.env.SCREENSH_TRACE === '1') process.stderr.write(chunk);
      });
      proc.stdout.on('data', chunk => {
        rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
        while (rxBuf.length >= 4) {
          const len = rxBuf.readUInt32LE(0);
          if (rxBuf.length < 4 + len) break;
          const raw = rxBuf.subarray(4, 4 + len).toString('utf8');
          rxBuf = rxBuf.subarray(4 + len);
          let msg;
          try { msg = JSON.parse(raw); } catch { continue; }
          if (msg.type === 'whipReady') {
            void Promise.resolve(onWhipReady?.(msg.whipUrl)).catch(error => {
              clearTimeout(startTimer);
              readyReject(error);
            });
          } else if (msg.type === 'ready') {
            clearTimeout(startTimer);
            readyInfo = {
              width: msg.width, height: msg.height, bitrate: msg.bitrate,
              actualEncoder: msg.actualEncoder, codec: msg.codec, captureBackend: msg.captureBackend,
            };
            statsTimer = setInterval(() => sendJson({ type: 'stats' }), 1000);
            statsTimer.unref?.();
            readyResolve(readyInfo);
          } else if (msg.type === 'fallback') {
            clearTimeout(startTimer);
            const err = Object.assign(Error(msg.reason || '原生共享不支持当前环境'), { fallback: true });
            if (!settled) readyReject(err);
            else onFallback?.(msg.reason);
          } else if (msg.type === 'stats') {
            if (Number.isFinite(msg.encodedFrames)) encodedFrames = msg.encodedFrames;
          } else if (msg.type === 'offer') {
            const entry = peers.get(msg.peerId);
            if (!entry) continue;
            void (async () => {
              try {
                if (entry.whip) {
                  const cleanSdp = stripWhipSdp(msg.sdp);
                  const resp = await fetch(entry.whipUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/sdp', Authorization: `Bearer ${entry.token}` },
                    body: cleanSdp,
                  });
                  if (!resp.ok) throw Error(`WHIP 推流协商失败 (${resp.status})`);
                  const loc = resp.headers.get('location');
                  if (loc) entry.whipResource = new URL(loc, entry.whipUrl).href;
                  const answerSdp = stripWhipSdp(await resp.text());
                  if (peers.get(msg.peerId) !== entry) return;
                  sendJson({ type: 'answerPeer', peerId: msg.peerId, sdp: answerSdp });
                  entry.resolve?.();
                  return;
                }
                const sdp = entry.loopback ? msg.sdp : await entry.advertise(msg.sdp);
                if (peers.get(msg.peerId) !== entry) return;
                entry.sendOffer({ id: msg.peerId, sdp });
              } catch (error) {
                entry.reject?.(error);
                entry.onEnd(error.message);
                void closePeer(msg.peerId);
              }
            })();
          } else if (msg.type === 'peerEnded') {
            const entry = peers.get(msg.peerId);
            if (entry) {
              entry.onEnd(msg.message || '媒体连接已中断');
              void closePeer(msg.peerId);
            }
          }
        }
      });
      proc.on('error', error => {
        clearTimeout(startTimer);
        readyReject(Object.assign(error, { fallback: true }));
      });
      proc.on('exit', code => {
        clearTimeout(startTimer);
        if (child === proc) child = null;
        if (!settled) {
          readyReject(Object.assign(Error(`原生共享进程退出（${code}）${stderr.trim() ? ' ' + stderr.trim() : ''}`), { fallback: true }));
        } else if (!closed) {
          for (const [id, entry] of [...peers]) {
            entry.onEnd('原生共享进程已退出');
            void closePeer(id);
          }
          onFallback?.('原生共享进程已退出');
        }
      });

      const res = config.resolution && config.resolution !== 'auto' ? config.resolution.split('x').map(Number) : [0, 0];
      const { recommendedVideoBitrate } = await import('../renderer/video-bitrate.mjs');
      const bitrate = config.maxBitrate || recommendedVideoBitrate(res[0] || 1920, res[1] || 1080, config.frameRate || 60);
      let previewGpu = '';
      try { previewGpu = await require('./direct-texture-bridge.cjs').getActiveGpuAdapterId(); } catch {}
      sendJson({
        type: 'start',
        sourceType: config.sourceType,
        sourceId: String(config.sourceId ?? ''),
        sourceHwnd: Number.isSafeInteger(config.sourceHwnd) && config.sourceHwnd > 0 ? config.sourceHwnd : 0,
        captureMethod: config.captureMethod || 'auto',
        videoEncoder: config.videoEncoder || 'nvenc',
        width: res[0] || 0,
        height: res[1] || 0,
        frameRate: config.frameRate || 60,
        bitrate,
        dynamicBitrate: config.dynamicBitrate !== false,
        shareAudio: config.shareAudio === true,
        audioBitrate: config.audioBitrate || 128,
        previewPipe: previewPipe || '',
        previewToken: previewToken ? previewToken.toString('utf8') : '',
        previewGpu,
      });

      try { return await readyPromise; }
      catch (error) { await stop(); throw error; }
    })();
    return starting;
  }

  async function openPeer({ peer, virtualIp, noTun, sendOffer, onEnd }) {
    const loopback = virtualIp === '127.0.0.1';
    let tunnel, advertise;
    if (!loopback) {
      const [{ createMediaTunnel }, { advertiseDirectShare }] = await imports();
      tunnel = createMediaTunnel(peer.virtualIp, noTun, {
        openTunnelScope: async ip => forwarder.open(ip),
        exposeTunnelPort: (...args) => forwarder.expose(...args),
        forwardTunnelPort: (...args) => forwarder.forward(...args, false),
        closeTunnelScope: id => forwarder.close(id),
      });
      advertise = sdp => advertiseDirectShare(tunnel, { type: 'offer', sdp }, virtualIp);
    }
    const entry = { peer, tunnel, loopback, advertise, sendOffer, onEnd };
    peers.set(peer.id, entry);
    sendJson({ type: 'openPeer', peerId: peer.id, loopback });
  }

  async function acceptPeer({ id, sdp }) {
    const entry = peers.get(id);
    if (!entry) return;
    if (!sdp || typeof sdp !== 'string' || sdp.length > 65536) {
      entry.onEnd('直连协商失败');
      void closePeer(id);
      return;
    }
    try {
      const remoteSdp = entry.loopback ? sdp : (await entry.tunnel.remoteDescription({ type: 'answer', sdp })).sdp;
      if (peers.get(id) !== entry) return;
      sendJson({ type: 'answerPeer', peerId: id, sdp: remoteSdp });
    } catch (error) {
      entry.onEnd(error.message);
      void closePeer(id);
    }
  }

  async function openWhipRelay({ id, whipUrl, token, onEnd }) {
    if (!child || closed) throw Error('原生直连共享未启动');
    await closePeer(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = peers.get(id);
        if (current) {
          void closePeer(id);
          reject(Error('网页分享推流协商超时'));
        }
      }, 10000);
      timer.unref?.();
      const entry = {
        whip: true,
        loopback: false,
        whipUrl,
        token,
        whipResource: null,
        onEnd: onEnd || (() => {}),
        resolve: () => { clearTimeout(timer); resolve(true); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
      peers.set(id, entry);
      sendJson({ type: 'openPeer', peerId: id, loopback: false, ignorePli: true });
    });
  }

  return {
    get active() { return !!child && !closed; },
    get encodedFrames() { return encodedFrames; },
    ensureStarted,
    openPeer,
    openWhipRelay,
    acceptPeer,
    closePeer,
    requestKeyframe() {
      if (!child || closed) return false;
      sendJson({ type: 'requestKeyframe' });
      return true;
    },
    // Tells the publisher which display an external OBS captures, so it can follow its SDR white level.
    setObsHdrReference({ monitorId, sdrWhite }) {
      sendJson({ type: 'obsReference', monitorId, sdrWhite });
    },
    updateBitrate(kbps) {
      if (!child || closed) return false;
      sendJson({ type: 'updateBitrate', bitrate: kbps });
      return true;
    },
    stop,
  };
}

function listNativeCaptureSources(displays = []) {
  const executable = resource('screensh-direct-publisher.exe');
  if (process.platform !== 'win32' || !fs.existsSync(executable)) return Promise.reject(Error('原生枚举组件不可用'));
  const obs = path.dirname(require.resolve('obs-studio-node/package.json'))
    .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return new Promise((resolve, reject) => {
    execFile(executable, ['--list-sources'], { cwd: obs, windowsHide: true, timeout: 2500, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const raw = JSON.parse(stdout);
        if (!Array.isArray(raw)) throw Error('无效的原生源列表');
        const sources = raw.map(item => {
          if (item.type === 'screen') {
            const display = displays.find(d =>
              Math.round(d.bounds.x * d.scaleFactor) === item.x && Math.round(d.bounds.y * d.scaleFactor) === item.y ||
              (d.bounds.x === item.x && d.bounds.y === item.y) ||
              (Math.round(d.size.width * d.scaleFactor) === item.width && Math.round(d.size.height * d.scaleFactor) === item.height)
            ) || (displays.length === 1 ? displays[0] : null);
            const name = `${item.name} (${item.width}×${item.height} 像素)`;
            return { id: item.id, type: 'screen', name, ...(display ? { displayId: String(display.id) } : {}) };
          }
          return { id: item.id, type: 'window', name: item.name, ...(item.hwnd ? { hwnd: item.hwnd } : {}) };
        });
        resolve(sources);
      } catch (parseErr) { reject(parseErr); }
    });
  });
}

module.exports = { createNativeDirectPublisher, hasNativeDirectPublisher, canUseNativeDirectPublisher, listNativeCaptureSources, stripWhipSdp };
