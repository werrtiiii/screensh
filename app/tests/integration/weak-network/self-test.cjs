// Fast checks of the measuring tools themselves. No media processes are started.
const assert = require('node:assert/strict');
const { Shaper } = require('./proxy.cjs');
const { stalls, compareLuma, fecLevel, replaySuggestion } = require('./metrics.cjs');
const { barBits, readBar, encode, decoder, BAR } = require('./wire.cjs');

function play(options, { seconds = 20, kbps = 4000, seed = 7 } = {}) {
  const out = [], drops = { loss:0, queue:0 }, size = 1000, shaper = new Shaper(options, seed, bytes => out.push(bytes.id));
  let sent = 0;
  shaper.active = true;
  for (let t = 0; t < seconds * 1000; t += (size + 28) * 8 / kbps) {
    const result = shaper.push({ length:size, id:sent++ }, t + 1000, t);
    if (result.drop) drops[result.drop]++;
    shaper.flush(t + 1000);
  }
  return { out, drops, sent, kbps:out.length * (size + 28) * 8 / seconds / 1000 };
}
const lossy = play({ loss:.03 });
assert.ok(Math.abs(lossy.drops.loss / lossy.sent - .03) < .006, '丢包率');
assert.deepEqual(play({ loss:.03 }).out, lossy.out, '相同种子结果一致');
assert.notDeepEqual(play({ loss:.03 }, { seed:8 }).out, lossy.out, '不同种子结果不同');
const capped = play({ capKbps:1400 });
assert.ok(capped.kbps > 1370 && capped.kbps <= 1415 && capped.drops.queue, '限速');
const stepped = play({ capSteps:[{ at:5, capKbps:1000 }, { at:10 }] });
assert.ok(stepped.kbps > 3150 && stepped.kbps < 3350, '分段限速');
const burst = play({ burst:{ everySec:5, ms:[100] } }).drops.loss;
assert.ok(burst > 180 && burst < 210, '突发丢包');
const ordered = ids => ids.every((id, i) => !i || id > ids[i - 1]);
assert.ok(ordered(play({ jitterMs:60 }).out), '抖动保持顺序');
assert.ok(!ordered(play({ jitterMs:30, reorder:true }).out), '乱序抖动');

assert.deepEqual(stalls([10, 20, 250, 260], 0, 300), { count:1, longestMs:230, totalMs:230 });
assert.deepEqual([3500, 3220, 2730, 2275, 1750, 1400].map(k => fecLevel(k, 3500)), [20, 25, 35, 45, 60, 80]);
const feedback = { congested:1, framesDropped:0, lossPermille:0, jitterMs:0, rttMs:30, hasSamples:1, t:0 };
assert.deepEqual(replaySuggestion([feedback, feedback], 1000).map(s => s.kbps), [1000, 850]);
const plane = Buffer.alloc(1280 * 720, 100), other = Buffer.alloc(1280 * 720, 110);
assert.equal(compareLuma(plane, plane, 1280, 720).ssim, 1);
assert.ok(Math.abs(compareLuma(plane, other, 1280, 720).psnr - 28.13) < .01);
for (const tick of [0, 1, 123456, 0xffffff]) {
  barBits(tick).forEach((bit, i) => {
    for (let y = 0; y < BAR.height; y++) plane.fill(bit ? 235 : 16, y * 1280 + i * BAR.width, y * 1280 + (i + 1) * BAR.width);
  });
  assert.equal(readBar(plane, 1280), tick);
}
const messages = [], feed = decoder((message, binary) => messages.push([message, binary.toString()]));
for (const byte of Buffer.concat([encode({ a:1 }, Buffer.from('xyz')), encode({ b:2 })])) feed(Buffer.from([byte]));
assert.deepEqual(messages, [[{ a:1 }, 'xyz'], [{ b:2 }, '']]);
console.log('弱网测试工具自检通过');
