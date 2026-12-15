const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ProcessAudio } = require('../main/process-audio.cjs');

test('neither the main process nor preload exposes the obsolete voice bridge', () => {
  for (const file of ['../main.js', '../preload.js']) {
    const source = require('node:fs').readFileSync(require.resolve(file), 'utf8');
    assert.doesNotMatch(source, /['"]voice-(devices|start|stop|error)['"]/);
  }
});

test('all sources excludes the main process tree and program capture includes only the selected PID', () => {
  const audio = new ProcessAudio();
  audio.capture = args => args;
  assert.deepEqual(audio.startSource('__system__'), ['--system', String(process.pid)]);
  assert.deepEqual(audio.startSource('process:123'), ['--capture', '123']);
});

test('unmapped window and device identifiers never expand to system audio', () => {
  const audio = new ProcessAudio();
  audio.capture = () => assert.fail('unexpected capture');
  for (const id of ['player:Class:player.exe', '{0.0.0.00000000}.{old}', 'default', 'process:0', 'process:4294967296', null]) {
    assert.throws(() => audio.startSource(id), /重新选择音源/);
  }
});

test('native failure preserves its reason, releases the helper and permits retry', async () => {
  const audio = new ProcessAudio(process.execPath, () => {}, assert.fail);
  await assert.rejects(audio.capture(['-e', "console.error('activation 0x80070005'); process.exitCode = 1"]), /activation 0x80070005/);
  assert.equal(audio.child, null);
  const result = await audio.capture(['-e', "console.error('READY'); setInterval(() => {}, 1000)"]);
  try { assert.equal(result.kind, 'pcm'); } finally { await audio.stop(); }
});

test('split stereo frames stay aligned and a failure after READY is reported once', async () => {
  const frames = [], errors = [];
  const audio = new ProcessAudio(process.execPath, message => frames.push(message), reason => errors.push(reason));
  const { session } = await audio.capture(['-e', `
    console.error('READY');
    process.stdout.write(Buffer.from([0, 1, 2]));
    setTimeout(() => {
      process.stdout.write(Buffer.from([3, 4, 5, 6, 7]));
      console.error('device invalidated');
    }, 50);
  `]);
  if (audio.child) await require('node:events').once(audio.child, 'close');
  assert.deepEqual(frames.flatMap(frame => Array.from(frame.data)), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.ok(frames.every(frame => frame.data.length % 4 === 0 && frame.session === session));
  assert.deepEqual(errors, ['-e: device invalidated']);
  assert.equal(audio.child, null);
});
