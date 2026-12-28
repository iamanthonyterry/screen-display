// A frame number and time drawn as 64 black/white blocks, large enough to survive NDI compression.
const BITS = 64;
const SPAN = 2 ** 40;

const checksum = bytes => bytes.reduce((a, b) => a ^ b, 0x5a);

function toBytes(seq, ms) {
  const t = ms % SPAN;
  const b = [(seq >> 8) & 255, seq & 255];
  for (let i = 4; i >= 0; i--) b.push(Math.floor(t / 2 ** (8 * i)) % 256);
  return [...b, checksum(b)];
}

// data: tightly packed 4 bytes per pixel
function encode(data, width, seq, ms) {
  const size = Math.floor(width / BITS);
  toBytes(seq, ms).forEach((byte, i) => {
    for (let bit = 0; bit < 8; bit++) {
      const v = byte & (128 >> bit) ? 255 : 0;
      const x0 = (i * 8 + bit) * size;
      for (let y = 0; y < size; y++) for (let x = x0; x < x0 + size; x++) data.set([v, v, v, 255], (y * width + x) * 4);
    }
  });
}

// luma(x, y) -> 0..255
function decode(luma, width) {
  const size = Math.floor(width / BITS);
  const bytes = [];
  for (let i = 0; i < 8; i++) {
    let byte = 0;
    for (let bit = 0; bit < 8; bit++) if (luma((i * 8 + bit) * size + (size >> 1), size >> 1) > 127) byte |= 128 >> bit;
    bytes.push(byte);
  }
  if (checksum(bytes.slice(0, 7)) !== bytes[7]) return null;
  return { seq: (bytes[0] << 8) | bytes[1], ms: bytes.slice(2, 7).reduce((a, b) => a * 256 + b, 0) };
}

// frames: [{ seq, latency }] in arrival order
function summarize(frames) {
  let skipped = 0, repeated = 0;
  for (let i = 1; i < frames.length; i++) {
    const step = (frames[i].seq - frames[i - 1].seq) & 0xffff;
    if (step === 0) repeated++;
    else skipped += step - 1;
  }
  const sorted = frames.map(f => f.latency).sort((a, b) => a - b);
  const pct = p => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
  return {
    received: frames.length, unique: frames.length - repeated, skipped, repeated,
    latencyMs: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: pct(1) },
  };
}

module.exports = { encode, decode, summarize, SPAN };
