// Restart native accompaniment alongside the screen host without publishing.
const path = require('path');
const assert = require('assert/strict');
const { ObsEngine } = require('../../main/obs-engine');
const { ProcessAudio } = require('../../main/process-audio.cjs');
const { listCaptureSources } = require('../../main/capture-sources');
const root = path.resolve(__dirname, "../..");
const temporary = path.join(root, '.runtime-probe', `isolation-${process.pid}`);
const obs = new ObsEngine(path.join(temporary, 'screen'));
const music = new ProcessAudio(path.join(root, 'res/screensh-process-audio.exe'), () => {}, error => { throw new Error(error); });
(async () => {
  try {
    obs.init();
    const initial = listCaptureSources(obs.osn, []);
    assert.ok(initial.some(source => source.type === 'screen'));
    for (let i = 0; i < 3; i++) {
      assert.equal((await music.startSystem()).kind, 'pcm');
      assert.ok(listCaptureSources(obs.osn, []).some(source => source.type === 'screen'));
      await music.stop();
      obs.stop();
      assert.ok(listCaptureSources(obs.osn, []).some(source => source.type === 'screen'));
    }
    await music.startSystem();
    obs.shutdown(); obs.init();
    assert.ok(music.child && music.child.exitCode === null);
    assert.ok(listCaptureSources(obs.osn, []).some(source => source.type === 'screen'));
    console.log('OBS_ISOLATION_OK: repeated accompaniment restart and screen host restart');
  } finally { await music.stop(); obs.shutdown(); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
