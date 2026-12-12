// 独立 Electron 观看端宿主：加载真实 NativeDirectView + createDirectDecodedPort + createDirectTextureBridge + screensh-direct-webrtc.exe。
const { app, BrowserWindow, screen, ipcMain, MessageChannelMain } = require('electron');
const net = require('node:net');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { encode, decoder } = require('../weak-network/wire.cjs');

const root = path.resolve(__dirname, '../../..');
const gpuEnabled = process.env.AV_SYNC_GPU !== '0';
const volume = Number(process.env.AV_SYNC_VOLUME ?? 0.05);

app.setPath('userData', process.env.AV_SYNC_PROFILE);
require(path.join(root, 'main/realtime-policy.cjs')).configureRealtimeScheduling(app.commandLine);
for (const flag of ['disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows']) {
  app.commandLine.appendSwitch(flag);
}
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!gpuEnabled) app.disableHardwareAcceleration();
app.on('window-all-closed', () => app.quit());

const { createDirectDecodedPort } = require(path.join(root, 'main/direct-decoded-port.cjs'));
const { createDirectWebrtc } = require(path.join(root, 'main/direct-decoder.cjs'));
const { createDirectTextureBridge, getActiveGpuAdapterId } = require(path.join(root, 'main/direct-texture-bridge.cjs'));

app.whenReady().then(async () => {
  const x = Math.max(...screen.getAllDisplays().map(({ bounds }) => bounds.x + bounds.width)) + 100;
  // 不设 skipTaskbar:true，放屏幕外且 showInactive 避免弹窗干扰桌面
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    x,
    y: 0,
    frame: false,
    show: false,
    title: 'ScreenSh AV-Sync Viewer',
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'viewer-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  win.on('page-title-updated', event => event.preventDefault());

  const socket = net.connect(Number(process.env.AV_SYNC_PORT), '127.0.0.1');
  const sendMsg = (obj) => {
    if (!socket.destroyed) socket.write(encode(obj));
  };
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) sendMsg({ event: { kind: 'renderer-log', level, message } });
  });

  let activeWatch = null;
  let latestStats = null;
  let noiseFloor = 0;
  let noiseStartAt = 0;
  let audioArmed = false;
  let lastAudioPulseAt = -Infinity;
  let lastDecodedAudioAt = -Infinity;
  let lastDecodedVideoAt = -Infinity;
  let prevY = 255;

  ipcMain.on('av-sync-clock-ping', event => {
    event.returnValue = performance.now();
  });

  ipcMain.on('av-sync-event', (_event, ev) => {
    sendMsg({ event: ev });
  });

  ipcMain.handle('open-native-direct-watch', async (event, { id, sdp, host }) => {
    const { port1, port2 } = new MessageChannelMain();
    const bridge = gpuEnabled ? createDirectTextureBridge(event.sender) : null;
    const gpuId = bridge ? await getActiveGpuAdapterId() : '';
    let transport = null;
    let playout = null;
    let closed = false;
    let pollTimer = null;
    const statsWaiters = [];
    let maxPeakForPort = 0;

    const fail = error => {
      if (closed) return;
      if (!event.sender.isDestroyed()) {
        event.sender.send('native-direct-ended', { id, message: error.message });
      }
      sendMsg({ event: { kind: 'viewer-error', message: error.message } });
    };

    const sendTexture = bridge ? (frame => {
      if (closed || event.sender.isDestroyed()) {
        transport?.releaseTexture(frame.texture.handle);
        playout?.acknowledgeVideo();
        return;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        transport?.releaseTexture(frame.texture.handle);
      };
      void bridge(id, frame, release).then(
        () => playout?.acknowledgeVideo(),
        error => {
          console.warn('[AV-Sync viewer] CPU fallback:', error.message);
          release();
          playout?.disableGpu();
          playout?.acknowledgeVideo();
        },
      );
    }) : undefined;

    let answerResolver, answerRejecter;
    const answerPromise = new Promise((resolve, reject) => {
      answerResolver = resolve;
      answerRejecter = reject;
    });

    function schedulePoll() {
      if (closed) return;
      pollTimer = setTimeout(() => {
        if (closed || !transport) return;
        statsWaiters.push({ kind: 'poll', sentAt: performance.now() });
        transport.stats();
      }, 2);
    }

    function handleStatsFrame(rawStats) {
      const recvAt = performance.now();
      const waiter = statsWaiters.shift() || { kind: 'port', sentAt: recvAt };
      const t = (waiter.sentAt + recvAt) / 2;
      const statsRttMs = recvAt - waiter.sentAt;
      const peak = rawStats.nativeAudioPeak ?? 0;
      maxPeakForPort = Math.max(maxPeakForPort, peak);
      latestStats = {
        t,
        targetMs: rawStats.nativeAudioTargetMs ?? null,
        queuedMs: rawStats.nativeAudioQueuedMs ?? null,
        underruns: rawStats.nativeAudioUnderruns ?? null,
        discarded: rawStats.nativeAudioDiscardedFrames ?? null,
        played: rawStats.nativeAudioFramesPlayed ?? null,
        audioPackets: rawStats.audioPacketsReceived ?? null,
        audioSamples: rawStats.audioSamplesReceived ?? null,
        framesDecoded: rawStats.ffmpegFramesDecoded ?? null,
        framesDropped: rawStats.webrtcFramesDropped ?? null,
        rttMs: rawStats.rttMs ?? null,
        senderDiag: rawStats.senderDiag ?? null,
      };

      if (rawStats.nativeAudioTargetMs !== undefined) {
        if (!noiseStartAt && (rawStats.nativeAudioFramesPlayed || 0) > 0) {
          noiseStartAt = recvAt;
        }
        if (noiseStartAt && !audioArmed) {
          if (recvAt - noiseStartAt < 500) {
            noiseFloor = Math.max(noiseFloor, peak);
          } else {
            audioArmed = true;
            sendMsg({ event: { kind: 'audio-armed', t: recvAt, noiseFloor, targetMs: rawStats.nativeAudioTargetMs } });
          }
        }
        const threshold = Math.max(0.0008, noiseFloor * 10);
        if (audioArmed && peak >= threshold && (t - lastAudioPulseAt >= 180)) {
          lastAudioPulseAt = t;
          sendMsg({
            event: {
              kind: 'audio-pulse',
              t,
              peak,
              noiseFloor,
              threshold,
              targetMs: rawStats.nativeAudioTargetMs,
              queuedMs: rawStats.nativeAudioQueuedMs,
              underruns: rawStats.nativeAudioUnderruns,
              discarded: rawStats.nativeAudioDiscardedFrames,
              played: rawStats.nativeAudioFramesPlayed,
              statsRttMs,
            },
          });
        }
      }

      if (waiter.kind === 'poll') {
        schedulePoll();
        return null;
      }
      const statsForPort = { ...rawStats, nativeAudioPeak: maxPeakForPort };
      maxPeakForPort = 0;
      return statsForPort;
    }

    playout = createDirectDecodedPort(port1, sdp, () => transport?.requestKeyframe(), fail, sendTexture, decodedPortOnFrame => {
      transport = createDirectWebrtc(sdp, {
        loopback: host === '127.0.0.1',
        gpu: !!bridge,
        gpuId,
        onAnswer: answerSdp => {
          answerResolver(answerSdp);
          schedulePoll();
        },
        onFailure: err => {
          answerRejecter(err);
          fail(err);
        },
        onFrame: frame => {
          if (frame.stats) {
            const portStats = handleStatsFrame(frame.stats);
            if (portStats) decodedPortOnFrame({ stats: portStats });
            return;
          }
          if (frame.format === 3) {
            // --disable-native-audio 校准模式：直接检测解码出的 PCM 帧峰值及 sourceUs
            const t = performance.now();
            const floats = new Float32Array(frame.data.buffer, frame.data.byteOffset, frame.width * frame.height);
            let peak = 0;
            for (let i = 0; i < floats.length; i++) {
              const v = Math.abs(floats[i]);
              if (v > peak) peak = v;
            }
            if (peak >= 0.005 && t - lastDecodedAudioAt >= 180) {
              lastDecodedAudioAt = t;
              sendMsg({
                event: {
                  kind: 'audio-decoded',
                  t,
                  sourceUs: frame.sourceUs ?? null,
                  timestampUs: frame.timestampUs,
                  peak,
                },
              });
            }
            decodedPortOnFrame(frame);
            return;
          }
          if ((frame.format === 1 || frame.format === 2) && frame.data) {
            // --no-gpu 校准模式：检查 YUV 帧左上角 (32, 32) 亮度判断变色首帧 sourceUs
            const t = performance.now();
            const stride = frame.width;
            const y = frame.data[32 * stride + 32];
            if (prevY < 60 && y > 110 && t - lastDecodedVideoAt >= 180) {
              lastDecodedVideoAt = t;
              sendMsg({
                event: {
                  kind: 'video-decoded',
                  t,
                  sourceUs: frame.sourceUs ?? null,
                  decodedAtMs: frame.decodedAtMs ?? null,
                  timestampUs: frame.timestampUs,
                  lumaY: y,
                },
              });
            }
            prevY = y;
          }
          decodedPortOnFrame(frame);
        },
      });
      return {
        requestKeyframe: () => transport.requestKeyframe(),
        stats: () => {
          statsWaiters.push({ kind: 'port', sentAt: performance.now() });
          transport.stats();
        },
        setAudioVolume: gain => transport.setAudioVolume(gain),
        releaseTexture: handle => transport.releaseTexture(handle),
        close: () => {
          closed = true;
          clearTimeout(pollTimer);
          transport.close();
        },
      };
    });

    activeWatch = {
      id,
      close: () => {
        closed = true;
        clearTimeout(pollTimer);
        playout?.close();
      },
    };

    const answerSdp = await answerPromise;
    event.sender.postMessage('native-direct-port', id, [port2]);
    return answerSdp;
  });

  ipcMain.handle('close-native-direct-watch', () => {
    activeWatch?.close();
    activeWatch = null;
  });

  await win.loadFile(path.join(__dirname, 'viewer.html'));
  win.showInactive();

  socket.on('data', decoder(async message => {
    if (message.type === 'start-watch') {
      try {
        const answerSdp = await win.webContents.executeJavaScript(
          `window.__startWatch(${JSON.stringify({ offer: message.offer, host: message.host, volume })})`
        );
        socket.write(encode({ id: message.id, ok: true, answerSdp }));
      } catch (error) {
        socket.write(encode({ id: message.id, ok: false, error: error.message }));
      }
    } else if (message.type === 'query-stats') {
      const viewStats = await win.webContents.executeJavaScript('window.__readViewStats?.() || null').catch(() => null);
      socket.write(encode({ id: message.id, ok: true, nativeStats: latestStats, viewStats }));
    } else if (message.type === 'clock-ping') {
      socket.write(encode({ id: message.id, ok: true, mainPerfMs: performance.now() }));
    } else if (message.type === 'close') {
      activeWatch?.close();
      socket.end();
      win.close();
    }
  }));

  socket.on('error', () => { activeWatch?.close(); win.close(); });
  socket.on('close', () => { activeWatch?.close(); win.close(); });
  socket.write(encode({ ready: true }));
});
