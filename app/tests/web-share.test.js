const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { io: ioClient } = require('socket.io-client');
const { createSignalingServer } = require('../../server/server.js');
const { normalizeNetwork } = require('../../server/network-settings.cjs');
const { stripWhipSdp } = require('../main/native-direct-publisher.cjs');

function requestAsync(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.emit(event, payload, res => {
      if (res?.ok) resolve(res);
      else reject(new Error(res?.message || 'request failed'));
    });
  });
}

async function createMockMediaMtx(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body });
      if (req.url.endsWith('/whep') && req.method === 'POST') {
        res.writeHead(201, {
          'Content-Type': 'application/sdp',
          'Location': `${req.url}/sess-whep-1`,
        });
        res.end('v=0\r\ns=mock-whep-answer\r\n');
        return;
      }
      if (req.url.endsWith('/whip') && req.method === 'POST') {
        res.writeHead(201, {
          'Content-Type': 'application/sdp',
          'Location': `${req.url}/sess-whip-1`,
        });
        res.end('v=0\r\ns=mock-whip-answer\r\n');
        return;
      }
      if (req.url.endsWith('/index.m3u8')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\n#EXT-X-VERSION:3\n');
        return;
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const port = server.address().port;
  return { origin: `http://127.0.0.1:${port}`, requests };
}

async function startTestServer(t, mediaMtxEndpoints) {
  const instance = createSignalingServer({
    initialPeers: ['tcp://127.0.0.1:11010'],
    disconnectGraceMs: 0,
    mediaMtxEndpoints,
  });
  await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    instance.io.close();
    instance.server.closeAllConnections?.();
    instance.server.close(resolve);
  }));
  const port = instance.server.address().port;
  return { ...instance, baseUrl: `http://127.0.0.1:${port}` };
}

test('normalizeNetwork validates publicUrl format and strips trailing slash', () => {
  const valid = normalizeNetwork({
    name: 'screensh-test',
    secret: 'secret',
    publicUrl: 'https://screensh.example.com:8443/',
  });
  assert.equal(valid.publicUrl, 'https://screensh.example.com:8443');
  assert.equal(normalizeNetwork({ name: 'a', secret: 'b', publicUrl: '' }).publicUrl, '');
  assert.throws(() => normalizeNetwork({ name: 'a', secret: 'b', publicUrl: 'ftp://bad.example' }), /HTTP\/HTTPS/);
  assert.throws(() => normalizeNetwork({ name: 'a', secret: 'b', publicUrl: 'https://user:pass@bad.example' }), /不包含路径或密码/);
  assert.throws(() => normalizeNetwork({ name: 'a', secret: 'b', publicUrl: 'https://bad.example/subpath' }), /不包含路径或密码/);
});

test('web share lifecycle: bridge whip proxy, whep/hls proxy, viewer count, password auth, and cleanup', async t => {
  const mtx = await createMockMediaMtx(t);
  const srv = await startTestServer(t, { webrtcOrigin: mtx.origin });

  const client = ioClient(srv.baseUrl, { transports: ['websocket'] });
  t.after(() => client.close());
  await new Promise(resolve => client.once('connect', resolve));

  const joined = await requestAsync(client, 'join-server', {
    userName: '主播测试',
    identity: 'a'.repeat(64),
    virtualIp: '10.126.126.2',
    easytierPeers: ['tcp://127.0.0.1:11010'],
  });
  assert.equal(joined.webShareSupported, 2);

  await requestAsync(client, 'set-network-settings', {
    name: 'screensh-test',
    secret: 'secret',
    relayHost: '',
    relayPort: 18889,
    publicUrl: 'https://share.example.com/',
  });

  await requestAsync(client, 'start-sharing', { directShare: true, directCodec: 'h264' });

  const viewerEvents = [];
  client.on('web-share-viewers', ev => viewerEvents.push(ev));

  const session = await requestAsync(client, 'create-web-share', {});
  assert.equal(session.mode, 'bridge');
  assert.equal(session.shareId, '主播测试');
  assert.equal(session.displayPath, '/watch/主播测试');
  assert.equal(session.path, `/watch/${encodeURIComponent('主播测试')}`);
  assert.equal(session.publicUrl, 'https://share.example.com');
  assert.equal(session.hasPassword, false);
  assert.ok(session.whipToken);

  // Reject unauthenticated WHIP push
  const badWhip = await fetch(`${srv.baseUrl}${session.whipPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sdp', Authorization: 'Bearer wrong-token' },
    body: 'v=0\r\n',
  });
  assert.equal(badWhip.status, 401);

  // Accept valid WHIP push and rewrite Location
  const okWhip = await fetch(`${srv.baseUrl}${session.whipPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sdp', Authorization: `Bearer ${session.whipToken}` },
    body: 'v=0\r\ns=pc-offer\r\n',
  });
  assert.equal(okWhip.status, 201);
  assert.equal(okWhip.headers.get('location'), '/web-share/whip/sess-whip-1');
  assert.match(await okWhip.text(), /mock-whip-answer/);

  // Watch HTML & status
  const watchHtml = await fetch(`${srv.baseUrl}${session.path}`);
  assert.equal(watchHtml.status, 200);
  const watchHtmlText = await watchHtml.text();
  assert.match(watchHtmlText, /ScreenSh 屏幕共享观看/);
  assert.doesNotMatch(watchHtmlText, /unmuteBanner|点击开启声音/);

  const statusRes = await (await fetch(`${srv.baseUrl}${session.path}/status`)).json();
  assert.equal(statusRes.active, true);
  assert.equal(statusRes.needsAuth, false);
  assert.equal(statusRes.hostName, '主播测试');

  // WHEP proxy & verify HLS route is removed
  const whepRes = await fetch(`${srv.baseUrl}${session.path}/whep`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sdp' },
    body: 'v=0\r\ns=browser-offer\r\n',
  });
  assert.equal(whepRes.status, 201);
  assert.equal(whepRes.headers.get('location'), `${session.path}/whep/sess-whep-1`);
  assert.match(await whepRes.text(), /mock-whep-answer/);

  const hlsRes = await fetch(`${srv.baseUrl}${session.path}/hls/index.m3u8`);
  assert.equal(hlsRes.status, 404);

  // SSE viewer tracking
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${srv.baseUrl}${session.path}/events`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body.getReader();
  await sseReader.read();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(viewerEvents.some(e => e.shareId === session.shareId && e.count === 1));

  // Add password -> blocks unauthenticated access and accepts cookie after auth
  const pwSession = await requestAsync(client, 'update-web-share', { password: 'pass123' });
  assert.equal(pwSession.hasPassword, true);

  const blockedWhep = await fetch(`${srv.baseUrl}${session.path}/whep`, { method: 'POST', body: 'v=0\r\n' });
  assert.equal(blockedWhep.status, 401);
  const blockedKf = await fetch(`${srv.baseUrl}${session.path}/keyframe`, { method: 'POST' });
  assert.equal(blockedKf.status, 401);

  const wrongAuth = await fetch(`${srv.baseUrl}${session.path}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(wrongAuth.status, 403);

  const goodAuth = await fetch(`${srv.baseUrl}${session.path}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'pass123' }),
  });
  assert.equal(goodAuth.status, 200);
  const cookieHeader = goodAuth.headers.get('set-cookie').split(';')[0];

  const authedWhep = await fetch(`${srv.baseUrl}${session.path}/whep`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/sdp' },
    body: 'v=0\r\ns=authed-offer\r\n',
  });
  assert.equal(authedWhep.status, 201);

  const keyframeEvents = [];
  client.on('web-share-keyframe-requested', payload => keyframeEvents.push(payload));
  const kf1 = await fetch(`${srv.baseUrl}${session.path}/keyframe`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(kf1.status, 204);
  const kf2 = await fetch(`${srv.baseUrl}${session.path}/keyframe`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(kf2.status, 204);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(keyframeEvents.length, 1);
  assert.equal(keyframeEvents[0].shareId, session.shareId);

  // Stopping share suspends the link (restorable) and notifies SSE viewer
  await requestAsync(client, 'stop-sharing', {});
  const endChunk = await sseReader.read();
  assert.match(Buffer.from(endChunk.value).toString('utf8'), /event: suspended/);
  sseAbort.abort();

  const afterStatus = await (await fetch(`${srv.baseUrl}${session.path}/status`)).json();
  assert.equal(afterStatus.exists, true);
  assert.equal(afterStatus.active, false);
  assert.equal(afterStatus.suspended, true);

  // Re-sharing keeps the exact same username-based URL
  await requestAsync(client, 'start-sharing', { directShare: true, directCodec: 'h264' });
  const secondSession = await requestAsync(client, 'create-web-share', {});
  assert.equal(secondSession.whipToken, session.whipToken);
  assert.equal(secondSession.shareId, '主播测试');
  assert.equal(secondSession.displayPath, '/watch/主播测试');
  assert.equal(secondSession.path, session.path);
  await requestAsync(client, 'stop-sharing', {});
});

test('web share matches username path case-insensitively', async t => {
  const mtx = await createMockMediaMtx(t);
  const srv = await startTestServer(t, { webrtcOrigin: mtx.origin });
  const client = ioClient(srv.baseUrl, { transports: ['websocket'] });
  t.after(() => client.close());
  await new Promise(resolve => client.once('connect', resolve));

  await requestAsync(client, 'join-server', {
    userName: 'Alice',
    identity: 'c'.repeat(64),
    virtualIp: '10.126.126.3',
    easytierPeers: ['tcp://127.0.0.1:11010'],
  });
  await requestAsync(client, 'start-sharing', { directShare: true, directCodec: 'h264' });
  const session = await requestAsync(client, 'create-web-share', {});
  assert.equal(session.shareId, 'Alice');
  assert.equal(session.displayPath, '/watch/Alice');

  const upperStatus = await (await fetch(`${srv.baseUrl}/watch/Alice/status`)).json();
  const lowerStatus = await (await fetch(`${srv.baseUrl}/watch/alice/status`)).json();
  assert.equal(upperStatus.active, true);
  assert.equal(lowerStatus.active, true);
});

test('stripWhipSdp removes udpfec and PLI/FIR feedback while keeping plain NACK', () => {
  const input = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=rtpmap:96 H264/90000',
    'a=rtcp-fb:96 nack',
    'a=rtcp-fb:96 nack pli',
    'a=rtcp-fb:96 ccm fir',
    'a=rtcp-fb:96 goog-remb',
    'a=x-screensh-udpfec:1 123 456 h264 1',
    'a=candidate:udpfec 1 udp 1 127.0.0.1 456 typ host',
  ].join('\r\n');
  const out = stripWhipSdp(input);
  assert.match(out, /^a=rtcp-fb:96 nack$/m);
  assert.match(out, /^a=rtcp-fb:96 goog-remb$/m);
  assert.doesNotMatch(out, /nack pli/i);
  assert.doesNotMatch(out, /ccm fir/i);
  assert.doesNotMatch(out, /x-screensh-udpfec/);
  assert.doesNotMatch(out, /candidate:udpfec/);
});
