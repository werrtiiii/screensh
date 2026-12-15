const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
test('installer excludes stock MediaMTX config and copies the application config separately', () => {
  const resources = require('../package.json').build.extraResources;
  assert.ok(resources.find(item => item.from === 'res').filter.includes('!mediamtx.yml'));
  assert.ok(resources.some(item => item.from === 'mediamtx.yml' && item.to === 'mediamtx.yml'));
  for (const protocol of ['rtsp', 'rtmp', 'hls', 'srt']) assert.match(fs.readFileSync(require.resolve('../mediamtx.yml'), 'utf8'), new RegExp('^' + protocol + ': false\\r?$', 'm'));
  const config=fs.readFileSync(require.resolve('../mediamtx.yml'),'utf8');
  assert.match(config,/^udpReadBufferSize: 2097152\r?$/m);
  assert.match(config,/^udpMaxPayloadSize: 1200\r?$/m);
});
test('screen runtime disables unused listener protocols independently of config file', () => {
  const code = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  for (const protocol of ['RTSP', 'RTMP', 'HLS', 'SRT']) assert.ok(code.includes(`MTX_${protocol}: 'false'`));
});
