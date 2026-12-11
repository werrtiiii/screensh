// Shared by the runner and the source window: message framing and the on-screen tick code.
const TICKS_PER_SECOND = 120;
const BAR = { cells:32, width:40, height:32 };
const checksum = tick => (tick ^ tick >>> 8 ^ tick >>> 16 ^ 0xA5) & 255;

function barBits(tick) {
  const value = tick * 256 + checksum(tick);
  return Array.from({ length:BAR.cells }, (_, i) => Math.floor(value / 2 ** (31 - i)) % 2);
}
// Reads the tick from a luma plane. null means the code was too damaged to trust.
function readBar(luma, stride) {
  let value = 0;
  for (let i = 0; i < BAR.cells; i++) {
    let sum = 0, n = 0;
    for (let y = 10; y < 22; y += 3) for (let x = 12; x < 28; x += 3) { sum += luma[y * stride + i * BAR.width + x]; n++; }
    value = value * 2 + (sum / n > 125 ? 1 : 0);
  }
  const tick = Math.floor(value / 256);
  return value % 256 === checksum(tick) ? tick : null;
}
function encode(message, binary = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(8);
  header.writeUInt32LE(json.length, 0);
  header.writeUInt32LE(binary.length, 4);
  return Buffer.concat([header, json, binary]);
}
function decoder(onMessage) {
  let parts = [], size = 0;
  return chunk => {
    parts.push(chunk);
    size += chunk.length;
    while (size >= 8) {
      if (parts[0].length < 8) parts = [Buffer.concat(parts)];
      const json = parts[0].readUInt32LE(0), total = 8 + json + parts[0].readUInt32LE(4);
      if (size < total) return;
      const all = Buffer.concat(parts);
      parts = all.length > total ? [all.subarray(total)] : [];
      size -= total;
      onMessage(JSON.parse(all.subarray(8, 8 + json)), all.subarray(8 + json, total));
    }
  };
}
module.exports = { TICKS_PER_SECOND, BAR, barBits, readBar, encode, decoder };
