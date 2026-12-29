const test = require('node:test');
const assert = require('node:assert');
const show = require('../beam-show');

test('tempo becomes a beat list, and a typed list sets its own flash length', () => {
  assert.deepEqual(show.beatList(120, 3), [0, 500, 1000, 1500, 2000, 2500, 3000]);
  assert.deepEqual(show.parseBeats('1000, 0 500 x -1'), [0, 500, 1000]);
  assert.equal(show.listBeatMs([0, 400, 800, 1500]), 400);
});

test('MIDI clock at 100 BPM sends beats on its own grid, and Stop ends them', () => {
  let t = 1000;
  const sent = [];
  const beat = show.createBeat({ request: async (route, body) => { sent.push([route, body]); return { ok: true }; }, onChange() {}, now: () => t, wall: () => 1e6 + t });
  beat.setFollow(true);
  beat.midi([0xfa], t);
  for (let i = 0; i < 72; i++) { t += 25; beat.midi([0xf8], t); } // 24 ticks of 25 ms is 600 ms a beat
  assert.equal(Math.round(beat.state.clockBpm), 100);
  beat.midi([0xfb], t);
  const clock = sent.filter(s => s[0] === 'clock').at(-1)[1];
  assert.equal(clock.beats[1] - clock.beats[0], 600);
  assert.equal(clock.onMs, 150);
  beat.midi([0xfc], t);
  assert.equal(sent.at(-1)[0], 'stop');
  beat.set({ notes: true });
  beat.midi([0x90, 60, 90], t, true); // bound to a Canvas action
  assert.equal(sent.at(-1)[0], 'stop');
  beat.midi([0x90, 61, 90], t);
  assert.equal(sent.at(-1)[0], 'flash');
  beat.dispose();
});

test('health names the phones that need attention, and the show check fails without them', () => {
  const devices = [{ id: 'a1', name: 'Ann', online: false }, { id: 'b2', online: true, caps: { synced: true, rtt: 200, torch: 'yes' } }];
  assert.deepEqual(show.health(devices, { mode: 'show' }), ['1 offline: Ann', '1 with a clock error over 40 ms: Phone B2']);
  const rows = show.showCheck({ beam: { running: true, devices, info: { lanIp: '10.0.0.2', settings: {} }, qr: { mode: 'off' }, video: false }, out: {}, show: { program: 's' } });
  assert.deepEqual(rows.map(r => r[1]), [true, true, false, false, false, false]);
  const output = over => show.showCheck({ beam: { running: true, devices, info: {}, qr: { mode: 'off' } }, show: { program: 'phone:b2', scenes: [] }, out: { display: 'window', errors: [], phones: { b2: { live: true } }, ...over } }).find(r => r[0] === 'Output');
  assert.equal(output({})[1], true);
  assert.equal(output({ ndi: true, ndiStatus: null })[1], false);
  assert.equal(output({ errors: ['Display not found'] })[2], 'Display not found');
  assert.equal(output({ phones: {} })[1], false);
});
