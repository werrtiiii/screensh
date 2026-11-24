const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { io: connect } = require('socket.io-client');
const { createSignalingServer } = require('../server');

const request = (socket, event, payload) => socket.timeout(3000).emitWithAck(event, payload);
const sdp = (ip) => `v=0\r\nc=IN IP4 0.0.0.0\r\na=candidate:1 1 UDP 2122260223 ${ip} 55000 typ host\r\n`;
const videoOffer = (ip, codec) => sdp(ip) + `m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 ${codec}/90000\r\n`;

test('direct share edge cases: third-party end, invalid answer cleanup, codec retry window', async t => {
  const { server, io } = createSignalingServer({ initialPeers:'test.example:11010' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`, clients = [];
  t.after(async () => { clients.forEach(socket => socket.disconnect()); await new Promise(resolve => io.close(resolve)); });
  async function client(name, suffix, channelId = 'main') {
    const socket = connect(url, { transports:['websocket'], reconnection:false }); clients.push(socket);
    await once(socket, 'connect');
    assert.equal((await request(socket, 'join-server', {
      userName:name, identity:randomBytes(32).toString('hex'), virtualIp:`10.144.2.${suffix}`, channelId, easytierPeers:['tcp://test.example:11010'],
    })).ok, true);
    return socket;
  }
  const host = await client('Host', 1), viewer = await client('Viewer', 2), third = await client('Third', 3);
  assert.equal((await request(host, 'start-sharing', { directShare:true, directMulti:true, shareAudio:true })).ok, true);

  const watch = await request(viewer, 'direct-share-watch', { target:host.id });
  assert.equal(watch.ok, true);

  // A member outside the session cannot end it, and the session stays usable.
  assert.equal((await request(third, 'direct-share-end', { id:watch.id })).ok, true);
  const invalidCandidates = sdp('10.144.2.1') + Array.from({ length:17 }, (_, i) => `a=candidate:${i+2} 1 UDP 2122260223 10.144.2.1 ${55001+i} typ host\r\n`).join('');
  assert.equal((await request(host, 'direct-share-offer', { id:watch.id, sdp:invalidCandidates })).ok, false,
    'more than 16 candidates are rejected');

  let negotiation = once(viewer, 'direct-share-offer');
  const pending = request(host, 'direct-share-offer', { id:watch.id, sdp:sdp('10.144.2.1') });
  const [event, answer] = await negotiation;
  assert.equal(event.id, watch.id);
  const endedPair = Promise.all([once(host, 'direct-share-ended'), once(viewer, 'direct-share-ended')]);
  answer({ sdp:'this is not a session description' });
  assert.equal((await pending).ok, false, 'an unparsable answer fails the negotiation');
  const [[hostEnd], [viewerEnd]] = await endedPair;
  assert.equal(hostEnd.id, watch.id);
  assert.equal(viewerEnd.id, watch.id);

  // The failed negotiation releases the viewer slot immediately, not after a timeout.
  const rewatch = await request(viewer, 'direct-share-watch', { target:host.id });
  assert.equal(rewatch.ok, true);
  assert.notEqual(rewatch.id, watch.id);

  // A publisher offer naming a foreign session is rejected without disturbing it.
  assert.equal((await request(third, 'direct-share-offer', { id:rewatch.id, sdp:sdp('10.144.2.3') })).ok, false);

  // Codec declared at share time is enforced, but a wrong offer leaves a retry window.
  assert.equal((await request(host, 'start-sharing', { directShare:true, directMulti:true, directCodec:'h264' })).ok, true);
  const h264 = await request(viewer, 'direct-share-watch', { target:host.id, videoCodecs:['h264'] });
  assert.equal(h264.ok, true);
  const mismatch = await request(host, 'direct-share-offer', { id:h264.id, sdp:videoOffer('10.144.2.1', 'AV1') });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.message, /编码/);
  let viewerEnded = false;
  viewer.once('direct-share-ended', () => { viewerEnded = true; });
  negotiation = once(viewer, 'direct-share-offer');
  const retry = request(host, 'direct-share-offer', { id:h264.id, sdp:videoOffer('10.144.2.1', 'H264') });
  const [retryEvent, retryAnswer] = await negotiation;
  assert.equal(retryEvent.id, h264.id);
  retryAnswer({ sdp:sdp('10.144.2.2') });
  assert.equal((await retry).ok, true, 'the publisher can correct its offer within the session window');
  assert.equal(viewerEnded, false, 'a codec mismatch does not end the session');

  // Once active, further offers on the session are rejected.
  assert.equal((await request(host, 'direct-share-offer', { id:h264.id, sdp:videoOffer('10.144.2.1', 'H264') })).ok, false);
  // Ending an unknown session is a no-op, not an error.
  assert.equal((await request(viewer, 'direct-share-end', { id:'00000000-0000-0000-0000-000000000000' })).ok, true);
  assert.equal((await request(viewer, 'direct-share-end', { id:h264.id })).ok, true);
});
