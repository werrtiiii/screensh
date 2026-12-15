const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createVideoEncoder } = require('../main/video-encoder');
const { ObsEngine } = require('../main/obs-engine');
test('direct encoder preflight creates and releases the selected native encoder', () => {
  let released=0;
  const engine=new ObsEngine('unused');
  engine.init=()=>{engine.osn={VideoEncoderFactory:{types:()=>['obs_nvenc_h264_tex'],create:()=>({id:'obs_nvenc_h264_tex',release(){released++;}})}};};
  engine.checkVideoEncoder('nvenc');
  assert.equal(released,1);
});
test('silent WHIP shares omit the audio encoder and select the video-only output', async () => {
  for (const shareAudio of [false, true, undefined]) {
    const audioExpected = shareAudio !== false;
    const audioEncoders = [];
    let serviceSettings, streamAudio;
    const engine = new ObsEngine('unused');
    engine.osn = {
      VideoEncoderFactory: { types: () => ['obs_x264'], create: () => ({ id: 'obs_x264', release() {} }) },
      AudioEncoderFactory: { create: id => { audioEncoders.push(id); return { id, bitrate: 0, release() {} }; } },
      ServiceFactory: { types: () => ['whip_custom'], create: (_id, _name, settings) => { serviceSettings = settings; return {}; } },
      SimpleStreamingFactory: { create: () => {
        const stream = { start() { this.signalHandler({ signal: 'start' }); } };
        Object.defineProperty(stream, 'audioEncoder', {
          get: () => streamAudio,
          set: value => { if (!value) throw Error('Invalid audio encoder'); streamAudio = value; },
        });
        return stream;
      } },
      ReconnectFactory: { create: () => ({ enabled: true }) },
    };
    engine.preparing = Promise.resolve({ video: {}, result: { width: 1280, height: 720, bitrate: 2500 } });
    await engine.startOutput('main', { shareAudio, videoEncoder: 'x264', audioBitrate: 96 }, 'http://localhost/live/whip');
    streamAudio = engine.outputs.get('main').stream.audioEncoder;
    assert.deepEqual(audioEncoders, [audioExpected ? 'ffmpeg_opus' : 'ffmpeg_aac']);
    assert.equal(streamAudio.id, audioExpected ? 'ffmpeg_opus' : 'ffmpeg_aac');
    assert.equal(serviceSettings.video_only, !audioExpected);
    assert.equal(serviceSettings.bearer_token,undefined);
    await engine.startOutput('__web_share__',{shareAudio,webShareToken:'bridge-token'},'https://example.test/web-share/whip');
    assert.equal(serviceSettings.bearer_token,'bridge-token');
  }
});
test('bundled native factory receives AMD/QSV aliases and verifies returned OBS IDs', () => {
  for (const [choice, alias, actual] of [['amf', 'amd', 'h264_texture_amf'], ['qsv', 'qsv', 'obs_qsv11_v2'], ['nvenc', 'nvenc', 'obs_nvenc_h264_tex']]) {
    const calls = [];
    const result = createVideoEncoder({ types: () => [actual], create: id => {
      calls.push(id); return { id: id === alias ? actual : 'obs_x264', release() {} };
    } }, choice, {}, 'test');
    assert.equal(result.id, actual); assert.deepEqual(calls, [alias]);
  }
});
test('QSV accepts hardware encoding with system-memory frame transfer', () => {
  const value = { id: 'obs_qsv11_soft_v2', release() {} };
  assert.equal(createVideoEncoder({ types: () => ['obs_qsv11_v2'], create: () => value }, 'qsv', {}, 'test'), value);
});
test('QSV supports older H264 plugin and refuses software substitution', () => {
  const calls = [];
  assert.equal(createVideoEncoder({ types: () => ['obs_qsv11'], create: id => {
    calls.push(id); if (id !== 'obs_qsv11') throw Error('Unavailable'); return { id, release() {} };
  } }, 'qsv', {}, 'test').id, 'obs_qsv11');
  assert.ok(calls.includes('obs_qsv11'));
  assert.throws(() => createVideoEncoder({ types: () => ['obs_qsv11_v2'], create: () => ({ id: 'obs_x264', release() {} }) }, 'qsv', {}, 'test'), /实际加载 obs_x264/);
});
test('AMF accepts OBS hardware frame-transfer reroute', () => {
  const value = { id: 'h264_fallback_amf', release() { throw Error('Must retain valid encoder'); } };
  assert.equal(createVideoEncoder({ types: () => ['h264_texture_amf'], create: () => value }, 'amf', {}, 'test'), value);
});
test('AMF retries internal hardware path and releases substituted software encoder', () => {
  let released = 0; const requested = [];
  const factory = { types: () => ['h264_texture_amf'], create: id => {
    requested.push(id); return { id: requested.length === 1 ? 'obs_x264' : 'h264_fallback_amf', release() { released++; } };
  } };
  assert.equal(createVideoEncoder(factory, 'amf', {}, 'test').id, 'h264_fallback_amf');
  assert.deepEqual(requested, ['amd', 'h264_texture_amf']); assert.equal(released, 1);
});
test('failed AMD paths never silently return software or another vendor', () => {
  let released = 0;
  assert.throws(() => createVideoEncoder({ types: () => ['h264_texture_amf'], create: () => ({ id: 'obs_x264', release() { released++; } }) }, 'amf', {}, 'test'), /实际加载 obs_x264/);
  assert.equal(released, 3);
});

test('NVENC recognizes legacy hardware encoders without accepting x264', () => {
  const factory = { types: () => ['ffmpeg_nvenc'], create: () => ({ id: 'ffmpeg_nvenc', release() {} }) };
  assert.equal(createVideoEncoder(factory, 'nvenc', {}, 'test').id, 'ffmpeg_nvenc');
  assert.throws(() => createVideoEncoder({ types: () => ['obs_x264'], create() { throw Error('Must not call'); } }, 'nvenc', {}, 'test'), /NVENC 需要 NVIDIA/);
});

test('AV1 selections require a matching hardware encoder and never substitute H.264 or software AV1', () => {
  for (const [choice, id] of [['nvenc-av1', 'obs_nvenc_av1_tex'], ['qsv-av1', 'obs_qsv11_av1'], ['amf-av1', 'av1_texture_amf']]) {
    let released = 0;
    const factory = { types: () => [id], create: name => name === id ? { id } : { id: 'obs_x264', release() { released++; } } };
    assert.equal(createVideoEncoder(factory, choice, {}, 'test').id, id);
    assert.equal(released, 1);
    assert.throws(() => createVideoEncoder({ types: () => ['ffmpeg_svt_av1'] }, choice, {}, 'test'), /未提供所选的 AV1/);
  }
});

test('HEVC selections keep the hardware codec and configure Main profile', () => {
  const { videoEncoderSettings } = require('../main/video-encoding.cjs');
  for (const [choice, id] of [
    ['nvenc-hevc', 'obs_nvenc_hevc_tex'],
    ['qsv-hevc', 'obs_qsv11_hevc'],
    ['amf-hevc', 'h265_texture_amf'],
  ]) {
    const settings = videoEncoderSettings(choice, 900, 60);
    assert.equal(settings.profile, 'main');
    assert.equal(settings.bitrate, 900);
    assert.equal(settings.repeat_headers, true);
    assert.equal(settings.bf, 0);
    let rejected = 0;
    const factory = { types: () => [id], create: name =>
      name === id ? { id } : { id: 'obs_x264', release() { rejected++; } } };
    assert.equal(createVideoEncoder(factory, choice, settings, 'test').id, id);
    assert.equal(rejected, 1);
    assert.throws(() => createVideoEncoder({ types: () => ['obs_x264'] }, choice, settings, 'test'));
  }
});
