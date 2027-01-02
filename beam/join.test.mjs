// The phone page's beat arithmetic, read out of join.js. Run with: node --test beam/join.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('public/join.js', import.meta.url), 'utf8');
const take = (name) => source.match(new RegExp(`^function ${name}\\(.*?^}$`, 'ms'))[0];
const show = { pattern: 'all', phone: 0 };
const { pulsesFrom, patternOn } = new Function('show', `${take('pulsesFrom')}\n${take('patternOn')}\nreturn { pulsesFrom, patternOn };`)(show);

const blinks = (pattern, phone) => Object.assign(show, { pattern, phone }) && [0, 1, 2, 3].map((beat) => patternOn(beat));

test('groups take turns', () => {
  assert.deepEqual(blinks('all', 3), [true, true, true, true]);
  assert.deepEqual(blinks('alternate', 2), [true, false, true, false]);
  assert.deepEqual(blinks('alternate', 3), [false, true, false, true]);
  assert.deepEqual(blinks('rolling', 0), [true, true, false, false]);
});

test('beats become timed pulses', () => {
  assert.deepEqual(pulsesFrom({ startAt: 1000, beats: [0, 600], onMs: 100 }), [
    { start: 1000, end: 1100, beat: 0 },
    { start: 1600, end: 1700, beat: 1 },
  ]);
  // Two flashes a beat split it in half and keep its number.
  assert.deepEqual(pulsesFrom({ startAt: 0, beats: [0], beatMs: 400, flashes: 2, onMs: 50, beatOffset: 7 }), [
    { start: 0, end: 50, beat: 7 },
    { start: 200, end: 250, beat: 7 },
  ]);
  assert.deepEqual(pulsesFrom({ startAt: 'soon', beats: [0] }), []);
});
