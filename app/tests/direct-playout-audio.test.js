const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadProcessor() {
  let Registered = null;
  const context = {
    sampleRate: 48000,
    currentFrame: 0,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { onmessage: null, postMessage() {} };
      }
    },
    registerProcessor(_name, cls) {
      Registered = cls;
    },
    Math,
    Float32Array,
  };
  const code = fs.readFileSync(path.join(__dirname, '../renderer/direct-playout-audio.js'), 'utf8');
  vm.runInNewContext(code, context);
  return { proc: new Registered(), context };
}

test('DirectPlayoutAudio tolerates brief underruns before re-priming', () => {
  const { proc } = loadProcessor();
  // Prime with 36ms (1728 samples >= targetBuffer 1680).
  proc.port.onmessage({ data: { left: new Float32Array(1728).fill(0.5) } });
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  // Drain 14 blocks = 1792 samples -> 14th block underruns (64 samples left).
  for (let i = 0; i < 14; i++) proc.process([], [[outL, outR]]);
  assert.equal(proc.priming, false, 'single brief underrun should not re-prime immediately');
  // 4 more underruns (total 5 consecutive) -> still below 6-block threshold.
  for (let i = 0; i < 4; i++) proc.process([], [[outL, outR]]);
  assert.equal(proc.priming, false, '5 consecutive underruns should not re-prime yet');
  // 1 more underrun (total 6 consecutive) -> triggers re-prime.
  proc.process([], [[outL, outR]]);
  assert.equal(proc.priming, true, '6 consecutive underruns should re-prime');
});

test('DirectPlayoutAudio smoothly resamples toward targetBuffer on clock drift', () => {
  const { proc } = loadProcessor();
  // Push 68ms (3264 samples > highDeadband 3024, <= maxAhead 4080) to simulate faster sender clock.
  const ramp = new Float32Array(3264);
  for (let i = 0; i < ramp.length; i++) ramp[i] = Math.sin(i * 0.01);
  proc.port.onmessage({ data: { left: ramp } });
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  const before = proc.queued;
  for (let i = 0; i < 3; i++) proc.process([], [[outL, outR]]);
  const consumed = before - proc.queued;
  assert.ok(consumed > 128 * 3, `expected >384 samples consumed over 3 blocks when above deadband, got ${consumed}`);
});
