const os = require('node:os');

function videoEncoderSettings(encoder, bitrate, frameRate, dynamicBitrate = true) {
  const common = { bitrate, rate_control: dynamicBitrate ? 'VBR' : 'CBR', keyint_sec: 2, bf: 0, repeat_headers: true };
  if (encoder === 'nvenc-av1' || encoder === 'nvenc-hevc') return { ...common, preset: 'p1', tune: 'ull', multipass: 'disabled', profile: 'main', lookahead: false, adaptive_quantization: false };
  if (encoder === 'qsv-hevc') return { ...common, target_usage: 'TU4', latency: 'ultra-low', profile: 'main', bframes: 0 };
  if (encoder === 'qsv-av1') return { ...common, target_usage: 'TU4', latency: 'ultra-low', bframes: 0 };
  if (encoder === 'amf-av1' || encoder === 'amf-hevc') return { ...common, preset: 'speed', profile: 'main', pre_analysis: false };
  if (encoder === 'nvenc') return { ...common, preset: 'p1', tune: 'ull', multipass: 'disabled', profile: 'high', lookahead: false, adaptive_quantization: false };
  if (encoder === 'qsv') return { ...common, target_usage: 'TU4', latency: 'ultra-low', profile: 'high', bframes: 0 };
  if (encoder === 'amf') return {
    ...common, preset: 'speed', profile: 'high',
    // OBS's simple output overrides the AMF preset and keyframe interval.
    // The AMF plugin applies its native options after those defaults.
    ffmpeg_opts: ['QualityPreset=1', ...(frameRate ? [`IDRPeriod=${frameRate * 2}`, `HeaderInsertionSpacing=${frameRate * 2}`] : [])].join(' '),
  };
  // zerolatency enables sliced threads. Multiple slices break continuous H.264
  // decoding on our WHIP/WHEP path. Keep sliced-threads=0 while using 2-4 frame threads.
  const threads = Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2)));
  return { ...common, preset: 'veryfast', tune: 'zerolatency', profile: 'baseline', x264opts: `sliced-threads=0 threads=${threads}` };
}
module.exports = { videoEncoderSettings };
