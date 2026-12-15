const {test}=require('node:test'),assert=require('node:assert/strict');
const {configureRealtimeScheduling}=require('../main/realtime-policy.cjs');
test('real-time scheduling retains caller feature switches and is idempotent',()=>{
  const switches=new Map([['disable-features','ExistingFeature'],['enable-blink-features','ExistingBlinkFeature']]);
  const cli={getSwitchValue:key=>switches.get(key)||'',appendSwitch:(key,value)=>switches.set(key,value)};
  configureRealtimeScheduling(cli);const first=switches.get('disable-features');configureRealtimeScheduling(cli);
  assert.equal(switches.get('disable-features'),first);assert.ok(first.startsWith('ExistingFeature,'));
  assert.equal(switches.get('enable-blink-features'),'ExistingBlinkFeature,RtcAudioJitterBufferMaxPackets');
  for(const flag of ['disable-renderer-backgrounding','disable-background-timer-throttling','disable-backgrounding-occluded-windows'])assert.ok(switches.has(flag));
});

test('NetEQ tuning preserves other trials and respects explicit overrides', () => {
  const key = 'force-fieldtrials', trial = 'WebRTC-Audio-NetEqDelayManagerConfig';
  const switches = new Map([[key, 'Other/Enabled/']]);
  const cli = { getSwitchValue: k => switches.get(k), appendSwitch: (k, v) => switches.set(k, v) };
  configureRealtimeScheduling(cli, { adaptiveAudio: false });
  assert.equal(switches.get(key), 'Other/Enabled/');
  configureRealtimeScheduling(cli);
  const value = switches.get(key);
  assert.ok(value.startsWith('Other/Enabled/' + trial + '/forget_factor:'));
  assert.ok(value.endsWith('/'));
  configureRealtimeScheduling(cli);
  assert.equal(switches.get(key), value);
  const override = trial + '/forget_factor:0.99/';
  switches.set(key, override);
  configureRealtimeScheduling(cli);
  assert.equal(switches.get(key), override);
});
