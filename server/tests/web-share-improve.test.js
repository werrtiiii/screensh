const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { io: connect } = require('socket.io-client');
const { createSignalingServer } = require('../server');

const request = (socket, event, payload) => socket.timeout(3000).emitWithAck(event, payload);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const IDENTITY = 'b'.repeat(64);

async function mockMedia(t) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST' && req.url.endsWith('/whep')) {
        res.writeHead(201, { 'Content-Type': 'application/sdp', Location: `${req.url}/s-${Math.random().toString(16).slice(2)}` });
        return res.end('v=0\r\n');
      }
      res.writeHead(200); res.end();
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, options = {}) {
  const webrtcOrigin = await mockMedia(t);
  const { server, io } = createSignalingServer({ initialPeers: 'test.example:11010', disconnectGraceMs: 0, mediaMtxEndpoints: { webrtcOrigin }, ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  t.after(async () => { clients.forEach(s => s.disconnect()); server.closeAllConnections?.(); await new Promise(resolve => io.close(resolve)); });
  async function join(name = '主播', identity = IDENTITY, ip = '10.144.3.1') {
    const socket = connect(url, { transports: ['websocket'], reconnection: false }); clients.push(socket);
    await once(socket, 'connect');
    const res = await request(socket, 'join-server', { userName: name, identity, virtualIp: ip, easytierPeers: ['tcp://test.example:11010'] });
    assert.equal(res.ok, true);
    return socket;
  }
  const sharing = async socket => { assert.equal((await request(socket, 'start-sharing', { directShare: true, directCodec: 'h264' })).ok, true); };
  const whep = (path, id, extra = {}) => fetch(`${url}${path}/whep`, { method: 'POST', headers: { 'Content-Type': 'application/sdp', ...(id ? { 'X-Viewer-Id': id } : {}), ...extra }, body: 'v=0\r\n' });
  const status = async path => (await fetch(`${url}${path}/status`)).json();
  return { url, join, sharing, whep, status };
}

test('password attempts are limited per IP and link before hashing', async t => {
  const { url, join, sharing } = await setup(t);
  const host = await join(); await sharing(host);
  const share = await request(host, 'create-web-share', { password: 'right-pass' });
  const post = (path, password) => fetch(`${url}${path}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  for (let i = 0; i < 5; i++) assert.equal((await post(share.path, 'wrong')).status, 403);
  const limited = await post(share.path, 'wrong');
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).message, '尝试次数过多，请 1 分钟后再试');
  assert.equal((await post(share.path, 'right-pass')).status, 429, 'even the right password waits');
  assert.ok(limited.headers.get('retry-after'));
});

test('auth attempt records are swept after the window', async t => {
  const { createWebShare } = require('../web-share.cjs');
  const express = require('express');
  const ws = createWebShare({ app: express(), members: new Map(), io: { to: () => ({ emit() {} }) }, getMediaMtxEndpoints: () => ({}), authWindowMs: 50 });
  t.after(() => ws.closeAll());
  ws.sweepAuthAttempts(Date.now() + 1000);
  assert.equal(ws.authAttemptCount(), 0);
});

test('viewer limit counts WHEP sessions, frees slots, and is reported to the sharer', async t => {
  const { join, sharing, whep, url } = await setup(t, { webShareMaxViewers: 2 });
  const host = await join(); await sharing(host);
  const counts = []; host.on('web-share-viewers', e => counts.push(e.count));
  const share = await request(host, 'create-web-share', {});
  assert.equal(share.maxViewers, 2);
  const a = await whep(share.path, 'viewer-aaaaaa'); assert.equal(a.status, 201);
  const b = await whep(share.path, 'viewer-bbbbbb'); assert.equal(b.status, 201);
  const c = await whep(share.path, 'viewer-cccccc');
  assert.equal(c.status, 429);
  const body = await c.json();
  assert.equal(body.code, 'viewer-limit'); assert.equal(body.message, '观看人数已满，请稍后再试');
  // Same page reconnecting does not take a second slot.
  assert.equal((await whep(share.path, 'viewer-aaaaaa')).status, 201);
  assert.equal((await (await fetch(`${url}${share.path}/status`)).json()).viewers, 2);
  // An SSE connection alone is not a viewer.
  const abort = new AbortController();
  const sse = await fetch(`${url}${share.path}/events?viewer=viewer-zzzzzz`, { signal: abort.signal });
  assert.equal(sse.status, 200);
  assert.equal((await (await fetch(`${url}${share.path}/status`)).json()).viewers, 2);
  // DELETE frees a slot.
  const loc = (await whep(share.path, 'viewer-bbbbbb')).headers.get('location');
  const del = await fetch(`${url}${loc}`, { method: 'DELETE' }); assert.ok(del.status < 300);
  assert.equal((await whep(share.path, 'viewer-cccccc')).status, 201);
  // Closing the page (SSE) frees its slot.
  const d = await whep(share.path, 'viewer-zzzzzz');
  assert.equal(d.status, 429);
  abort.abort();
  const sse2Abort = new AbortController();
  const sse2 = await fetch(`${url}${share.path}/events?viewer=viewer-dddddd`, { signal: sse2Abort.signal });
  assert.equal(sse2.status, 200);
  assert.ok(counts.includes(2));
  sse2Abort.abort();
});

test('viewer stats are forwarded to the sharer; legacy callers without ids are harmless', async t => {
  const { join, sharing, whep, url } = await setup(t);
  const host = await join(); await sharing(host);
  const share = await request(host, 'create-web-share', {});
  const got = new Promise(resolve => host.on('web-share-viewer-stats', resolve));
  assert.equal((await whep(share.path, 'viewer-statsx')).status, 201);
  const post = id => fetch(`${url}${share.path}/stats`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(id ? { 'X-Viewer-Id': id } : {}) }, body: JSON.stringify({ bitrateKbps: 2500, fps: 30, lossPct: 0.5 }) });
  assert.equal((await post(null)).status, 204);
  assert.equal((await post('viewer-statsx')).status, 204);
  const stats = await got;
  assert.equal(stats.shareId, share.shareId);
  assert.deepEqual(stats.viewers.map(v => [v.bitrateKbps, v.fps, v.lossPct]), [[2500, 30, 0.5]]);
});

test('link is restored within the window: same url, password and token', async t => {
  const { join, sharing, status } = await setup(t, { webShareResumeMs: 2000 });
  const host = await join(); await sharing(host);
  const first = await request(host, 'create-web-share', { password: 'pw1234' });
  await request(host, 'stop-sharing', {});
  const waiting = await status(first.path);
  assert.deepEqual([waiting.exists, waiting.active, waiting.suspended], [true, false, true]);
  assert.equal((await request(host, 'resume-web-share', {})).pending, true, 'not sharing yet');
  await sharing(host);
  const back = await request(host, 'resume-web-share', {});
  assert.equal(back.session.shareId, first.shareId);
  assert.equal(back.session.whipToken, first.whipToken);
  assert.equal(back.session.hasPassword, true);
  const live = await status(first.path);
  assert.equal(live.active, true); assert.equal(live.needsAuth, true);
});

test('link is restored after the sharer reconnects with a new socket id', async t => {
  const { join, sharing, status } = await setup(t, { webShareResumeMs: 2000 });
  const host = await join(); await sharing(host);
  const first = await request(host, 'create-web-share', {});
  host.io.engine.close(); // unexpected loss: no explicit leave
  await sleep(50);
  assert.equal((await status(first.path)).suspended, true);
  const again = await join(); await sharing(again);
  assert.notEqual(again.id, host.id);
  const back = await request(again, 'resume-web-share', {});
  assert.equal(back.session.path, first.path);
  assert.equal((await status(first.path)).active, true);
});

test('link ends after the window, and on revoke or leave', async t => {
  const { join, sharing, status } = await setup(t, { webShareResumeMs: 200 });
  const host = await join(); await sharing(host);
  const first = await request(host, 'create-web-share', {});
  await request(host, 'stop-sharing', {});
  assert.equal((await status(first.path)).suspended, true);
  await sleep(350);
  assert.equal((await status(first.path)).exists, false);
  await sharing(host);
  assert.equal((await request(host, 'resume-web-share', {})).session, null);

  const second = await request(host, 'create-web-share', {});
  await request(host, 'revoke-web-share', {});
  assert.equal((await status(second.path)).exists, false);
  const third = await request(host, 'create-web-share', {});
  await request(host, 'leave-server', {});
  assert.equal((await status(third.path)).exists, false);
});

test('legacy client: no resume call, link still works via create-web-share', async t => {
  const { join, sharing, status, whep } = await setup(t, { webShareResumeMs: 2000 });
  const host = await join(); await sharing(host);
  const first = await request(host, 'create-web-share', {});
  await request(host, 'stop-sharing', {});
  await sharing(host);
  // Without resume the link stays waiting (and no media request is proxied).
  assert.equal((await status(first.path)).suspended, true);
  assert.equal((await whep(first.path, null)).status, 503);
  const again = await request(host, 'create-web-share', {});
  assert.equal(again.whipToken, first.whipToken);
  assert.equal((await status(first.path)).active, true);
  assert.equal((await whep(first.path, null)).status, 201, 'anonymous viewer without id still works');
});

test('create-web-share warns when public URL is missing', async t => {
  const { join, sharing } = await setup(t);
  const host = await join(); await sharing(host);
  const share = await request(host, 'create-web-share', {});
  assert.ok(share.warnings.some(w => w.code === 'public-url-missing' && /公开地址/.test(w.message)));
});
