const test = require('node:test');
const assert = require('node:assert');
const { encode, decode, summarize, SPAN } = require('./stamp');

test('a stamp reads back, and a damaged one is refused', () => {
  const width = 1920, data = Buffer.alloc(width * 40 * 4);
  const ms = Date.now();
  encode(data, width, 65535, ms);
  const luma = (x, y) => data[(y * width + x) * 4];
  assert.deepStrictEqual(decode(luma, width), { seq: 65535, ms: ms % SPAN });
  assert.strictEqual(decode((x, y) => (x < 30 ? 255 - luma(x, y) : luma(x, y)), width), null);
});

test('counts skipped and repeated frames across the 16-bit wrap', () => {
  const s = summarize([65534, 65535, 1, 1, 2].map(seq => ({ seq, latency: seq })));
  assert.deepStrictEqual([s.received, s.unique, s.skipped, s.repeated], [5, 4, 1, 1]);
});
