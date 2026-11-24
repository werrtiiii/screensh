const test = require('node:test');
const assert = require('node:assert/strict');
const { createDirectWhipEndpoint } = require('../main/direct-share-whip.cjs');
const { createDirectRtp } = require('../main/direct-rtp-playout.cjs');

test('WHIP endpoint rejects malformed requests without burning its one claim', async t => {
  const calls = [];
  const endpoint = await createDirectWhipEndpoint({
    async answer(offer) { calls.push(offer); return 'v=0\r\ns=answer'; },
    release() { calls.push('closed'); },
  });
  t.after(() => endpoint.close());
  const url = new URL(endpoint.url);
  const resource = new URL(url.pathname + '/session', url);
  assert.equal((await fetch(resource, { method:'DELETE' })).status, 404, 'DELETE before any POST does not claim the endpoint');
  const post = body => fetch(endpoint.url, { method:'POST', headers:{ 'Content-Type':'application/sdp' }, body });
  assert.equal((await fetch(endpoint.url, { method:'POST', headers:{ 'Content-Type':'text/plain' }, body:'v=0\r\ns=x' })).status, 415);
  assert.equal((await post('')).status, 400, 'an empty offer is rejected');
  const response = await post('v=0\r\ns=offer');
  assert.equal(response.status, 201, 'the endpoint still accepts its publisher after rejected attempts');
  assert.equal(await response.text(), 'v=0\r\ns=answer');
  assert.deepEqual(calls, ['v=0\r\ns=offer']);
});

test('WHIP endpoint releases the publisher when the answer fails', async t => {
  const calls = [];
  const endpoint = await createDirectWhipEndpoint({
    async answer() { throw Error('协商失败'); },
    release() { calls.push('closed'); },
  });
  t.after(() => endpoint.close());
  const post = () => fetch(endpoint.url, { method:'POST', headers:{ 'Content-Type':'application/sdp' }, body:'v=0\r\ns=offer' });
  assert.equal((await post()).status, 503);
  assert.deepEqual(calls, ['closed'], 'release fires exactly once');
  assert.equal((await post()).status, 410, 'a released endpoint stays closed');
});

const offer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';
function packet(pt, seq, stamp, bytes, marker = true, ssrc = 42) {
  const header = Buffer.alloc(12);
  header[0] = 0x80; header[1] = pt | (marker ? 128 : 0);
  header.writeUInt16BE(seq, 2); header.writeUInt32BE(stamp, 4); header.writeUInt32BE(ssrc, 8);
  return Buffer.concat([header, Buffer.from(bytes)]);
}
const params = [0x67,0x42,0xc0,0x2a,0x68,0xce,0x3c,0x80];
function seed(rtp, seq, stamp) {
  rtp.push('video', packet(96, seq, stamp, params.slice(0,4)), 990);
  rtp.push('video', packet(96, (seq+1)&65535, stamp+1, params.slice(4)), 991);
}

test('RTP assembler drops a FU-A frame without its start and resyncs on the next IDR', () => {
  const units = [], keyframes = [];
  const rtp = createDirectRtp(offer, { emit:unit => units.push(unit), requestKeyframe:() => keyframes.push(true) });
  seed(rtp, 1, 0);
  rtp.push('video', packet(96, 3, 100, [0x65, 1]), 1000);
  assert.equal(units.length, 1, 'baseline IDR plays');
  // Middle and end fragments of an IDR arrive, but the start fragment was lost.
  rtp.push('video', packet(96, 4, 200, [0x7c, 0x05, 2], false), 1010);
  rtp.push('video', packet(96, 5, 200, [0x7c, 0x45, 3]), 1011);
  assert.equal(units.length, 1, 'a fragment run without its start is not emitted');
  assert.equal(rtp.videoDrops.incomplete, 1);
  assert.ok(keyframes.length >= 1, 'a fresh keyframe is requested');
  rtp.push('video', packet(96, 6, 300, [0x65, 4]), 1020);
  assert.equal(units.length, 2, 'the next IDR restores playback');
  assert.equal(units[1].reset, true, 'the decoder is told to drop stale references');
});

test('RTP assembler ignores wrong payload types, foreign SSRCs and duplicate packets', () => {
  const units = [], keyframes = [];
  const rtp = createDirectRtp(offer, { emit:unit => units.push(unit), requestKeyframe:() => keyframes.push(true) });
  seed(rtp, 1, 0);
  rtp.push('video', packet(97, 100, 50, [0x65, 9]), 995);
  rtp.push('video', packet(96, 200, 60, [0x65, 8], true, 43), 996);
  rtp.push('video', packet(96, 3, 100, [0x65, 1]), 1000);
  rtp.push('video', packet(96, 3, 100, [0x65, 1]), 1001);
  assert.equal(units.length, 1, 'only the first copy of the locked stream is emitted');
  assert.equal(keyframes.length, 0, 'no recovery is triggered by ignored packets');
  assert.equal(rtp.videoDrops.incomplete + rtp.videoDrops.waitingForKey, 0);
});

test('RTP assembler requests a keyframe only once per 250 ms while starving', () => {
  const units = [], keyframes = [];
  const rtp = createDirectRtp(offer, { emit:unit => units.push(unit), requestKeyframe:() => keyframes.push(true) });
  seed(rtp, 1, 0);
  for (let i = 0; i < 5; i++) rtp.push('video', packet(96, 3+i, 100+i*1500, [0x41, i]), 1000+i*20);
  assert.equal(units.length, 0, 'playback cannot start from deltas');
  assert.equal(keyframes.length, 1, 'keyframe requests are throttled');
  assert.equal(rtp.videoDrops.waitingForKey, 5);
});
