const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { MessageChannel } = require('node:worker_threads');
const { createNativeDirectWatch } = require('../main/native-direct-watch.cjs');
const { createDirectDecodedPort } = require('../main/direct-decoded-port.cjs');

test('createDirectDecodedPort preserves native frame.sourceUs for video and audio', () => {
  const { port1, port2 } = new MessageChannel();
  const received = [];
  port2.on('message', msg => received.push(msg));
  let emitFrame = null;
  const port = createDirectDecodedPort(
    port1,
    'v=0\r\n',
    () => {},
    () => {},
    null,
    onFrame => {
      emitFrame = onFrame;
      return { releaseTexture() {}, stats() {}, close() {} };
    },
  );
  emitFrame({ format: 2, width: 1280, height: 720, generation: 0, timestampUs: 111, sourceUs: 987654, flags: 0, decodeMs: 1, data: new Uint8Array(10) });
  emitFrame({ format: 3, width: 480, height: 2, generation: 0, timestampUs: 222, sourceUs: 987999, flags: 0, data: new Uint8Array(480 * 2 * 4) });
  return new Promise(resolve => setImmediate(() => {
    const video = received.find(m => m.kind === 'video');
    const audio = received.find(m => m.kind === 'audio');
    assert.equal(video.sourceUs, 987654);
    assert.equal(audio.sourceUs, 987999);
    port.close();
    port2.close();
    resolve();
  }));
});

test('member-routes does not cache transient unavailable reads and native-direct-watch rejects invalid relay', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { createMemberRoutes } = require('../main/member-routes.cjs');
  let calls = 0;
  const ctx = { portal: '127.0.0.1:23456', instance: 'test' };
  const reader = createMemberRoutes({
    exe: 'easytier-cli.exe',
    getContext: () => ctx,
    now: () => 1000,
    cacheMs: 2000,
    execute: (_exe, _args, _opts, cb) => {
      calls++;
      if (calls === 1) cb(Error('timeout'));
      else cb(null, JSON.stringify([{ ipv4: '10.144.1.2', cost: 'p2p', tunnel_proto: 'udp' }]));
    },
  });
  assert.equal((await reader.read()).available, false);
  const second = await reader.read();
  assert.equal(second.available, true);
  assert.equal(calls, 2);

  const watchMgr = createNativeDirectWatch({
    utilityProcess: { fork: () => new EventEmitter() },
    MessageChannelMain: class {},
    forwarder: { open: async () => 1, expose: async () => 1000, forward: async () => 1001, close: async () => {} },
    readRoutes: async () => ({ available: false, rows: [] }),
  });
  const fakeSender = { isDestroyed: () => false, send() {} };
  await assert.rejects(watchMgr.openRelay({ id: 'r1', upstream: 'missing', host: '10.144.1.2', virtualIp: '10.144.1.1', sender: fakeSender }), /无法分流/);
  watchMgr.close();
});
