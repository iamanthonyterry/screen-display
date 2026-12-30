const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ex = require('../settings-export');

test('canvas settings keep only what 2.0 imports, and the PIN only as a hash', () => {
  const raw = {
    pen: 3, size: 1.5, customColor: '#123abc', areaWidth: 0.5, areaSide: 'right', remotePin: '4321',
    midiMap: { pen0: 64, clear: null, 'bad key!': 3 }, webTools: ['undo', 'clear'],
    pushedNotes: { text: 'sermon notes', v: 1 }, size2: 9, fit: 'stretch',
  };
  const out = ex.cleanCanvas(raw);
  assert.equal(out.pen, 3);
  assert.equal(out.areaSide, 'right');
  assert.deepEqual(out.midiMap, { pen0: 64, clear: null });
  assert.equal(out.fit, undefined, 'unknown values are dropped');
  assert.equal(out.pushedNotes, undefined, 'notes never go in the export');
  assert.ok(ex.isHash(out.remotePin));
  assert.ok(!JSON.stringify(out).includes('4321'), 'the PIN itself is not written');
  // the same PIN keeps its hash, a new one gets a new hash
  assert.deepEqual(ex.cleanCanvas(raw, out).remotePin, out.remotePin);
  assert.notDeepEqual(ex.cleanCanvas({ ...raw, remotePin: '9999' }, out).remotePin, out.remotePin);
});

test('the export carries the launcher settings and is written whole', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-export-'));
  const data = ex.buildExport({
    appVersion: '1.1.1',
    launcher: { ndiSize: '4k', control: { on: true, port: 8791, key: 'ABCDEFGHJKMN' } },
    canvas: {},
    now: new Date('2026-12-30T00:00:00Z'),
  });
  assert.equal(data.kind, 'screen-display-settings');
  assert.equal(data.version, 1);
  assert.equal(data.canvas, null, 'null until Canvas has been opened');
  assert.deepEqual(data.launcher, { ndiSize: '4k', control: { on: true, port: 8791, key: 'ABCDEFGHJKMN' } });
  ex.writeExport(dir, data);
  assert.deepEqual(ex.readExport(dir), data);
  assert.deepEqual(fs.readdirSync(dir), [ex.FILE], 'no temporary file left behind');
  fs.writeFileSync(path.join(dir, ex.FILE), '{"kind":"other"}');
  assert.equal(ex.readExport(dir), null);
});
