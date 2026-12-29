const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sd-next-'));

test('1.x settings come over; bad values are left out', () => {
  const r = store.fromV1({
    'sd.pen': '3', 'sd.size': '99', 'sd.remotePin': '"4321"', 'sd.midiMap': '{"clear":60,"pen0":null,"undo":400}',
    'sd.fit': '{broken', 'beam-midi-input': '"x"',
  }, { ndiSize: '4k' });
  assert.ok(require('../pin').matches('4321', r.canvas.remotePin));
  delete r.canvas.remotePin;
  assert.deepStrictEqual(r, { canvas: { pen: 3, midiMap: { clear: 60, pen0: null } }, ndiSize: '4k' });
  assert.strictEqual(store.fromV1({}, undefined).ndiSize, '1080');
});

test('a saved file reads back, and an unreadable one is set aside', () => {
  const dir = tmp(), file = path.join(dir, 'show.json');
  assert.strictEqual(store.load(file).imported, false);
  const state = { ...store.load(file), imported: true, canvas: { pen: 2 } };
  store.save(file, state);
  assert.deepStrictEqual(store.load(file), state);
  fs.writeFileSync(file, 'not json');
  assert.strictEqual(store.load(file).imported, false);
  assert.ok(fs.readdirSync(dir).some(f => f.startsWith('show.json.unreadable-')));
});

test('a profile travels without secrets, and other files are refused', () => {
  const profile = store.cleanProfile({ name: 'Grace', accent: 'rose', logo: 'data:image/png;base64,AAAA', remotePin: '1234' });
  const text = store.exportProfile(profile);
  assert.ok(!text.includes('1234'));
  assert.deepStrictEqual(store.importProfile(text), profile);
  for (const bad of ['nope', '{"profile":{}}', 'x'.repeat(2_000_000)]) assert.throws(() => store.importProfile(bad));
  const odd = store.cleanProfile({ name: '  ', accent: '#123', logo: 'data:image/svg+xml;base64,AAAA' });
  assert.deepStrictEqual([odd.name, odd.accent, odd.logo], ['My organization', 'green', '']);
});

test('a saved Syphon output, from before 2.0 dropped it, loads as off', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-sy-')), 'state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, outputs: { ndi: true, syphon: true } }));
  assert.deepStrictEqual(store.load(file).outputs, { display: '', ndi: true });
});
