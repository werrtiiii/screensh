const test = require('node:test');
const assert = require('node:assert/strict');
const { createDirectWhipEndpoint } = require('../main/direct-share-whip.cjs');

test('a private WHIP endpoint answers one publisher and releases it on DELETE', async t => {
  const calls = [];
  const endpoint = await createDirectWhipEndpoint({
    async answer(offer) { calls.push(offer); return 'v=0\r\ns=answer'; },
    release() { calls.push('closed'); },
  });
  t.after(() => endpoint.close());
  const offer = { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: 'v=0\r\ns=offer' };
  assert.equal(new URL(endpoint.url).hostname, '127.0.0.1');
  assert.equal((await fetch(new URL('/whip', endpoint.url), offer)).status, 404);
  assert.equal((await fetch(endpoint.url, { ...offer, body: 'x'.repeat(65537) })).status, 413);
  const response = await fetch(endpoint.url, offer);
  assert.equal(response.status, 201);
  assert.match(response.headers.get('Content-Type'), /application\/sdp/);
  assert.equal(await response.text(), 'v=0\r\ns=answer');
  assert.equal((await fetch(endpoint.url, offer)).status, 409);
  const resource = new URL(response.headers.get('Location'), endpoint.url);
  assert.equal((await fetch(resource, { method: 'DELETE' })).status, 204);
  assert.deepEqual(calls, ['v=0\r\ns=offer', 'closed']);
  assert.equal((await fetch(endpoint.url, offer)).status, 410);
});
