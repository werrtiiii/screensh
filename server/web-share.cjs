const express = require('express');
const http = require('node:http');
const https = require('node:https');
const { randomBytes, createHash, createHmac, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const derivePassword = promisify(scrypt);

function parseCookies(header) {
  const result = Object.create(null);
  if (typeof header !== 'string' || !header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try { result[key] = decodeURIComponent(val); } catch { result[key] = val; }
  }
  return result;
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function normalizeShareId(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[\\/]+/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

function shareLookupKey(rawId) {
  return normalizeShareId(rawId).toLowerCase();
}

function encodeDisplaySegment(shareId) {
  return String(shareId || '').replace(/[\s?#%"<>]/g, ch => encodeURIComponent(ch));
}

function renderWatchHtml(shareId) {
  const safeId = JSON.stringify(String(shareId || ''));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
  <title>ScreenSh 屏幕共享观看</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0e14;
      --panel: rgba(20, 25, 35, 0.88);
      --border: rgba(255, 255, 255, 0.1);
      --text: #eef2f7;
      --muted: #9aa5b5;
      --accent: #4c8dff;
      --accent-hover: #6aa0ff;
      --danger: #f05a5a;
      --ok: #3cd070;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; width: 100%; height: 100%;
      background: var(--bg); color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      overflow: hidden;
    }
    .stage {
      position: relative; width: 100%; height: 100%;
      display: flex; align-items: center; justify-content: center;
      background: radial-gradient(circle at center, #141a26 0%, #090c11 100%);
    }
    video {
      width: 100%; height: 100%;
      object-fit: contain;
      background: #000;
    }
    .hud-top {
      position: absolute; top: 14px; left: 16px; right: 16px;
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      pointer-events: none; z-index: 10;
      transition: opacity 0.25s ease;
    }
    .pill {
      pointer-events: auto;
      display: inline-flex; align-items: center; gap: 8px;
      padding: 7px 12px; border-radius: 999px;
      background: var(--panel); border: 1px solid var(--border);
      backdrop-filter: blur(10px);
      font-size: 13px; line-height: 1.2; color: var(--text);
      max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .dot {
      width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex: 0 0 auto;
    }
    .dot.live { background: var(--ok); box-shadow: 0 0 8px rgba(60, 208, 112, 0.7); }
    .dot.warn { background: #f2b84b; }
    .dot.err { background: var(--danger); }
    .hud-bottom {
      position: absolute; inset: auto 0 0;
      display: flex; align-items: center; justify-content: flex-end; gap: 4px;
      padding: 14px 12px 8px;
      color: #fff;
      background: linear-gradient(transparent, rgba(0, 0, 0, 0.68));
      pointer-events: none;
      z-index: 10; transition: opacity 0.2s ease;
    }
    .stage.idle { cursor: none; }
    .stage.idle .hud-top, .stage.idle .hud-bottom { opacity: 0; pointer-events: none; }
    .stage.idle .hud-bottom button, .stage.idle .hud-bottom input { pointer-events: none; }
    .hud-bottom .ctrl-btn {
      pointer-events: auto;
      display: grid; place-items: center;
      flex: 0 0 30px; width: 30px; height: 30px; padding: 0;
      border: 0; border-radius: 6px;
      background: transparent; color: inherit; cursor: pointer;
    }
    .hud-bottom .ctrl-btn.hidden { display: none; }
    .hud-bottom .ctrl-btn:hover { background: rgba(255, 255, 255, 0.16); }
    .hud-bottom .ctrl-btn:focus-visible, .hud-bottom input[type="range"]:focus-visible { outline: 2px solid #fff; outline-offset: 0; }
    .hud-bottom svg { display: block; width: 17px; height: 17px; }
    .hud-bottom input[type="range"] {
      pointer-events: auto;
      width: 78px; accent-color: #2563a6; cursor: pointer;
      margin: 0 4px 0 2px;
    }
    .btn {
      appearance: none; border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.06); color: var(--text);
      padding: 6px 11px; border-radius: 8px; font-size: 13px;
      cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.14); }
    .btn-primary { background: var(--accent); border-color: transparent; color: #fff; font-weight: 500; }
    .btn-primary:hover { background: var(--accent-hover); }
    .overlay {
      position: absolute; inset: 0; z-index: 20;
      display: flex; align-items: center; justify-content: center;
      padding: 20px; background: rgba(9, 12, 17, 0.86); backdrop-filter: blur(10px);
    }
    .overlay.hidden { display: none; }
    .card {
      width: 100%; max-width: 380px;
      background: #141923; border: 1px solid var(--border); border-radius: 16px;
      padding: 24px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
      text-align: center;
    }
    .card h2 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    .card p { margin: 0 0 18px; font-size: 14px; color: var(--muted); line-height: 1.5; }
    .field {
      width: 100%; padding: 10px 12px; border-radius: 10px;
      border: 1px solid var(--border); background: #0c1018; color: var(--text);
      font-size: 14px; outline: none; margin-bottom: 12px;
    }
    .field:focus { border-color: var(--accent); }
    .error-msg { color: var(--danger); font-size: 13px; margin: -4px 0 12px; min-height: 18px; }
    .hidden { display: none !important; }
    .stats-panel {
      position: absolute; right: 12px; bottom: 52px; z-index: 12;
      min-width: 190px; padding: 10px 12px; border-radius: 10px;
      background: var(--panel); border: 1px solid var(--border); backdrop-filter: blur(10px);
      font-size: 12px; line-height: 1.7; transition: opacity 0.2s ease;
    }
    .stats-panel dl { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 0 14px; }
    .stats-panel dt { color: var(--muted); }
    .stats-panel dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
    .stage.idle .stats-panel { opacity: 0; pointer-events: none; }
    @media (max-width: 600px) {
      .hud-top { top: 10px; left: 10px; right: 10px; }
      .pill { font-size: 12px; padding: 6px 10px; }
      .hud-bottom { padding: 10px 8px 6px; gap: 4px; }
      .hud-bottom input[type="range"] { width: 64px; }
    }
  </style>
</head>
<body>
  <div id="stage" class="stage">
    <video id="video" autoplay playsinline muted></video>
    <div class="hud-top">
      <div class="pill">
        <span id="statusDot" class="dot warn"></span>
        <span id="hostLabel">正在连接…</span>
      </div>
      <div class="pill">
        <span id="modeLabel">准备中</span>
      </div>
    </div>
    <div class="hud-bottom">
      <button id="btnStats" class="ctrl-btn" type="button" title="连接信息" aria-label="连接信息" aria-expanded="false">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20V10m6 10V4m6 16v-7m4 7H2"/></svg>
      </button>
      <button id="btnMute" class="ctrl-btn" type="button" title="取消静音" aria-label="取消静音">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4 6 8H3v8h3l5 4V4Z"/><path id="volumeIcon" d="m16 9 5 6m0-6-5 6"/></svg>
      </button>
      <input id="volumeRange" type="range" min="0" max="100" value="0" aria-label="播放音量" />
      <button id="btnPip" class="ctrl-btn" type="button" title="画中画" aria-label="画中画">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2"/><rect x="9" y="9" width="7" height="5" rx="1"/></svg>
      </button>
      <button id="btnFullscreen" class="ctrl-btn" type="button" title="全屏" aria-label="全屏">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path id="fullscreenIcon" d="M9 3H3v6m12-6h6v6M9 21H3v-6m12 6h6v-6"/></svg>
      </button>
    </div>

    <div id="statsPanel" class="stats-panel hidden" aria-live="off">
      <dl>
        <dt>分辨率</dt><dd id="stRes">—</dd>
        <dt>FPS</dt><dd id="stFps">—</dd>
        <dt>码率</dt><dd id="stBitrate">—</dd>
        <dt>丢包</dt><dd id="stLoss">—</dd>
        <dt>缓冲延迟</dt><dd id="stJitter">—</dd>
        <dt>往返时间</dt><dd id="stRtt">—</dd>
      </dl>
    </div>

    <div id="authOverlay" class="overlay hidden">
      <form id="authForm" class="card">
        <h2>需要访问密码</h2>
        <p id="authDesc">共享者设置了观看密码，请输入后观看屏幕共享。</p>
        <input id="passwordInput" class="field" type="password" placeholder="请输入观看密码" autocomplete="current-password" required />
        <div id="authError" class="error-msg"></div>
        <button class="btn btn-primary" type="submit" style="width:100%;justify-content:center;padding:10px;">进入观看</button>
      </form>
    </div>

    <div id="stateOverlay" class="overlay hidden">
      <div class="card">
        <h2 id="stateTitle">正在连接</h2>
        <p id="stateDesc">正在加载屏幕共享画面…</p>
        <button id="btnRetry" class="btn btn-primary hidden" type="button" style="width:100%;justify-content:center;padding:10px;">重新连接</button>
      </div>
    </div>
  </div>

  <script>
  (() => {
    const shareId = ${safeId};
    const base = '/watch/' + encodeURIComponent(shareId);
    const stage = document.getElementById('stage');
    const video = document.getElementById('video');
    const statusDot = document.getElementById('statusDot');
    const hostLabel = document.getElementById('hostLabel');
    const modeLabel = document.getElementById('modeLabel');
    const btnMute = document.getElementById('btnMute');
    const volumeIcon = document.getElementById('volumeIcon');
    const volumeRange = document.getElementById('volumeRange');
    const btnPip = document.getElementById('btnPip');
    const btnFullscreen = document.getElementById('btnFullscreen');
    const fullscreenIcon = document.getElementById('fullscreenIcon');
    const authOverlay = document.getElementById('authOverlay');
    const authForm = document.getElementById('authForm');
    const passwordInput = document.getElementById('passwordInput');
    const authError = document.getElementById('authError');
    const stateOverlay = document.getElementById('stateOverlay');
    const stateTitle = document.getElementById('stateTitle');
    const stateDesc = document.getElementById('stateDesc');
    const btnRetry = document.getElementById('btnRetry');

    let pc = null;
    let whepResource = null;
    let events = null;
    let ended = false;
    let idleTimer = null;
    let retryTimer = null;
    let keyframeTimers = [];
    let autoMuted = false;
    let lastVolume = 1;

    function canAutoHideHud() {
      return authOverlay.classList.contains('hidden') && stateOverlay.classList.contains('hidden');
    }

    function resetIdle() {
      stage.classList.remove('idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (canAutoHideHud()) {
          stage.classList.add('idle');
        }
      }, 2400);
    }
    ['mousemove', 'mousedown', 'touchstart', 'keydown', 'input'].forEach(ev => window.addEventListener(ev, resetIdle, { passive: true }));
    document.addEventListener('mouseleave', () => {
      clearTimeout(idleTimer);
      if (canAutoHideHud()) stage.classList.add('idle');
    });

    function setStatus(kind, hostText, modeText) {
      statusDot.className = 'dot ' + kind;
      if (hostText !== undefined) hostLabel.textContent = hostText;
      if (modeText !== undefined) modeLabel.textContent = modeText;
    }

    function showState(title, desc, canRetry = false) {
      clearTimeout(idleTimer);
      stage.classList.remove('idle');
      stateTitle.textContent = title;
      stateDesc.textContent = desc;
      btnRetry.classList.toggle('hidden', !canRetry);
      stateOverlay.classList.remove('hidden');
    }

    function hideOverlays() {
      authOverlay.classList.add('hidden');
      stateOverlay.classList.add('hidden');
      resetIdle();
    }

    function syncMuteUi() {
      const muted = video.muted || video.volume === 0;
      btnMute.title = muted ? '取消静音' : '静音';
      btnMute.setAttribute('aria-label', btnMute.title);
      volumeIcon.setAttribute('d', muted ? 'm16 9 5 6m0-6-5 6' : 'M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14');
      volumeRange.value = muted ? '0' : String(Math.round(video.volume * 100));
    }
    function syncFullscreenUi() {
      const active = document.fullscreenElement === stage;
      btnFullscreen.title = active ? '退出全屏' : '全屏';
      btnFullscreen.setAttribute('aria-label', btnFullscreen.title);
      fullscreenIcon.setAttribute('d', active
        ? 'M3 9h6V3m12 6h-6V3M3 15h6v6m12-6h-6v6'
        : 'M9 3H3v6m12-6h6v6M9 21H3v-6m12 6h6v-6');
    }
    document.addEventListener('fullscreenchange', syncFullscreenUi);
    btnMute.addEventListener('click', () => {
      autoMuted = false;
      if (video.muted || video.volume === 0) {
        video.muted = false;
        video.volume = lastVolume > 0 ? lastVolume : 1;
      } else {
        if (video.volume > 0) lastVolume = video.volume;
        video.muted = true;
      }
      syncMuteUi();
    });
    video.addEventListener('click', () => {
      if (autoMuted && video.muted) {
        autoMuted = false;
        video.muted = false;
        if (video.volume === 0) video.volume = lastVolume > 0 ? lastVolume : 1;
        syncMuteUi();
        video.play().catch(() => {});
      }
    });
    volumeRange.addEventListener('input', () => {
      autoMuted = false;
      const v = Number(volumeRange.value) / 100;
      if (v > 0) lastVolume = v;
      video.volume = v;
      video.muted = v === 0;
      syncMuteUi();
    });
    btnFullscreen.addEventListener('click', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else if (stage.requestFullscreen) await stage.requestFullscreen();
        else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      } catch {}
    });
    btnPip.addEventListener('click', async () => {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else if (video.requestPictureInPicture) await video.requestPictureInPicture();
      } catch {}
    });
    if (!document.pictureInPictureEnabled) btnPip.classList.add('hidden');

    function clearKeyframeTimers() {
      for (const timer of keyframeTimers) clearTimeout(timer);
      keyframeTimers = [];
    }

    function requestInitialKeyframes(peer) {
      clearKeyframeTimers();
      fetch(base + '/keyframe', { method: 'POST' }).catch(() => {});
      for (const delay of [900, 2200]) {
        const timer = setTimeout(() => {
          if (pc !== peer || ended || video.videoWidth > 0) return;
          fetch(base + '/keyframe', { method: 'POST' }).catch(() => {});
        }, delay);
        keyframeTimers.push(timer);
      }
    }

    function cleanupPlayback() {
      clearTimeout(retryTimer);
      retryTimer = null;
      clearKeyframeTimers();
      if (pc) {
        try { pc.close(); } catch {}
        pc = null;
      }
      if (whepResource) {
        const url = whepResource;
        whepResource = null;
        fetch(url, { method: 'DELETE', keepalive: true }).catch(() => {});
      }
      video.srcObject = null;
      video.removeAttribute('src');
      try { video.load(); } catch {}
    }

    function tryAutoPlay() {
      autoMuted = false;
      video.muted = false;
      syncMuteUi();
      video.play().catch(() => {
        video.muted = true;
        autoMuted = true;
        syncMuteUi();
        video.play().catch(() => {});
      });
    }

    video.addEventListener('loadeddata', () => {
      clearKeyframeTimers();
      resetIdle();
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setStatus('live', undefined, 'WebRTC · ' + video.videoWidth + '×' + video.videoHeight);
      }
    });
    video.addEventListener('playing', resetIdle);

    async function waitIceGathering(peer) {
      if (peer.iceGatheringState === 'complete') return;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 600);
        const onChange = () => {
          if (peer.iceGatheringState === 'complete') {
            clearTimeout(timer);
            peer.removeEventListener('icegatheringstatechange', onChange);
            resolve();
          }
        };
        peer.addEventListener('icegatheringstatechange', onChange);
      });
    }

    const viewerId = (() => {
      try {
        const bytes = new Uint8Array(12);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      } catch { return String(Date.now()) + Math.random().toString(16).slice(2, 10); }
    })();
    const viewerHeaders = extra => Object.assign({ 'X-Viewer-Id': viewerId }, extra || {});
    const WHEP_REASONS = {
      400: '服务器没有接受本次连接请求',
      401: '需要先输入观看密码',
      404: '共享画面还没有准备好',
      409: '共享画面暂时不可用',
      415: '浏览器的连接格式不被支持',
      429: '请求过于频繁',
      500: '服务器内部出错',
      502: '媒体服务暂时不可用',
      503: '媒体服务暂时不可用',
      504: '媒体服务响应超时',
    };
    const MAX_RETRY_DELAY = 15000;
    let retryCount = 0;
    let waitTimer = null;
    let statsTimer = null;
    let statsPrev = null;
    let statsTick = 0;
    let lastStats = null;
    const statsPanel = document.getElementById('statsPanel');
    const btnStats = document.getElementById('btnStats');
    const statsFields = {
      res: document.getElementById('stRes'), fps: document.getElementById('stFps'),
      bitrate: document.getElementById('stBitrate'), loss: document.getElementById('stLoss'),
      jitter: document.getElementById('stJitter'), rtt: document.getElementById('stRtt'),
    };

    class PlayError extends Error {
      constructor(kind, message, status) { super(message); this.kind = kind; this.status = status || 0; }
    }

    function fmt(value, digits, unit) {
      return Number.isFinite(value) ? value.toFixed(digits) + ' ' + unit : '—';
    }

    function renderStats(s) {
      statsFields.res.textContent = s && s.width ? s.width + '×' + s.height : '—';
      statsFields.fps.textContent = fmt(s && s.fps, 0, 'FPS');
      statsFields.bitrate.textContent = s && Number.isFinite(s.bitrateKbps)
        ? (s.bitrateKbps >= 1000 ? (s.bitrateKbps / 1000).toFixed(2) + ' Mbps' : s.bitrateKbps.toFixed(0) + ' kbps') : '—';
      statsFields.loss.textContent = fmt(s && s.lossPct, 1, '%');
      statsFields.jitter.textContent = fmt(s && s.bufferMs, 0, 'ms');
      statsFields.rtt.textContent = fmt(s && s.rttMs, 0, 'ms');
    }

    async function collectStats() {
      const peer = pc;
      if (!peer || peer.connectionState === 'closed' || typeof peer.getStats !== 'function') return null;
      const report = await peer.getStats();
      let inbound = null;
      let pair = null;
      report.forEach(r => {
        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
        if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded') && typeof r.currentRoundTripTime === 'number') pair = r;
      });
      if (!inbound) return null;
      const now = performance.now();
      const cur = {
        t: now, bytes: inbound.bytesReceived || 0, frames: inbound.framesDecoded || 0,
        lost: inbound.packetsLost || 0, recv: inbound.packetsReceived || 0,
        jbDelay: inbound.jitterBufferDelay || 0, jbCount: inbound.jitterBufferEmittedCount || 0,
      };
      const prev = statsPrev;
      statsPrev = cur;
      const out = {
        width: inbound.frameWidth || video.videoWidth || 0,
        height: inbound.frameHeight || video.videoHeight || 0,
        fps: typeof inbound.framesPerSecond === 'number' ? inbound.framesPerSecond : NaN,
        bitrateKbps: NaN, lossPct: NaN, bufferMs: NaN,
        rttMs: pair ? pair.currentRoundTripTime * 1000 : NaN,
      };
      if (prev && now > prev.t) {
        const dt = (now - prev.t) / 1000;
        out.bitrateKbps = Math.max(0, (cur.bytes - prev.bytes) * 8 / dt / 1000);
        if (!Number.isFinite(out.fps)) out.fps = Math.max(0, (cur.frames - prev.frames) / dt);
        const dLost = Math.max(0, cur.lost - prev.lost);
        const dRecv = Math.max(0, cur.recv - prev.recv);
        out.lossPct = dLost + dRecv > 0 ? dLost / (dLost + dRecv) * 100 : 0;
        const dCount = cur.jbCount - prev.jbCount;
        if (dCount > 0) out.bufferMs = (cur.jbDelay - prev.jbDelay) / dCount * 1000;
      }
      return out;
    }

    function stopStats() {
      clearInterval(statsTimer);
      statsTimer = null;
      statsPrev = null;
      lastStats = null;
      renderStats(null);
    }

    function startStats() {
      clearInterval(statsTimer);
      statsPrev = null;
      statsTick = 0;
      statsTimer = setInterval(async () => {
        try {
          const s = await collectStats();
          if (!s) return;
          lastStats = s;
          renderStats(s);
          statsTick++;
          if (statsTick % 5 === 0 && Number.isFinite(s.bitrateKbps)) {
            fetch(base + '/stats', {
              method: 'POST', keepalive: true,
              headers: viewerHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({
                bitrateKbps: Math.round(s.bitrateKbps),
                fps: Number.isFinite(s.fps) ? Math.round(s.fps) : null,
                lossPct: Number.isFinite(s.lossPct) ? Math.round(s.lossPct * 10) / 10 : null,
              }),
            }).catch(() => {});
          }
        } catch {}
      }, 1000);
    }

    btnStats.addEventListener('click', () => {
      const open = statsPanel.classList.toggle('hidden') === false;
      btnStats.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    function stopWaiting() {
      clearTimeout(waitTimer);
      waitTimer = null;
    }

    function showFull() {
      ended = true;
      cleanupPlayback();
      stopStats();
      setStatus('warn', undefined, '人数已满');
      showState('观看人数已满', '当前观看人数已达上限，请稍后点击“重新连接”再试。', true);
    }

    function showEnded(title, desc) {
      ended = true;
      stopWaiting();
      cleanupPlayback();
      stopStats();
      if (events) { events.close(); events = null; }
      setStatus('err', '共享已结束', '已停止');
      showState(title || '屏幕共享已结束', desc || '共享者已停止共享。如需继续观看，请向共享者要新的链接。', true);
    }

    function showNeedAuth() {
      cleanupPlayback();
      clearTimeout(idleTimer);
      stage.classList.remove('idle');
      stateOverlay.classList.add('hidden');
      setStatus('warn', undefined, '需要密码');
      authOverlay.classList.remove('hidden');
      passwordInput.focus();
    }

    // Host stopped sharing temporarily; poll until it comes back or the link ends.
    function showSuspended() {
      cleanupPlayback();
      stopStats();
      setStatus('warn', undefined, '等待恢复');
      showState('共享者暂时中断，等待恢复', '共享者重新开始共享后会自动恢复画面，无需刷新页面。', false);
      stopWaiting();
      const poll = async () => {
        waitTimer = null;
        if (ended) return;
        try {
          const res = await fetch(base + '/status', { cache: 'no-store' });
          const status = await res.json();
          if (!status.exists) { showEnded('屏幕共享已结束', '共享者已超过等待时间或停止了分享链接。如需继续观看，请向共享者要新的链接。'); return; }
          if (status.active) { retryCount = 0; hideOverlays(); startPlayback(); return; }
        } catch {}
        waitTimer = setTimeout(poll, 3000);
      };
      waitTimer = setTimeout(poll, 3000);
    }

    function describeFailure(err) {
      if (err.kind === 'server') return '无法连接到服务器，请检查网络。';
      if (err.kind === 'whep') {
        const meaning = WHEP_REASONS[err.status] || '服务器返回了异常结果';
        return '媒体连接请求被拒绝：' + meaning + '（状态码 ' + err.status + '）。';
      }
      if (err.kind === 'ice') return '媒体通道连接超时，UDP/TCP 端口可能不可达，可能被防火墙或代理拦截。请关闭代理或换网络；仍不行请联系服主检查媒体端口。';
      if (err.kind === 'unsupported') return '当前浏览器不支持 WebRTC，请换用新版 Chrome、Edge 或 Safari。';
      return err.message || '媒体连接失败。';
    }

    function scheduleReconnect(err) {
      if (ended || retryTimer) return;
      retryCount++;
      const delay = Math.min(MAX_RETRY_DELAY, 1000 * Math.pow(2, retryCount - 1));
      const label = '正在重连…（第 ' + retryCount + ' 次）';
      cleanupPlayback();
      stopStats();
      setStatus('warn', undefined, label);
      showState(label, (err ? describeFailure(err) + ' ' : '') + Math.round(delay / 1000) + ' 秒后自动重试，也可以点击“重新连接”。', true);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!ended) startPlayback();
      }, delay);
    }

    async function handlePlaybackError(err) {
      if (ended) return;
      if (err.kind === 'full') { showFull(); return; }
      if (err.kind === 'auth') { showNeedAuth(); return; }
      if (err.kind === 'gone' || err.kind === 'suspended') {
        try {
          const status = await (await fetch(base + '/status', { cache: 'no-store' })).json();
          if (status.exists && !status.active) { showSuspended(); return; }
          if (!status.exists) { showEnded(); return; }
        } catch {}
      }
      console.warn('[WebShare]', err.kind, err.message);
      scheduleReconnect(err);
    }

    async function startWebRtc() {
      cleanupPlayback();
      if (typeof RTCPeerConnection !== 'function') throw new PlayError('unsupported', '浏览器不支持 WebRTC');
      setStatus('warn', undefined, 'WebRTC · 握手中');
      const peer = new RTCPeerConnection({ iceServers: [] });
      pc = peer;
      const stream = new MediaStream();
      video.srcObject = stream;
      peer.addTransceiver('video', { direction: 'recvonly' });
      peer.addTransceiver('audio', { direction: 'recvonly' });
      peer.ontrack = ev => {
        stream.addTrack(ev.track);
        hideOverlays();
        tryAutoPlay();
      };

      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await waitIceGathering(peer);
      if (pc !== peer) return;

      let resp;
      try {
        resp = await fetch(base + '/whep', {
          method: 'POST',
          headers: viewerHeaders({ 'Content-Type': 'application/sdp' }),
          body: peer.localDescription.sdp,
        });
      } catch {
        throw new PlayError('server', '请求服务器失败');
      }
      if (!resp.ok) {
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 429 && data.code === 'viewer-limit') throw new PlayError('full', data.message || '观看人数已满');
        if (resp.status === 401) throw new PlayError('auth', '需要密码验证');
        if (resp.status === 503 && data.code === 'suspended') throw new PlayError('suspended', data.message);
        if (resp.status === 404 && data.code === 'not-found') throw new PlayError('gone', data.message);
        throw new PlayError('whep', 'WHEP 协商失败 (' + resp.status + ')', resp.status);
      }
      const loc = resp.headers.get('location');
      if (loc) whepResource = loc;
      const answerSdp = await resp.text();
      if (pc !== peer) return;
      await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          console.warn('[WebShare] WebRTC 连接超时（ICE）');
          reject(new PlayError('ice', 'ICE 连接超时'));
        }, 8000);
        const check = () => {
          if (pc !== peer) { clearTimeout(timeout); resolve(); return; }
          const connected = peer.connectionState
            ? peer.connectionState === 'connected'
            : (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed');
          const failed = peer.connectionState === 'failed' || peer.connectionState === 'closed' ||
            peer.iceConnectionState === 'failed' || peer.iceConnectionState === 'closed';
          if (connected) {
            clearTimeout(timeout);
            retryCount = 0;
            setStatus('live', undefined, video.videoWidth > 0 ? ('WebRTC · ' + video.videoWidth + '×' + video.videoHeight) : 'WebRTC · 已连接');
            hideOverlays();
            requestInitialKeyframes(peer);
            startStats();
            resolve();
          } else if (failed) {
            clearTimeout(timeout);
            reject(new PlayError('ice', 'WebRTC 连接失败'));
          }
        };
        peer.addEventListener('connectionstatechange', check);
        peer.addEventListener('iceconnectionstatechange', check);
        check();
      });

      peer.addEventListener('iceconnectionstatechange', () => {
        if (pc !== peer || ended) return;
        if (peer.iceConnectionState === 'disconnected' || peer.iceConnectionState === 'failed') {
          scheduleReconnect(new PlayError('ice', '连接中断'));
        }
      });
    }

    async function startPlayback() {
      if (ended) return;
      try {
        await startWebRtc();
      } catch (err) {
        if (ended) return;
        await handlePlaybackError(err instanceof PlayError ? err : new PlayError('other', err && err.message));
      }
    }

    btnRetry.addEventListener('click', () => {
      clearTimeout(retryTimer);
      retryTimer = null;
      stopWaiting();
      retryCount = 0;
      hideOverlays();
      if (ended || !events) {
        ended = false;
        init();
      } else {
        startPlayback();
      }
    });

    function connectEvents() {
      if (events) events.close();
      events = new EventSource(base + '/events?viewer=' + encodeURIComponent(viewerId));
      events.addEventListener('ended', () => showEnded());
      events.addEventListener('suspended', () => { if (!ended) showSuspended(); });
      events.addEventListener('resumed', () => {
        if (ended) return;
        stopWaiting();
        retryCount = 0;
        hideOverlays();
        startPlayback();
      });
    }

    async function init() {
      syncMuteUi();
      try {
        const res = await fetch(base + '/status', { cache: 'no-store' });
        const status = await res.json();
        if (!status.exists) {
          ended = true;
          setStatus('err', '当前未在分享', '未开启');
          showState('当前未在分享', '共享者尚未开启网页分享，或分享已结束。请向共享者确认链接。', true);
          return;
        }
        hostLabel.textContent = (status.hostName || '共享者') + (status.channelName ? ' · ' + status.channelName : '');
        if (status.needsAuth && !status.authenticated) {
          showNeedAuth();
          return;
        }
        hideOverlays();
        connectEvents();
        if (!status.active) { showSuspended(); return; }
        await startPlayback();
      } catch {
        setStatus('err', '连接服务器失败', '离线');
        showState('无法连接服务器', '请检查网络后点击“重新连接”。', true);
      }
    }

    authForm.addEventListener('submit', async ev => {
      ev.preventDefault();
      authError.textContent = '';
      try {
        const res = await fetch(base + '/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: passwordInput.value }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          authError.textContent = data.message || '密码错误';
          return;
        }
        authOverlay.classList.add('hidden');
        passwordInput.value = '';
        connectEvents();
        await startPlayback();
      } catch {
        authError.textContent = '验证失败，请检查网络后重试';
      }
    });

    window.addEventListener('beforeunload', () => {
      if (events) events.close();
      cleanupPlayback();
    });

    init();
  })();
  </script>
</body>
</html>`;
}

function createWebShare({
  app, members, io, getChannelName, getMediaMtxEndpoints,
  resumeWindowMs = 5 * 60 * 1000,
  maxViewers = 10,
  authMaxAttempts = 5,
  authWindowMs = 60 * 1000,
} = {}) {
  const sessionsById = new Map();
  const sessionByOwner = new Map();
  const sessionByKey = new Map();
  const authAttempts = new Map();
  const cookieSecret = randomBytes(32);
  let viewerSeq = 0;

  const sweepTimer = setInterval(() => sweepAuthAttempts(), Math.max(1000, Math.min(authWindowMs, 60000)));
  sweepTimer.unref?.();

  function sweepAuthAttempts(now = Date.now()) {
    for (const [key, list] of authAttempts) {
      while (list.length && now - list[0] >= authWindowMs) list.shift();
      if (!list.length) authAttempts.delete(key);
    }
  }

  // Returns 0 when allowed, otherwise the seconds to wait.
  function takeAuthAttempt(ip, session) {
    const now = Date.now();
    const key = `${ip || 'unknown'}|${shareLookupKey(session.shareId)}`;
    let list = authAttempts.get(key);
    if (!list) { list = []; authAttempts.set(key, list); }
    while (list.length && now - list[0] >= authWindowMs) list.shift();
    if (list.length >= authMaxAttempts) return Math.max(1, Math.ceil((authWindowMs - (now - list[0])) / 1000));
    list.push(now);
    return 0;
  }

  function cookieName(shareId) {
    return `screensh_watch_${createHash('sha256').update(shareLookupKey(shareId)).digest('hex').slice(0, 16)}`;
  }

  function signSessionToken(session) {
    return `${session.authEpoch}.${createHmac('sha256', cookieSecret).update(`${session.shareId}:${session.authEpoch}`).digest('base64url')}`;
  }

  function isAuthenticated(req, session) {
    if (!session.passwordHash) return true;
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[cookieName(session.shareId)];
    if (!token) return false;
    return safeEqualText(token, signSessionToken(session));
  }

  function sendEvent(session, name, data = {}) {
    for (const res of [...session.viewers]) {
      try { res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
    }
  }

  function broadcastViewerCount(session) {
    if (!session) return;
    io.to(session.ownerSocketId).emit('web-share-viewers', {
      shareId: session.shareId,
      count: session.whep.size,
    });
    scheduleStatsEmit(session);
  }

  function scheduleStatsEmit(session) {
    if (session.statsTimer) return;
    session.statsTimer = setTimeout(() => {
      session.statsTimer = null;
      io.to(session.ownerSocketId).emit('web-share-viewer-stats', {
        shareId: session.shareId,
        viewers: [...session.whep.values()].map(v => ({
          id: v.label,
          bitrateKbps: v.stats?.bitrateKbps ?? null,
          fps: v.stats?.fps ?? null,
          lossPct: v.stats?.lossPct ?? null,
        })),
      });
    }, 1000);
    session.statsTimer.unref?.();
  }

  function ownerLive(session) {
    const owner = members.get(session.ownerSocketId);
    return !!(owner?.isSharing && owner.channelId === session.channelId);
  }

  function suspendSession(session) {
    if (session.suspended) return;
    session.suspended = true;
    session.suspendedAt = Date.now();
    session.whep.clear();
    clearTimeout(session.resumeTimer);
    session.resumeTimer = setTimeout(() => destroySession(session, 'ended'), resumeWindowMs);
    session.resumeTimer.unref?.();
    sendEvent(session, 'suspended', { resumeWindowMs });
    broadcastViewerCount(session);
  }

  function resumeSession(session) {
    if (!session.suspended) return;
    session.suspended = false;
    session.suspendedAt = 0;
    clearTimeout(session.resumeTimer);
    session.resumeTimer = null;
    sendEvent(session, 'resumed', {});
  }

  // Lazily detect a session whose owner stopped sharing without going through stop-sharing.
  function refreshSession(session) {
    if (!session) return null;
    if (!session.suspended && !ownerLive(session)) suspendSession(session);
    return session;
  }

  function destroySession(session, reason = 'ended') {
    const key = session && shareLookupKey(session.shareId);
    if (!session || sessionsById.get(key) !== session) return;
    sessionsById.delete(key);
    if (sessionByOwner.get(session.ownerSocketId) === session) sessionByOwner.delete(session.ownerSocketId);
    if (sessionByKey.get(session.ownerKey) === session) sessionByKey.delete(session.ownerKey);
    clearTimeout(session.resumeTimer);
    clearTimeout(session.statsTimer);
    session.statsTimer = null;
    sendEvent(session, 'ended', { reason });
    for (const res of [...session.viewers]) { try { res.end(); } catch {} }
    session.viewers.clear();
    session.whep.clear();
  }

  // Explicit end: stop link, leave server, switch channel.
  function cleanupForMember(socketId, reason = 'ended') {
    const session = sessionByOwner.get(socketId);
    if (!session) return false;
    destroySession(session, reason);
    io.to(socketId).emit('web-share-updated', null);
    return true;
  }

  // Temporary interruption: keeps link and password for resumeWindowMs.
  function suspendForMember(socketId) {
    const session = sessionByOwner.get(socketId);
    if (!session) return false;
    suspendSession(session);
    return true;
  }

  function serializeForOwner(session) {
    if (!session) return null;
    return {
      shareId: session.shareId,
      path: `/watch/${encodeURIComponent(session.shareId)}`,
      displayPath: `/watch/${encodeDisplaySegment(session.shareId)}`,
      hasPassword: !!session.passwordHash,
      mode: session.mode,
      streamPath: session.streamPath,
      whipPath: session.mode === 'bridge' ? '/web-share/whip' : null,
      whipToken: session.mode === 'bridge' ? session.whipToken : null,
      viewers: session.whep.size,
      maxViewers,
      createdAt: session.createdAt,
    };
  }

  async function hashPassword(password) {
    if (password === undefined || password === null || password === '') return null;
    if (typeof password !== 'string' || !password.trim() || password.length > 128) {
      throw Error('分享密码需为 1 至 128 个字符，不能全为空格');
    }
    const salt = randomBytes(16).toString('hex');
    const hash = (await derivePassword(password, salt, 32)).toString('hex');
    return { salt, hash };
  }

  // Bind an existing (possibly suspended) session to the member's current socket and sharing state.
  function attachSession(session, socketId, user) {
    if (sessionByOwner.get(session.ownerSocketId) === session) sessionByOwner.delete(session.ownerSocketId);
    session.ownerSocketId = socketId;
    sessionByOwner.set(socketId, session);
    if (!user?.isSharing || !user.channelId) return session;
    session.channelId = user.channelId;
    if (user.relaySession) {
      session.mode = 'relay';
      session.streamPath = user.relaySession.path;
      session.whipToken = null;
    } else if (session.mode !== 'bridge') {
      session.mode = 'bridge';
      session.streamPath = `web-${randomBytes(12).toString('hex')}`;
      session.whipToken = randomBytes(24).toString('base64url');
    }
    resumeSession(session);
    return session;
  }

  async function createOrGetForMember({ socketId, user, password, regenerate = false }) {
    if (!user?.isSharing || !user.channelId) throw Error('请先开始屏幕共享再生成分享链接');
    const existing = sessionByOwner.get(socketId) || (user.key && sessionByKey.get(user.key)) || null;
    if (existing && !regenerate) {
      attachSession(existing, socketId, user);
      if (password !== undefined) {
        const nextPw = await hashPassword(password);
        existing.passwordSalt = nextPw?.salt || null;
        existing.passwordHash = nextPw?.hash || null;
        existing.authEpoch++;
      }
      return serializeForOwner(existing);
    }
    if (existing) destroySession(existing, 'regenerated');

    const pw = await hashPassword(password);
    let shareId = normalizeShareId(user.name) || randomBytes(12).toString('base64url');
    let lookupKey = shareLookupKey(shareId);
    const conflict = sessionsById.get(lookupKey);
    if (conflict && conflict.ownerKey !== (user.key || socketId)) {
      const suffix = normalizeShareId(String(user.memberId || '').slice(0, 4)) || randomBytes(2).toString('hex');
      shareId = `${shareId}-${suffix}`;
      lookupKey = shareLookupKey(shareId);
    }
    const mode = user.relaySession ? 'relay' : 'bridge';
    const streamPath = user.relaySession ? user.relaySession.path : `web-${randomBytes(12).toString('hex')}`;
    const whipToken = mode === 'bridge' ? randomBytes(24).toString('base64url') : null;
    const session = {
      shareId,
      ownerSocketId: socketId,
      ownerKey: user.key || socketId,
      channelId: user.channelId,
      mode,
      streamPath,
      whipToken,
      passwordSalt: pw?.salt || null,
      passwordHash: pw?.hash || null,
      authEpoch: 1,
      createdAt: Date.now(),
      viewers: new Set(),
      whep: new Map(),
      suspended: false,
      suspendedAt: 0,
      resumeTimer: null,
      statsTimer: null,
      lastKeyframeAt: 0,
    };
    sessionsById.set(lookupKey, session);
    sessionByOwner.set(socketId, session);
    sessionByKey.set(session.ownerKey, session);
    return serializeForOwner(session);
  }

  // Called by a new client after (re)starting a share, or by the server after a seamless reconnect.
  function resumeForMember({ socketId, user }) {
    if (!user?.isSharing || !user.channelId) return null;
    const session = sessionByOwner.get(socketId) || (user.key && sessionByKey.get(user.key));
    if (!session) return null;
    if (session.channelId !== user.channelId) {
      destroySession(session, 'ended');
      return null;
    }
    attachSession(session, socketId, user);
    return serializeForOwner(session);
  }

  async function updatePasswordForMember(socketId, password) {
    const session = sessionByOwner.get(socketId);
    if (!session) throw Error('当前没有有效的网页分享');
    const pw = await hashPassword(password);
    session.passwordSalt = pw?.salt || null;
    session.passwordHash = pw?.hash || null;
    session.authEpoch++;
    return serializeForOwner(session);
  }

  function proxyMediaRequest(req, res, targetUrl, rewriteLocationPrefix, hooks = {}) {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const headers = {};
    for (const key of ['content-type', 'content-length', 'accept', 'if-match', 'range']) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }
    const proxyReq = transport.request(parsed, { method: req.method, headers, timeout: 15000 }, proxyRes => {
      const outHeaders = { ...proxyRes.headers };
      delete outHeaders['transfer-encoding'];
      hooks.onResponse?.(proxyRes);
      if (rewriteLocationPrefix && typeof outHeaders.location === 'string') {
        const idx = outHeaders.location.lastIndexOf(rewriteLocationPrefix.endsWith('/whep') ? '/whep' : '/whip');
        if (idx >= 0) {
          outHeaders.location = rewriteLocationPrefix + outHeaders.location.slice(idx + 5);
        }
      }
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    });
    proxyReq.on('timeout', () => {
      proxyReq.destroy(Error('Media upstream timeout'));
    });
    proxyReq.on('error', () => {
      hooks.onError?.();
      if (!res.headersSent) res.status(502).json({ ok: false, message: '媒体服务暂不可用' });
      else res.end();
    });
    req.pipe(proxyReq);
  }

  function lookupSession(req) {
    return refreshSession(sessionsById.get(shareLookupKey(req.params.shareId)));
  }

  function requireAuthorizedSession(req, res, { allowSuspended = false } = {}) {
    const session = lookupSession(req);
    if (!session) {
      res.status(404).json({ ok: false, code: 'not-found', message: '分享链接不存在或已结束' });
      return null;
    }
    if (!isAuthenticated(req, session)) {
      res.status(401).json({ ok: false, code: 'auth', message: '需要密码验证' });
      return null;
    }
    if (session.suspended && !allowSuspended) {
      res.status(503).json({ ok: false, code: 'suspended', message: '共享者暂时中断，等待恢复' });
      return null;
    }
    return session;
  }

  function viewerIdOf(req) {
    const raw = String(req.headers['x-viewer-id'] || '').trim();
    return /^[A-Za-z0-9_-]{6,64}$/.test(raw) ? raw : '';
  }

  function releaseViewer(session, predicate) {
    let removed = false;
    for (const [key, entry] of session.whep) {
      if (predicate(entry)) { session.whep.delete(key); removed = true; }
    }
    if (removed) broadcastViewerCount(session);
  }

  app.get('/watch/:shareId', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('html').send(renderWatchHtml(req.params.shareId));
  });

  app.get('/watch/:shareId/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const session = lookupSession(req);
    if (!session) return res.json({ exists: false, active: false });
    const owner = members.get(session.ownerSocketId);
    const authenticated = isAuthenticated(req, session);
    return res.json({
      exists: true,
      active: !session.suspended,
      suspended: !!session.suspended,
      resumeDeadline: session.suspended ? session.suspendedAt + resumeWindowMs : 0,
      needsAuth: !!session.passwordHash,
      authenticated,
      hostName: owner?.name || '',
      channelName: owner ? (getChannelName?.(owner.channelId) || '') : '',
      viewers: session.whep.size,
      maxViewers,
      full: session.whep.size >= maxViewers,
      webrtcAvailable: true,
    });
  });

  app.post('/watch/:shareId/auth', express.json({ limit: '8kb' }), async (req, res) => {
    const session = lookupSession(req);
    if (!session) {
      return res.status(404).json({ ok: false, message: '分享链接不存在或已结束' });
    }
    if (!session.passwordHash) return res.json({ ok: true });
    const wait = takeAuthAttempt(req.ip, session);
    if (wait) {
      res.set('Retry-After', String(wait));
      return res.status(429).json({ ok: false, code: 'rate-limited', message: '尝试次数过多，请 1 分钟后再试' });
    }
    const input = typeof req.body?.password === 'string' ? req.body.password : '';
    const actual = (await derivePassword(input, session.passwordSalt, 32)).toString('hex');
    if (!safeEqualText(actual, session.passwordHash)) {
      return res.status(403).json({ ok: false, message: '密码错误' });
    }
    const token = signSessionToken(session);
    const secureFlag = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${cookieName(session.shareId)}=${encodeURIComponent(token)}; Path=/watch/${encodeURIComponent(session.shareId)}; HttpOnly; SameSite=Lax${secureFlag}`);
    return res.json({ ok: true });
  });

  app.get('/watch/:shareId/events', (req, res) => {
    const session = requireAuthorizedSession(req, res, { allowSuspended: true });
    if (!session) return;
    const viewerId = viewerIdOf(req);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
    });
    res.write('event: connected\ndata: {}\n\n');
    if (session.suspended) res.write(`event: suspended\ndata: ${JSON.stringify({ resumeWindowMs })}\n\n`);
    res.viewerId = viewerId;
    session.viewers.add(res);
    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch {}
    }, 20000);
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(heartbeat);
      session.viewers.delete(res);
      // The page is gone: free its media slot even if the WHEP DELETE never arrived.
      if (viewerId && ![...session.viewers].some(v => v.viewerId === viewerId)) {
        releaseViewer(session, entry => entry.viewerId === viewerId);
      }
    });
  });

  app.use('/watch/:shareId/whep', (req, res) => {
    const session = requireAuthorizedSession(req, res);
    if (!session) return;
    const { webrtcOrigin } = getMediaMtxEndpoints();
    const suffix = req.url === '/' ? '' : req.url;
    const targetUrl = `${webrtcOrigin}/${encodeURIComponent(session.streamPath)}/whep${suffix}`;
    const prefix = `/watch/${encodeURIComponent(session.shareId)}/whep`;
    const hooks = {};
    if (req.method === 'POST' && suffix === '') {
      const viewerId = viewerIdOf(req) || `anon-${++viewerSeq}-${randomBytes(4).toString('hex')}`;
      // The same page reconnecting replaces its own old slot instead of counting twice.
      releaseViewer(session, entry => entry.viewerId === viewerId);
      if (session.whep.size >= maxViewers) {
        return res.status(429).json({ ok: false, code: 'viewer-limit', message: '观看人数已满，请稍后再试' });
      }
      const slot = `pending-${++viewerSeq}`;
      const entry = { viewerId, label: `观众 ${viewerSeq}`, resource: null, stats: null, createdAt: Date.now() };
      session.whep.set(slot, entry);
      broadcastViewerCount(session);
      hooks.onResponse = proxyRes => {
        if (proxyRes.statusCode >= 200 && proxyRes.statusCode < 300 && session.whep.get(slot) === entry) {
          const loc = String(proxyRes.headers.location || '');
          entry.resource = loc.slice(loc.lastIndexOf('/') + 1) || slot;
        } else if (session.whep.get(slot) === entry) {
          session.whep.delete(slot);
          broadcastViewerCount(session);
        }
      };
      hooks.onError = () => {
        if (session.whep.get(slot) === entry) { session.whep.delete(slot); broadcastViewerCount(session); }
      };
    } else if (req.method === 'DELETE' && suffix) {
      const resource = decodeURIComponent(suffix.replace(/^\//, '').split('?')[0]);
      releaseViewer(session, entry => entry.resource === resource);
    }
    proxyMediaRequest(req, res, targetUrl, prefix, hooks);
  });

  app.post('/watch/:shareId/stats', express.json({ limit: '2kb' }), (req, res) => {
    const session = requireAuthorizedSession(req, res, { allowSuspended: true });
    if (!session) return;
    const viewerId = viewerIdOf(req);
    const num = (v, max) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.max(0, Math.min(max, Math.round(Number(v) * 10) / 10)) : null);
    if (viewerId) {
      for (const entry of session.whep.values()) {
        if (entry.viewerId !== viewerId) continue;
        entry.stats = {
          bitrateKbps: num(req.body?.bitrateKbps, 1e6),
          fps: num(req.body?.fps, 1000),
          lossPct: num(req.body?.lossPct, 100),
        };
      }
      scheduleStatsEmit(session);
    }
    res.status(204).end();
  });

  app.post('/watch/:shareId/keyframe', (req, res) => {
    const session = requireAuthorizedSession(req, res);
    if (!session) return;
    if (session.mode === 'bridge') {
      const now = Date.now();
      if (now - (session.lastKeyframeAt || 0) >= 700) {
        session.lastKeyframeAt = now;
        io.to(session.ownerSocketId).emit('web-share-keyframe-requested', { shareId: session.shareId });
      }
    }
    res.status(204).end();
  });

  app.use('/web-share/whip', (req, res) => {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    let matched = null;
    if (token) {
      for (const session of sessionsById.values()) {
        if (session.mode === 'bridge' && session.whipToken && safeEqualText(token, session.whipToken)) {
          matched = session;
          break;
        }
      }
    }
    const owner = matched && members.get(matched.ownerSocketId);
    if (!matched || !owner?.isSharing || owner.channelId !== matched.channelId) {
      return res.status(401).json({ ok: false, message: '无效或已过期的网页分享推流令牌' });
    }
    const { webrtcOrigin } = getMediaMtxEndpoints();
    const suffix = req.url === '/' ? '' : req.url;
    const targetUrl = `${webrtcOrigin}/${encodeURIComponent(matched.streamPath)}/whip${suffix}`;
    proxyMediaRequest(req, res, targetUrl, '/web-share/whip');
  });

  // Sweep slots whose page vanished without closing its event stream or sending DELETE.
  const slotTimer = setInterval(() => {
    const now = Date.now();
    for (const session of sessionsById.values()) {
      if (session.suspended) continue;
      releaseViewer(session, e => now - e.createdAt > 30000 && e.viewerId &&
        ![...session.viewers].some(v => v.viewerId === e.viewerId));
    }
  }, 15000);
  slotTimer.unref?.();

  return {
    createOrGetForMember,
    updatePasswordForMember,
    resumeForMember,
    cleanupForMember,
    suspendForMember,
    getForMember(socketId) {
      const session = sessionByOwner.get(socketId);
      return session ? serializeForOwner(refreshSession(session)) : null;
    },
    maxViewers,
    authAttemptCount: () => authAttempts.size,
    sweepAuthAttempts,
    closeAll() {
      clearInterval(sweepTimer);
      clearInterval(slotTimer);
      for (const session of [...sessionsById.values()]) destroySession(session, 'server-closed');
    },
  };
}

module.exports = { createWebShare };
