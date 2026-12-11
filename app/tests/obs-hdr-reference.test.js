const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mockObs } = require('./fixtures/obs-websocket.cjs');
const { ExternalObs } = require('../main/external-obs.cjs');
const { readObsHdrReference, watchObsHdrReference } = require('../main/obs-hdr-reference.cjs');

const DISPLAY = '\\\\?\\DISPLAY#SAC2463#5&1551b5bc&0&UID4352#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}';
const item = (sourceName, inputKind, width, height, extra = {}) => ({ sourceName, inputKind, sceneItemEnabled:true,
  sourceType:'OBS_SOURCE_TYPE_INPUT', isGroup:null, sceneItemTransform:{ width, height }, ...extra });

function obs({ space = '2100PQ', white = '300', scenes = { main:[item('desk', 'monitor_capture', 2560, 1440)] },
  inputs = { desk:{ monitor_id:DISPLAY } } } = {}) {
  const calls = [];
  return { calls, scenes, inputs, async call(type, data) {
    calls.push(type);
    switch (type) {
      case 'GetProfileParameter': return { parameterValue:data.parameterName === 'ColorSpace' ? space : white, defaultParameterValue:null };
      case 'GetCurrentProgramScene': return { currentProgramSceneName:'main' };
      case 'GetSceneItemList': case 'GetGroupSceneItemList': return { sceneItems:scenes[data.sceneName] };
      case 'GetInputSettings': return { inputSettings:inputs[data.inputName], inputKind:'monitor_capture' };
    }
    throw Error('unexpected ' + type);
  } };
}

test('an HDR OBS share reports the captured display and the OBS SDR level', async () => {
  assert.deepEqual(await readObsHdrReference(obs()), { monitorId:DISPLAY, sdrWhite:300 });
  assert.deepEqual(await readObsHdrReference(obs({ space:'2100HLG' })), { monitorId:DISPLAY, sdrWhite:300 });
});

test('an SDR OBS share is left alone', async () => {
  const client = obs({ space:'709' });
  assert.equal(await readObsHdrReference(client), null);
  assert.deepEqual(client.calls, ['GetProfileParameter']);
});

test('the largest visible display wins, including nested scenes and groups', async () => {
  const client = obs({ scenes:{
    main:[item('hidden', 'monitor_capture', 9999, 9999, { sceneItemEnabled:false }), item('small', 'monitor_capture', 640, 360),
      item('inner', null, 1920, 1080, { sourceType:'OBS_SOURCE_TYPE_SCENE' })],
    inner:[item('box', null, 1920, 1080, { isGroup:true, sourceType:'OBS_SOURCE_TYPE_SCENE' })],
    box:[item('big', 'monitor_capture', 1920, 1080), item('loop', null, 1, 1, { sourceType:'OBS_SOURCE_TYPE_SCENE' })],
    loop:[item('inner', null, 1920, 1080, { sourceType:'OBS_SOURCE_TYPE_SCENE' })],
  }, inputs:{ small:{ monitor_id:'small-id' }, big:{ monitor_id:DISPLAY }, hidden:{ monitor_id:'hidden-id' } } });
  assert.equal((await readObsHdrReference(client)).monitorId, DISPLAY);
});

test('forced SDR captures use the OBS level; unknown sources and bad values keep the default', async () => {
  assert.deepEqual(await readObsHdrReference(obs({ inputs:{ desk:{ monitor_id:DISPLAY, force_sdr:true } } })), { monitorId:'', sdrWhite:300 });
  assert.deepEqual(await readObsHdrReference(obs({ scenes:{ main:[item('game', 'game_capture', 2560, 1440)] } })), { monitorId:'', sdrWhite:0 });
  assert.deepEqual(await readObsHdrReference(obs({ inputs:{ desk:{} } })), { monitorId:'', sdrWhite:0 });
  for (const white of ['0', '99999', 'abc', null])
    assert.deepEqual(await readObsHdrReference(obs({ white })), { monitorId:DISPLAY, sdrWhite:0 });
});

test('the watcher reports changes once, survives errors and stops', async () => {
  const client = obs(), reports = [];
  const stop = watchObsHdrReference(client, reference => reports.push(reference.monitorId), 5);
  const until = async done => { const end = Date.now() + 2000; while (!done() && Date.now() < end) await new Promise(r => setTimeout(r, 5)); };
  await until(() => client.calls.length > 15);
  assert.deepEqual(reports, [DISPLAY]);
  client.scenes.main = null;
  client.inputs.desk = { monitor_id:'second-display' };
  const call = client.call;
  client.call = async () => { throw Error('OBS busy'); };
  await new Promise(r => setTimeout(r, 30));
  client.call = call;
  client.scenes.main = [item('desk', 'monitor_capture', 2560, 1440)];
  await until(() => reports.length > 1);
  assert.deepEqual(reports, [DISPLAY, 'second-display']);
  stop();
  const count = client.calls.length;
  await new Promise(r => setTimeout(r, 30));
  assert.ok(client.calls.length <= count + 5);
});

test('external sharing queries HDR only for direct shares and works with an OBS that rejects the requests', async t => {
  const server = await mockObs();
  t.after(() => server.close());
  const runtime = new ExternalObs({ getCredentials:() => ({ port:server.port }) });
  t.after(() => runtime.stop());
  const asked = () => server.state.calls.filter(call => call.type === 'GetProfileParameter').length;
  await runtime.start('http://127.0.0.1:1/whip');
  await runtime.stop();
  assert.equal(asked(), 0);
  const reports = [];
  await runtime.start('http://127.0.0.1:1/whip', { onHdrReference:reference => reports.push(reference) });
  assert.equal(server.state.active, true);
  assert.ok(asked() > 0);
  await runtime.stop();
  assert.equal(server.state.active, false);
  assert.deepEqual(reports, []);
});
