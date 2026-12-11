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

    async function startWebRtc() {
      cleanupPlayback();
      if (typeof RTCPeerConnection !== 'function') throw new Error('浏览器不支持 WebRTC');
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

      const resp = await fetch(base + '/whep', {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: peer.localDescription.sdp,
      });
      if (!resp.ok) throw new Error('WHEP 协商失败 (' + resp.status + ')');
      const loc = resp.headers.get('location');
      if (loc) whepResource = loc;
      const answerSdp = await resp.text();
      if (pc !== peer) return;
      await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          console.warn('[WebShare] WebRTC UDP 连接超时，请检查网络或代理设置');
          reject(new Error('连接超时，请检查网络，或关闭代理后重试'));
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
            setStatus('live', undefined, video.videoWidth > 0 ? ('WebRTC · ' + video.videoWidth + '×' + video.videoHeight) : 'WebRTC · 已连接');
            hideOverlays();
            requestInitialKeyframes(peer);
            resolve();
          } else if (failed) {
            clearTimeout(timeout);
            reject(new Error('WebRTC 连接失败'));
          }
        };
        peer.addEventListener('connectionstatechange', check);
        peer.addEventListener('iceconnectionstatechange', check);
        check();
      });

      peer.addEventListener('iceconnectionstatechange', () => {
        if (pc !== peer || ended) return;
        if (peer.iceConnectionState === 'disconnected' || peer.iceConnectionState === 'failed') {
          setStatus('warn', undefined, 'WebRTC · 重连中');
          scheduleRetry();
        }
      });
    }

    function scheduleRetry() {
      if (ended || retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!ended) startPlayback();
      }, 1600);
    }

    async function startPlayback() {
      if (ended) return;
      try {
        await startWebRtc();
      } catch (err) {
        if (ended) return;
        setStatus('err', undefined, 'WebRTC · 失败');
        showState('WebRTC 连接失败', err.message || '无法建立媒体连接', true);
      }
    }

    btnRetry.addEventListener('click', () => {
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
      events = new EventSource(base + '/events');
      events.addEventListener('ended', () => {
        ended = true;
        cleanupPlayback();
        if (events) { events.close(); events = null; }
        setStatus('err', '共享已结束', '已停止');
        showState('屏幕共享已结束', '共享者已停止共享，稍后可点击重新连接。', true);
      });
    }

    async function init() {
      syncMuteUi();
      try {
        const res = await fetch(base + '/status', { cache: 'no-store' });
        const status = await res.json();
        if (!status.exists || !status.active) {
          ended = true;
          setStatus('err', '当前未在分享', '未开启');
          showState('当前未在分享', '共享者尚未开启网页分享或已停止共享。', true);
          return;
        }
        hostLabel.textContent = (status.hostName || '共享者') + (status.channelName ? ' · ' + status.channelName : '');
        if (status.needsAuth && !status.authenticated) {
          clearTimeout(idleTimer);
          stage.classList.remove('idle');
          setStatus('warn', undefined, '需要密码');
          authOverlay.classList.remove('hidden');
          passwordInput.focus();
          return;
        }
        hideOverlays();
        connectEvents();
        await startPlayback();
      } catch {
        setStatus('err', '连接服务器失败', '离线');
        showState('连接失败', '无法连接到服务器，请检查网络后重试。', true);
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
        authError.textContent = '验证失败，请重试';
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

function createWebShare({ app, members, io, getChannelName, getMediaMtxEndpoints }) {
  const sessionsById = new Map();
  const sessionByOwner = new Map();
  const cookieSecret = randomBytes(32);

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

  function broadcastViewerCount(session) {
    if (!session) return;
    io.to(session.ownerSocketId).emit('web-share-viewers', {
      shareId: session.shareId,
      count: session.viewers.size,
    });
  }

  function destroySession(session, reason = 'ended') {
    const key = session && shareLookupKey(session.shareId);
    if (!session || !sessionsById.has(key)) return;
    sessionsById.delete(key);
    if (sessionByOwner.get(session.ownerSocketId) === session) {
      sessionByOwner.delete(session.ownerSocketId);
    }
    for (const res of [...session.viewers]) {
      try {
        res.write(`event: ended\ndata: ${JSON.stringify({ reason })}\n\n`);
        res.end();
      } catch {}
    }
    session.viewers.clear();
  }

  function cleanupForMember(socketId, reason = 'ended') {
    const session = sessionByOwner.get(socketId);
    if (!session) return false;
    destroySession(session, reason);
    io.to(socketId).emit('web-share-updated', null);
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
      viewers: session.viewers.size,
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

  async function createOrGetForMember({ socketId, user, password, regenerate = false }) {
    if (!user?.isSharing || !user.channelId) throw Error('请先开始屏幕共享再生成分享链接');
    let existing = sessionByOwner.get(socketId);
    if (existing && !regenerate) {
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
    if (conflict && conflict.ownerSocketId !== socketId) {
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
      channelId: user.channelId,
      mode,
      streamPath,
      whipToken,
      passwordSalt: pw?.salt || null,
      passwordHash: pw?.hash || null,
      authEpoch: 1,
      createdAt: Date.now(),
      viewers: new Set(),
    };
    sessionsById.set(lookupKey, session);
    sessionByOwner.set(socketId, session);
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

  function proxyMediaRequest(req, res, targetUrl, rewriteLocationPrefix) {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const headers = {};
    for (const key of ['content-type', 'content-length', 'accept', 'if-match', 'range']) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }
    const proxyReq = transport.request(parsed, { method: req.method, headers, timeout: 15000 }, proxyRes => {
      const outHeaders = { ...proxyRes.headers };
      delete outHeaders['transfer-encoding'];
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
      if (!res.headersSent) res.status(502).json({ ok: false, message: '媒体服务暂不可用' });
      else res.end();
    });
    req.pipe(proxyReq);
  }

  function requireAuthorizedSession(req, res) {
    const session = sessionsById.get(shareLookupKey(req.params.shareId));
    const owner = session && members.get(session.ownerSocketId);
    if (!session || !owner?.isSharing || owner.channelId !== session.channelId) {
      if (session) destroySession(session, 'ended');
      res.status(404).json({ ok: false, message: '分享链接不存在或已结束' });
      return null;
    }
    if (!isAuthenticated(req, session)) {
      res.status(401).json({ ok: false, message: '需要密码验证' });
      return null;
    }
    return session;
  }

  app.get('/watch/:shareId', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('html').send(renderWatchHtml(req.params.shareId));
  });

  app.get('/watch/:shareId/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const session = sessionsById.get(shareLookupKey(req.params.shareId));
    const owner = session && members.get(session.ownerSocketId);
    if (!session || !owner?.isSharing || owner.channelId !== session.channelId) {
      if (session) destroySession(session, 'ended');
      return res.json({ exists: false, active: false });
    }
    const authenticated = isAuthenticated(req, session);
    return res.json({
      exists: true,
      active: true,
      needsAuth: !!session.passwordHash,
      authenticated,
      hostName: owner.name,
      channelName: getChannelName?.(owner.channelId) || '',
      viewers: session.viewers.size,
      webrtcAvailable: true,
    });
  });

  app.post('/watch/:shareId/auth', express.json({ limit: '8kb' }), async (req, res) => {
    const session = sessionsById.get(shareLookupKey(req.params.shareId));
    const owner = session && members.get(session.ownerSocketId);
    if (!session || !owner?.isSharing || owner.channelId !== session.channelId) {
      return res.status(404).json({ ok: false, message: '分享链接不存在或已结束' });
    }
    if (!session.passwordHash) return res.json({ ok: true });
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
    const session = requireAuthorizedSession(req, res);
    if (!session) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
    });
    res.write('event: connected\ndata: {}\n\n');
    session.viewers.add(res);
    broadcastViewerCount(session);
    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch {}
    }, 20000);
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(heartbeat);
      if (session.viewers.delete(res)) {
        broadcastViewerCount(session);
      }
    });
  });

  app.use('/watch/:shareId/whep', (req, res) => {
    const session = requireAuthorizedSession(req, res);
    if (!session) return;
    const { webrtcOrigin } = getMediaMtxEndpoints();
    const suffix = req.url === '/' ? '' : req.url;
    const targetUrl = `${webrtcOrigin}/${encodeURIComponent(session.streamPath)}/whep${suffix}`;
    proxyMediaRequest(req, res, targetUrl, `/watch/${encodeURIComponent(session.shareId)}/whep`);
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

  return {
    createOrGetForMember,
    updatePasswordForMember,
    cleanupForMember,
    getForMember(socketId) {
      return serializeForOwner(sessionByOwner.get(socketId));
    },
    closeAll() {
      for (const session of [...sessionsById.values()]) destroySession(session, 'server-closed');
    },
  };
}

module.exports = { createWebShare };
