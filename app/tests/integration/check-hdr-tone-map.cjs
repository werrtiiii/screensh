// Measures the receiver's HDR -> SDR output with synthetic 10-bit patch streams.
//   node tests/integration/check-hdr-tone-map.cjs [--decoder <old direct-decoder source>] [--json <file>]
// Without --decoder it asserts the expected result for the current source. With an older source it
// prints that version's numbers and asserts that it ignores the new metadata.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const app = path.resolve(__dirname, '../..');
const obs = path.join(app, '../obs-studio-node');
const work = path.join(app, '.runtime-probe', 'hdr-tone-map');
const option = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const decoder = path.resolve(option('--decoder') || path.join(app, 'native/receiver/direct-decoder-main.cpp'));
const W = 1280, H = 704, COLUMNS = 8, ROWS = 4;

const grays = [0, .5, 1, 2, 5, 10, 14, 20, 25.2, 30, 40, 50, 60, 70, 80, 100, 120, 140, 170, 203, 250, 300, 400, 600, 1000, 4000];
const patches = [...grays.map(n => ({ name:`${n}`, rgb:[n, n, n] })),
  { name:'R140', rgb:[140, 0, 0] }, { name:'G140', rgb:[0, 140, 0] }, { name:'B140', rgb:[0, 0, 140] },
  { name:'skin', rgb:[100, 62, 45] }, { name:'R1000', rgb:[1000, 0, 0] }, { name:'Y300', rgb:[300, 300, 0] }];

const pq = nits => {
  const y = (Math.min(Math.max(nits, 0), 10000) / 10000) ** 0.1593017578125;
  return ((0.8359375 + 18.8515625 * y) / (1 + 18.6875 * y)) ** 78.84375;
};
const to2020 = ([r, g, b]) => [.6274039 * r + .3292830 * g + .0433131 * b, .0690973 * r + .9195404 * g + .0113623 * b,
  .0163914 * r + .0880133 * g + .8955953 * b];
const hlg = rgb => {
  const display = to2020(rgb).map(v => Math.min(v, 1000) / 1000);
  const y = Math.max(.2627 * display[0] + .678 * display[1] + .0593 * display[2], 1e-9);
  return display.map(v => v * y ** (1 / 1.2 - 1))
    .map(e => e <= 1 / 12 ? Math.sqrt(3 * e) : .17883277 * Math.log(12 * e - .28466892) + .55991073);
};
const srgb = v => v <= .0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - .055;

function rawFrame(signal, kr, kb, depth) {
  const scale = 2 ** (depth - 8), Bytes = depth === 8 ? Uint8Array : Uint16Array;
  const y = new Bytes(W * H), u = new Bytes(W * H / 4), v = new Bytes(W * H / 4);
  const codes = patches.map(({ rgb }) => {
    const [r, g, b] = signal(rgb), luma = kr * r + (1 - kr - kb) * g + kb * b;
    return [16 + 219 * luma, 128 + 112 * (b - luma) / (1 - kb), 128 + 112 * (r - luma) / (1 - kr)].map(x => Math.round(x * scale));
  });
  for (let row = 0; row < H; row++) for (let x = 0; x < W; x++) {
    const code = codes[Math.floor(row * ROWS / H) * COLUMNS + Math.floor(x * COLUMNS / W)];
    y[row * W + x] = code[0];
    if (!(row & 1) && !(x & 1)) { const i = row / 2 * W / 2 + x / 2; u[i] = code[1]; v[i] = code[2]; }
  }
  return Buffer.concat([y, u, v].map(a => Buffer.from(a.buffer)));
}

function run(file, args, input) {
  const result = spawnSync(file, args, { cwd:obs, input, maxBuffer:64 * 1024 * 1024, windowsHide:true });
  if (result.status !== 0) throw result.error || Error(`${path.basename(file)} ${args.join(' ')} -> ${result.status}: ${result.stderr}`);
  return result;
}

const hevcEncoders = [['hevc_nvenc', ['-preset', 'p1', '-tune', 'lossless', '-bf', '0']], ['hevc_amf', ['-qp_i', '1', '-qp_p', '1']]];
function encode(name, frame, depth, trc, wide, hevc) {
  const output = path.join(work, name), input = Buffer.concat(Array(12).fill(frame));
  const format = depth === 10 ? 'yuv420p10le' : 'yuv420p';
  const attempts = hevc ? hevcEncoders : [['libaom-av1', ['-aom-params', 'lossless=1', '-cpu-used', '8', '-usage', 'realtime', '-lag-in-frames', '0']]];
  let failure;
  for (const [codec, args] of attempts) {
    try {
      run(path.join(obs, 'ffmpeg.exe'), ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', format, '-s', `${W}x${H}`, '-r', '30', '-i', '-',
        '-c:v', codec, ...args, ...(hevc && depth === 10 ? ['-profile:v', 'main10', '-pix_fmt', 'p010le'] : []),
        // Encoder options alone lose the transfer tag: FFmpeg takes it from the frames.
        '-vf', `setparams=range=tv:color_primaries=${wide ? 'bt2020' : 'bt709'}:color_trc=${trc}:colorspace=${wide ? 'bt2020nc' : 'bt709'}`,
        '-f', hevc ? 'hevc' : 'ivf', output], input);
      return output;
    } catch (error) { failure = error; }
  }
  throw failure;
}

function buildStreams() {
  fs.mkdirSync(work, { recursive:true });
  const frames = { pq:rawFrame(rgb => to2020(rgb).map(pq), .2627, .0593, 10), hlg:rawFrame(hlg, .2627, .0593, 10),
    sdr:rawFrame(rgb => rgb.map(v => srgb(Math.min(v / 300, 1))), .2126, .0722, 8) };
  const streams = {};
  for (const [kind, frame] of Object.entries(frames)) for (const codec of ['hevc', 'av1']) {
    streams[`${kind}-${codec}`] = encode(`${kind}-${codec}.${codec === 'hevc' ? 'hevc' : 'ivf'}`, frame, kind === 'sdr' ? 8 : 10,
      { pq:'smpte2084', hlg:'arib-std-b67', sdr:'bt709' }[kind], kind !== 'sdr', codec === 'hevc');
  }
  return streams;
}

function buildProbe() {
  const headers = path.join(app, '.runtime-probe/ffmpeg-sdk/ffmpeg-7.1.1');
  if (!fs.existsSync(headers)) throw Error('Run npm run build:direct-decoder first');
  const output = path.join(work, 'hdr-tone-map-probe.exe');
  run('g++', ['-std=c++17', '-O2', '-static', '-D_WIN32_WINNT=0x0A00', '-I', headers, `-DSCREENSH_DECODER_SOURCE="${decoder.replaceAll('\\', '/')}"`,
    path.join(__dirname, 'hdr-tone-map-probe.cpp'), ...['avcodec-61.dll', 'avutil-59.dll', 'avformat-61.dll'].map(f => path.join(obs, f)),
    '-ldxguid', '-o', output]);
  return output;
}

const streams = buildStreams(), probe = buildProbe(), results = {};
function measure(stream, mode, nits = 0) {
  const result = run(probe, [streams[stream], mode, String(nits)]);
  const values = JSON.parse(result.stdout);
  const measured = Object.fromEntries(patches.map(({ name }, i) => [name, values[i]]));
  results[`${stream} ${mode} white=${nits || 'none'}`] = { diagnostics:result.stderr.toString().trim(), measured };
  return measured;
}

const modes = ['gpu', 'readback', 'software'];
for (const stream of Object.keys(streams)) for (const mode of modes) {
  measure(stream, mode);
  if (option('--decoder')) {
    // An older receiver must ignore the metadata: same picture with and without it.
    assert.deepEqual(measure(stream, mode, 140), results[`${stream} ${mode} white=none`].measured);
  } else if (!stream.startsWith('sdr')) for (const nits of [80, 140, 203, 300]) measure(stream, mode, nits);
}
if (option('--json')) fs.writeFileSync(option('--json'), JSON.stringify(results, null, 1));
const shown = ['0', '5', '14', '25.2', '50', '80', '100', '140', '203', '300', '1000', '4000'];
console.log(['case'.padEnd(34), ...shown.map(n => n.padStart(6))].join(''));
for (const [name, { measured }] of Object.entries(results))
  console.log([name.padEnd(34), ...shown.map(n => measured[n][0].toFixed(1).padStart(6))].join(''));

if (!option('--decoder')) {
  const expectedGray = (nits, white) => {
    const knee = white ? .8 : .75, level = Math.min(nits, 10000) / (white || 203), over = level - knee;
    return 16 + 219 * srgb(over <= 0 ? level : knee + (1 - knee) * over / (over + 1 - knee));
  };
  for (const [name, { measured }] of Object.entries(results)) {
    const [stream, , white] = name.split(' ');
    if (stream.startsWith('sdr')) {
      // SDR shares must stay bit-exact.
      for (const { name:patch, rgb } of patches.slice(0, grays.length))
        assert.ok(Math.abs(measured[patch][0] - (16 + 219 * srgb(Math.min(rgb[0] / 300, 1)))) <= 1, `${name} ${patch}`);
      continue;
    }
    const gpu = results[name.replace(/ (readback|software) /, ' gpu ')].measured;
    for (const { name:patch } of patches) for (let i = 0; i < 3; i++)
      assert.ok(Math.abs(measured[patch][i] - gpu[patch][i]) <= 2, `${name} ${patch}: ${measured[patch]} vs GPU ${gpu[patch]}`);
    for (const nits of grays.filter(n => n <= 1000 && n >= 1)) {
      const [y, u, v] = measured[nits], expected = expectedGray(nits, Number(white.slice(6)) || 0);
      assert.ok(Math.abs(y - expected) <= 2, `${name} ${nits} nits: ${y}, expected ${expected.toFixed(1)}`);
      assert.ok(Math.abs(u - 128) <= 1 && Math.abs(v - 128) <= 1, `${name} ${nits} nits is tinted: ${u},${v}`);
    }
  }
  console.log('HDR_TONE_MAP_OK');
} else console.log('OLD_DECODER_IGNORES_METADATA');
