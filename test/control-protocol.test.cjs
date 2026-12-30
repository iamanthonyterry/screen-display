'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = require('../control-protocol');

test('pairing keys are easy to read and type', () => {
  for (let i = 0; i < 50; i++) {
    const k = P.newKey();
    assert.strictEqual(k.length, P.KEY_LENGTH);
    assert.ok(P.isKey(k));
    assert.doesNotMatch(k, /[01OI]/);
  }
  assert.strictEqual(P.formatKey('abcdefghjkmn'), 'ABCD-EFGH-JKMN');
  assert.strictEqual(P.normalizeKey(' abcd-efgh jkmn '), 'ABCDEFGHJKMN');
  assert.ok(P.isKey('abcd-efgh-jkmn'));
  assert.ok(!P.isKey('ABCD-EFGH-JKM0'));
  assert.ok(!P.isKey('ABCD'));
});

test('the proof matches only the same key and nonce', () => {
  const key = 'ABCD-EFGH-JKMN', nonce = P.newNonce();
  const good = P.proof('abcdefghjkmn', nonce);
  assert.ok(P.proofMatches(key, nonce, good));
  assert.ok(P.proofMatches(key, nonce, good.toUpperCase()));
  assert.ok(!P.proofMatches(key, P.newNonce(), good));
  assert.ok(!P.proofMatches('ABCD-EFGH-JKMP', nonce, good));
  assert.ok(!P.proofMatches(key, nonce, 'nope'));
  assert.ok(!P.proofMatches(key, nonce, undefined));
});

test('a known proof, so other apps can check theirs', () => {
  // HMAC-SHA256 with the key without dashes as the secret, over the nonce text, as lowercase hex.
  assert.strictEqual(P.proof('ABCD-EFGH-JKMN', '00112233445566778899aabbccddeeff'),
    require('crypto').createHmac('sha256', 'ABCDEFGHJKMN').update('00112233445566778899aabbccddeeff').digest('hex'));
});

test('commands are checked and only their own fields kept', () => {
  assert.deepStrictEqual(P.normalizeCommand({ c: 'ink.clear', extra: 1 }), { ok: true, cmd: { c: 'ink.clear' }, to: 'canvas' });
  assert.deepStrictEqual(P.normalizeCommand({ c: 'pen.set', pen: '3' }).cmd, { c: 'pen.set', pen: 3 });
  assert.deepStrictEqual(P.normalizeCommand({ c: 'pen.set', name: ' Highlighter ' }).cmd, { c: 'pen.set', name: 'Highlighter' });
  assert.strictEqual(P.normalizeCommand({ c: 'pen.set' }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'pen.color', color: '#FF0000' }).cmd, { c: 'pen.color', color: '#ff0000' });
  assert.strictEqual(P.normalizeCommand({ c: 'pen.color', color: 'red' }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'pen.size', size: 1.26 }).cmd, { c: 'pen.size', size: 1.3 });
  assert.strictEqual(P.normalizeCommand({ c: 'pen.size', size: 9 }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'area.set', width: 'half', side: 'right' }).cmd, { c: 'area.set', width: 'half', side: 'right' });
  assert.strictEqual(P.normalizeCommand({ c: 'area.set', width: '0.5' }).ok, false);
  assert.strictEqual(P.normalizeCommand({ c: 'area.set' }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'background.set', mode: 'blank', color: '#000000' }).cmd,
    { c: 'background.set', mode: 'blank', color: '#000000' });
  assert.strictEqual(P.normalizeCommand({ c: 'background.set' }).ok, false);
  assert.strictEqual(P.normalizeCommand({ c: 'notes.set', text: 'x'.repeat(20001) }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'notes.size', size: '24' }).cmd, { c: 'notes.size', size: 24 });
  assert.strictEqual(P.normalizeCommand({ c: 'notes.size', size: 25 }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'canvas.output', target: 'ndi' }), { ok: true, cmd: { c: 'canvas.output', target: 'ndi' }, to: 'main' });
  assert.deepStrictEqual(P.normalizeCommand({ c: 'canvas.output', target: 69733632 }).cmd, { c: 'canvas.output', target: '69733632' });
  assert.deepStrictEqual(P.normalizeCommand({ c: 'canvas.output' }).cmd, { c: 'canvas.output', target: '' });
  assert.strictEqual(P.normalizeCommand({ c: 'canvas.output', target: '../x' }).ok, false);
  assert.strictEqual(P.normalizeCommand({ c: 'remote.set', on: 'yes' }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'beam.start' }).cmd, { c: 'beam.start', bpm: 120, beats: 64, flashes: 1 });
  assert.strictEqual(P.normalizeCommand({ c: 'beam.start', bpm: 400 }).ok, false);
  assert.strictEqual(P.normalizeCommand({ c: 'beam.mode', mode: 'party' }).ok, false);
  assert.deepStrictEqual(P.normalizeCommand({ c: 'preview.start' }).cmd, { c: 'preview.start', fps: 2, width: 480 });
  assert.strictEqual(P.normalizeCommand({ c: 'preview.start', fps: 30 }).ok, false);
  assert.strictEqual(P.normalizeCommand({ c: 'toString' }).ok, false);
  assert.strictEqual(P.normalizeCommand({ c: 'constructor' }).ok, false);
  assert.strictEqual(P.normalizeCommand(null).ok, false);
});

test('a beat show at a tempo', () => {
  const s = P.beamShow({ bpm: 120, beats: 4, flashes: 2 });
  assert.deepStrictEqual(s.beats, [0, 500, 1000, 1500]);
  assert.strictEqual(s.beatMs, 500);
  assert.strictEqual(s.onMs, 125);
  assert.strictEqual(s.flashes, 2);
});

const base = () => ({
  canvas: { open: true, hidden: false, pen: { index: 0, name: 'Red marker', color: '#ff3b30' }, remote: { viewers: 0 } },
  output: { target: 'ndi', wanted: 'ndi', error: '' },
  beam: { open: true, mode: 'show', phones: 3 },
});
const names = (a, b) => P.statusEvents(a, b).map(e => e.name);

test('status changes make events', () => {
  assert.deepStrictEqual(P.statusEvents(null, base()), []);
  assert.deepStrictEqual(names(base(), base()), []);

  let a = base(), b = base();
  b.canvas.hidden = true; b.canvas.pen = { index: 1, name: 'Highlighter', color: '#ffe600' }; b.canvas.remote.viewers = 2;
  assert.deepStrictEqual(names(a, b), ['ink.hidden', 'pen.changed', 'remote.viewerJoined']);
  assert.deepStrictEqual(names(b, a), ['ink.shown', 'pen.changed', 'remote.viewerLeft']);

  a = base(); b = base(); b.canvas = { open: false }; b.output = { target: '', wanted: '' };
  assert.deepStrictEqual(names(a, b), ['canvas.closed', 'output.changed']);
  assert.deepStrictEqual(names(b, a), ['canvas.opened', 'output.changed']);

  a = base(); b = base(); b.beam.mode = 'quiz'; b.beam.phones = 5;
  assert.deepStrictEqual(names(a, b), ['beam.modeChanged', 'beam.phonesChanged']);
  b = base(); b.beam = { open: false };
  assert.deepStrictEqual(names(a, b), ['beam.closed']);
});

test('an output that stops without being asked is lost, and back when it returns', () => {
  const on = base(), gone = base(), off = base();
  gone.output = { target: '', wanted: 'ndi', error: '' };
  off.output = { target: '', wanted: '', error: '' };
  assert.deepStrictEqual(names(on, gone), ['output.changed', 'output.lost']);
  assert.deepStrictEqual(names(gone, on), ['output.changed', 'output.back']);
  // turned off on purpose: no loss
  assert.deepStrictEqual(names(on, off), ['output.changed']);
  assert.deepStrictEqual(names(gone, off), []);
});
