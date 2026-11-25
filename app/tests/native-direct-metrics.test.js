const test = require('node:test');
const assert = require('node:assert/strict');
+
test('network feedback uses RTP packet loss and preserves RTT and NACK separately from frame drops', async () => {
  const { sampleNativeDirectNetwork } = await import('../renderer/native-direct-metrics.mjs');
  const previous = { packetsReceived:100, packetsLost:4, nackCount:7, framesDropped:2 };
  const current = { packetsReceived:198, packetsLost:6, nackCount:10, framesDropped:40,
    rttMs:12.5, bufferMs:8, jitterMs:1.2 };
  assert.deepEqual(sampleNativeDirectNetwork(current, previous), {
    loss:2, rtt:12.5, buffer:8, jitter:1.2, nackCount:3,
  });
});
+
test('network feedback ignores counter resets, negative loss corrections, and small samples', async () => {
  const { sampleNativeDirectNetwork } = await import('../renderer/native-direct-metrics.mjs');
  assert.equal(sampleNativeDirectNetwork({packetsReceived:2,packetsLost:0},{packetsReceived:0,packetsLost:0}), null);
  assert.equal(sampleNativeDirectNetwork({packetsReceived:10,packetsLost:1},{packetsReceived:11,packetsLost:0}), null);
  assert.equal(sampleNativeDirectNetwork({packetsReceived:0,packetsLost:0},{packetsReceived:10,packetsLost:0}), null);
});
