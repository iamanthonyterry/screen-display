// The whole Canvas path with a fake camera: draw, receive NDI, join as a phone, send MIDI.
// Run with: electron next/test/canvas.electron.js
const { app, BrowserWindow } = require('electron');
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

app.commandLine.appendSwitch('use-fake-device-for-media-stream');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-canvas-'));
app.setPath('userData', dir);
app.commandLine.appendSwitch('user-data-dir', dir);

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await fn()) return;
  throw new Error('timed out waiting for ' + what);
};
const probe = (name, seconds) => new Promise((resolve, reject) => {
  // plain Node: a separate program, like a receiver on the network
  const child = spawn('node', [path.join(__dirname, 'ndi-probe.js'), name, String(seconds)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const kill = setTimeout(() => child.kill(), (seconds + 30) * 1000);
  child.on('error', e => reject(new Error(`could not start the NDI probe: ${e.message}`)));
  child.on('close', (code, signal) => { clearTimeout(kill); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { reject(new Error(`the NDI probe said nothing (exit ${code || signal}) ${out.slice(-200)}`)); } });
});

const phone = (port, pin) => new Promise(resolve => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`), got = [];
  ws.on('open', () => ws.send(JSON.stringify({ t: 'login', pin })));
  ws.on('message', d => {
    const m = JSON.parse(d); got.push(m);
    if (m.t === 'auth') resolve({ ws, got, auth: m, send: x => ws.send(JSON.stringify(x)) });
  });
});

let failed = false;
const step = name => console.log('PASS', name);

async function ndi(js, win) {
  await js(`window.show.setOutput('ndi', true)`);
  let r = await probe('Screen Display Program', 3);
  assert.deepStrictEqual([r.error, r.width, r.height], [undefined, 1920, 1080]);
  assert.ok(r.red > 1000, 'the ink is not in the NDI picture: ' + JSON.stringify(r));
  assert.ok(r.changes > 20, 'the camera picture is not moving in NDI: ' + JSON.stringify(r));
  console.log('NDI full', JSON.stringify(r));
  step('NDI carries the camera and the ink, full width');

  win.minimize();
  r = await probe('Screen Display Program', 3);
  assert.ok(r.changes > 20, 'NDI stops when the window is minimized: ' + JSON.stringify(r));
  win.restore();
  step('NDI keeps moving while the window is minimized');

  await js(`window.engine.run('toggleHide')`);
  await wait(600);
  r = await probe('Screen Display Program', 1);
  assert.ok(r.red < 100, 'hidden ink is still sent: ' + r.red);
  await js(`window.engine.run('toggleHide')`);
  step('hiding the drawing removes it from NDI');

  await js(`window.engine.set('areaWidth', 0.5); window.engine.set('areaSide', 'right'); window.engine.set('bgMode', 'blank'); window.engine.set('bgColor', '#0000ff')`);
  await wait(1000);
  r = await probe('Screen Display Program', 2);
  console.log('NDI strip', JSON.stringify(r));
  assert.strictEqual(r.left[3], 0, 'outside the drawing area must be transparent');
  assert.ok(r.right[2] > 230 && r.right[0] < 30 && r.right[3] === 255, 'the blank colour is wrong: ' + r.right);
  step('a half-width area is transparent outside, and blank colour fills it');
  await js(`window.engine.set('areaWidth', 1); window.engine.set('bgMode', 'camera')`);
  await js(`window.show.setOutput('ndi', false)`);
}

async function main(win) {
  const js = (code, gesture) => win.webContents.executeJavaScript(code, gesture);
  const click = label => js(`[...document.querySelectorAll('[role=button]')].find(b => b.textContent === ${JSON.stringify(label)}).click()`);
  win.webContents.on('console-message', e => { if (e.level === 'error') console.log('CONSOLE', e.message); });
  await until('the engine', () => js('!!window.engine'));
  // Like 1.x, a camera that was never chosen is not opened unless it is NDI's, so choose one.
  await js(`navigator.mediaDevices.enumerateDevices().then(d => window.engine.camera(d.find(x => x.kind === 'videoinput').deviceId))`);
  await until('the camera', () => js(`document.querySelector('video').videoWidth > 0`));
  step('the fake camera shows in Program');

  const box = await js(`(() => { const r = document.querySelector('video').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  const drag = async (fx, fy, tx, ty) => {
    const at = (a, b, type) => win.webContents.sendInputEvent({ type, x: Math.round(box.x + a * box.w), y: Math.round(box.y + b * box.h), button: 'left', clickCount: 1 });
    at(fx, fy, 'mouseDown');
    for (let i = 1; i <= 10; i++) { at(fx + (tx - fx) * i / 10, fy + (ty - fy) * i / 10, 'mouseMove'); await wait(20); }
    at(tx, ty, 'mouseUp');
  };
  const inked = () => js(`(() => { const c = document.querySelectorAll('canvas')[0]; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; })()`);
  await drag(0.2, 0.3, 0.8, 0.7);
  await until('ink', async () => await inked() > 100);
  step('drawing with the mouse leaves ink');

  // NDI is skipped on CI; run it on a real computer.
  if (process.env.CI) console.log('SKIP NDI on CI');
  else await ndi(js, win);

  await js(`[...document.querySelectorAll('[role=button]')].find(b => b.textContent === 'Full screen').click()`, true); // needs a user gesture
  await until('full screen pens', () => js(`!!document.fullscreenElement && document.fullscreenElement.textContent.includes('Exit full screen')`));
  await wait(2500); // macOS animates into full screen
  // Ink and video must line up, so the drawing area keeps 16:9 on a screen of any shape.
  const shape = await js(`(() => { const r = document.querySelector('video').getBoundingClientRect(); return r.width / r.height; })()`);
  assert.ok(Math.abs(shape - 16 / 9) < 0.02, 'full screen is not 16:9: ' + shape);
  await click('Exit full screen');
  await until('full screen to end', () => js('!document.fullscreenElement'));
  step('full screen drawing offers pens and a way out');

  // remote
  const port = 8793;
  await js(`window.engine.set('remotePin', '135790'); window.engine.set('remotePort', ${port}); window.engine.set('remoteOn', true)`);
  await until('the remote server', () => new Promise(res => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.on('open', () => { s.close(); res(true); }); s.on('error', () => res(false)); }));
  await wait(500);
  const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  assert.ok(!page.includes('Lifepoint') && page.includes('My organization'), 'the phone page is not renamed');
  const wrong = await phone(port, '000000');
  assert.strictEqual(wrong.auth.ok, false);
  wrong.ws.close();
  const p = await phone(port, '135790');
  assert.strictEqual(p.auth.ok, true);
  await until('the drawing on the phone', () => p.got.some(m => m.t === 'state' && m.strokes.length === 1));
  const before = await inked();
  const id = p.auth.id + '.1';
  p.send({ t: 'ss', id, c: '#00ff00', w: 0.01, a: 1, cap: 'round', g: 0, e: 0, p: [0.1, 0.9] });
  p.send({ t: 'sp', id, p: [0.5, 0.9, 0.9, 0.9] });
  p.send({ t: 'se', id });
  await until('the phone stroke here', async () => await inked() > before + 100);
  await drag(0.3, 0.2, 0.6, 0.2);
  await until('this stroke on the phone', () => p.got.some(m => m.t === 'se'));
  p.send({ t: 'cmd', c: 'undo' });
  await until('undo', () => p.got.some(m => m.t === 'undo'));
  p.send({ t: 'cmd', c: 'clear' });
  await until('clear', async () => await inked() === 0);
  p.ws.close();

  // The real phone page: PIN, then live video over WebRTC.
  const mobile = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { backgroundThrottling: false } });
  await mobile.loadURL(`http://127.0.0.1:${port}/`);
  await mobile.webContents.executeJavaScript(`document.getElementById('pin').value = '135790'; document.getElementById('go').click()`);
  await until('video on the phone page', () => mobile.webContents.executeJavaScript(`document.getElementById('video').videoWidth > 0`), 20000);
  step('the phone page joins and receives the camera');
  mobile.destroy();
  await js(`window.show.state().then(s => window.show.saveProfile({ ...s.profile, name: 'Renamed Church' }))`);
  await until('the new name on the phone page', async () => (await (await fetch(`http://127.0.0.1:${port}/`)).text()).includes('Renamed Church'));
  step('renaming the organization reaches the phone page');
  step('a phone joins with the PIN, draws both ways, undoes and clears');

  // MIDI: the handler the input devices feed
  await js(`window.engine.run('pen0'); window.engine.midi([0x90, 62, 100])`);
  await js(`window.engine.set('learning', 'clear'); window.engine.midi([0x90, 40, 100])`);
  await click('Controls');
  await until('the learned note', () => js(`document.body.textContent.includes('E2 (40)')`));
  await drag(0.2, 0.5, 0.7, 0.5);
  await js(`window.engine.midi([0x90, 40, 100])`);
  await until('MIDI clear', async () => await inked() === 0);
  await click('Pens');
  assert.strictEqual(await js(`[...document.querySelectorAll('[aria-pressed=true]')].map(e => e.textContent).includes('Highlighter')`), true);
  step('MIDI notes change pens and clear, and Learn rebinds');

  await click('Outputs');
  await js(`window.show.setOutput('display', 'window')`);
  await until('the output window', () => BrowserWindow.getAllWindows().some(w => w.isVisible() && w.webContents.getURL().endsWith('/output.html')));
  await drag(0.2, 0.3, 0.8, 0.3);
  const output = BrowserWindow.getAllWindows().find(w => w.isVisible() && w.webContents.getURL().endsWith('/output.html'));
  await until('ink on the output window', () => output.webContents.executeJavaScript(`(() => { const c = document.getElementById('committed'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; return d.some((v, i) => i % 4 === 3 && v > 0); })()`));
  if (process.env.SD_SHOTS) fs.writeFileSync(path.join(process.env.SD_SHOTS, 'canvas.png'), (await win.webContents.capturePage()).resize({ width: 1280 }).toPNG());
  await js(`window.show.setOutput('display', '')`);
  step('a display output mirrors the drawing');

  if (process.platform === 'darwin' && !process.env.CI) {
    await js(`window.show.setOutput('syphon', true)`);
    const s = await js(`window.show.outputs()`);
    console.log('SYPHON', s.syphon, s.error.syphon || 'started');
    await js(`window.show.setOutput('syphon', false)`);
  }

  await wait(600);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'show.json'), 'utf8')).canvas;
  assert.deepStrictEqual([saved.remotePort, saved.remotePin, saved.midiMap.clear], [port, '135790', 40]);
  step('settings are saved');
}

app.on('browser-window-created', (_e, w) => w.webContents.on('preload-error', (_x, _p, error) => console.log('PRELOAD', error.message)));
app.on('browser-window-created', (_e, w) => w.webContents.once('did-finish-load', () => {
  if (!w.webContents.getURL().endsWith('next/index.html')) return;
  main(w).catch(e => { failed = true; console.log('FAIL', e.message); }).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    app.exit(failed ? 1 : 0);
  });
}));
setTimeout(() => { console.log('FAIL the test took too long'); app.exit(1); }, 150000);
require('../main.js');
