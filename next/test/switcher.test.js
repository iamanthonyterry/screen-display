const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sw = require('../switcher');
const { act, cleanShow, layers, createFade } = sw;
const store = require('../store');

test('the first start shows what Canvas showed', () => {
  const cam = cleanShow(null, { cam: 'abc', fit: 'cover' });
  assert.deepStrictEqual([cam.sources[0].type, cam.sources[0].device, cam.sources[0].fit], ['camera', 'abc', 'cover']);
  assert.strictEqual(cam.program, cam.scenes[0].id);
  const blank = cleanShow(null, { bgMode: 'blank', bgColor: '#00ff00', cam: 'abc' });
  assert.deepStrictEqual([blank.sources[0].type, blank.sources[0].color], ['color', '#00ff00']);
});

test('cut swaps Preview and Program; deleting what is live falls back', () => {
  let show = cleanShow(null);
  const first = show.program;
  show = cleanShow(act(show, { t: 'addSource', source: { type: 'color', color: '#ff0000', name: 'Red' } }));
  const red = show.scenes[1].id;
  show = cleanShow(act(show, { t: 'preview', ref: red }));
  show = cleanShow(act(show, { t: 'cut' }));
  assert.deepStrictEqual([show.program, show.preview], [red, first]);
  show = cleanShow(act(show, { t: 'removeScene', id: red }));
  assert.strictEqual(show.program, first);
  assert.strictEqual(act(show, { t: 'removeScene', id: first }), show, 'the last scene stays');
  show = cleanShow(act(show, { t: 'preview', ref: 'source:nothing' }));
  assert.strictEqual(show.preview, first);
});

test('unsafe values from a file are dropped', () => {
  const show = cleanShow({ sources: [{ id: 'a', type: 'image', file: '../../secret.png' }, { id: 'b', type: 'web' }, { id: '../x', type: 'color' }], scenes: [{ id: 's', a: 'gone', layout: 'spiral' }], routes: { ndi: 'source:gone', display: 'multiview' }, fadeMs: 1e9 });
  assert.deepStrictEqual(show.sources.map(s => [s.id, s.file]), [['a', '']]);
  assert.deepStrictEqual(show.scenes, [{ id: 's', name: 'Scene', layout: 'full', a: '', b: '' }]);
  assert.deepStrictEqual(show.routes, { display: 'multiview', ndi: 'program', syphon: 'program' });
  assert.strictEqual(show.fadeMs, 500);
});

test('scenes and routing return after a restart', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-sw-')), 'show.json');
  const show = cleanShow(act(cleanShow(null), { t: 'route', output: 'ndi', ref: 'clean' }));
  store.save(file, { ...store.load(file), show });
  assert.deepStrictEqual(store.load(file).show, show);
  fs.rmSync(path.dirname(file), { recursive: true });
});

test('layouts and fades', () => {
  assert.deepStrictEqual(layers({ layout: 'side', a: 'x', b: 'y' }, 100, 50).map(l => [l.source, l.x, l.w]), [['x', 0, 50], ['y', 50, 50]]);
  const fade = createFade('one');
  fade.go('two', 1000, 0);
  assert.deepStrictEqual(fade.at(250), { from: 'one', to: 'two', mix: 0.25 });
  fade.go('two', 0, 300); // Cut finishes it
  assert.deepStrictEqual(fade.at(300), { from: 'two', to: 'two', mix: 1 });
});

test('phone cameras and the Beam screen need no saved source, and tally follows them', () => {
  const show = sw.cleanShow({ sources: [{ id: 'c1', type: 'color' }], scenes: [{ id: 's1', layout: 'pip', a: 'phone:ab-1', b: 'c1' }, { id: 's2', a: 'phone:cd2' }], program: 's1', preview: 'phone:ef3', routes: { ndi: 'beam' } });
  assert.equal(show.scenes[0].a, 'phone:ab-1');
  assert.equal(show.preview, 'phone:ef3');
  assert.equal(show.routes.ndi, 'beam');
  assert.equal(sw.sceneFor('beam', show.scenes).a, 'beam');
  assert.deepEqual(sw.tally(show), { program: ['ab-1'], preview: ['ef3'] });
  assert.deepEqual(sw.tally(show, 's1', ['multiview', 'phone:gh4']).program, ['ab-1', 'gh4']); // routed to an output
  assert.deepEqual(sw.tally(show, 's2'), { program: ['ab-1', 'cd2'], preview: ['ef3'] }); // fading from s2
});

test('a removed cue or an emptied scene does not send Go astray', () => {
  let show = sw.cleanShow(null);
  show = sw.cleanShow(sw.act(show, { t: 'addSource', source: { type: 'color', color: '#ff0000' } }));
  for (const s of show.scenes) show = sw.cleanShow(sw.act(show, { t: 'addCue', ref: s.id }));
  show = sw.cueStep(sw.cueStep(show, { t: 'go' }).show, { t: 'go' }).show;
  const removed = sw.cleanShow(sw.act(show, { t: 'removeCue', id: show.cue }));
  assert.equal(removed.cue, show.cues[0].id);
  const emptied = sw.cleanShow(sw.act(show, { t: 'removeSource', id: show.sources[1].id }));
  assert.equal(sw.cueOk(emptied.cues[1], emptied), false);
});
