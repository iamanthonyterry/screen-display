// Beam in the one window: the real phone page with a fake camera joins, goes on air and gets tally.
// Run with: electron next/test/beam.electron.js
const { app, BrowserWindow, session } = require('electron');
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.PORT_HTTP = '19180';
process.env.SD_LOCAL_CERT = '1';
process.env.PORT_HTTPS = '19543';
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('ignore-certificate-errors'); // the test certificate is not installed
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-beam-'));
app.setPath('userData', dir);
app.commandLine.appendSwitch('user-data-dir', dir);

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await fn()) return;
  throw new Error('timed out waiting for ' + what);
};
const step = name => console.log('PASS', name);
const PIXEL = `(() => { const v = document.querySelector('video'); const c = document.createElement('canvas'); c.width = c.height = 1; c.getContext('2d').drawImage(v, v.videoWidth / 2, v.videoHeight / 2, 1, 1, 0, 0, 1, 1); return [...c.getContext('2d').getImageData(0, 0, 1, 1).data].slice(0, 3); })()`;
const lit = p => p.some(v => v > 30);

const post = (route, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: 19180, path: '/api/' + route, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => { res.resume().on('end', resolve); });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});
// A phone without a camera: it listens and remembers what it was told.
const fake = id => new Promise(resolve => {
  const got = [];
  http.get(`http://127.0.0.1:19180/api/events?id=${id}`, res => {
    res.setEncoding('utf8').on('data', d => got.push(d)).on('error', () => {});
    resolve({ text: () => got.join('') });
  }).on('error', () => {});
});

let failed = false;
async function main(win) {
  const js = code => win.webContents.executeJavaScript(code);
  const state = () => js(`window.show.beam()`);
  const phones = () => js(`window.show.outputs().then(o => o.phones)`);
  await until('the app', () => js(`!!window.engine`));

  await js(`window.show.setBeamOn(true)`);
  await until('Beam running', async () => { const b = await state(); if (b.error) throw new Error(b.error); return b.running; });
  assert.ok(fs.existsSync(path.join(dir, 'beam-certs', 'server.crt')), 'no certificate in the settings folder');
  step('Beam starts from the window and makes its certificate');


  const part = session.fromPartition('phone');
  part.setPermissionRequestHandler((_w, _p, cb) => cb(true));
  part.setPermissionCheckHandler(() => true);
  const phone = new BrowserWindow({ show: false, width: 390, height: 700, webPreferences: { partition: 'phone', backgroundThrottling: false } });
  const tag = () => phone.webContents.executeJavaScript(`(() => { const e = document.getElementById('tally'); return e.hidden ? '' : e.textContent; })()`);
  await phone.loadURL('https://127.0.0.1:19543/join');
  await until('the phone in the list', async () => (await state()).devices.some(d => d.online));
  assert.ok((await phone.webContents.executeJavaScript('document.title')).includes('My organization'), 'the phone page does not carry the organization name');
  const id = (await state()).devices[0].id;

  await js(`window.show.beamRequest('video', { video: 'on' })`);
  await until('video from the phone', async () => (await phones())[id]?.live);
  await js(`window.show.act({ t: 'preview', ref: 'phone:${id}' })`);
  await until('NEXT on the phone', async () => await tag() === 'NEXT');
  await js(`window.show.act({ t: 'cut' })`);
  await until('ON AIR on the phone', async () => await tag() === 'ON AIR');
  await until('the camera on Program', async () => lit(await js(PIXEL)));
  step('a phone camera plays on Program, and the phone says NEXT then ON AIR');

  // the 1.x dashboard, opened on this computer, asks phones without a picture to send it again
  const count = () => phone.webContents.executeJavaScript('window.offers');
  await phone.webContents.executeJavaScript(`window.offers = 0; const real = window.fetch; window.fetch = (u, o) => { if (u === '/api/signal') window.offers++; return real(u, o); }; 1`);
  const dashboard = new BrowserWindow({ show: false, webPreferences: { partition: 'dashboard', backgroundThrottling: false } });
  await dashboard.loadURL('http://127.0.0.1:19180/console');
  await wait(20000);
  assert.strictEqual(await count(), 0, 'the phone sent its video again for the dashboard');
  assert.ok((await phones())[id]?.live && lit(await js(PIXEL)), 'the picture on Program was lost');
  dashboard.destroy();
  step('a second dashboard leaves the live camera alone');

  const scene = (await js(`window.show.switcher()`)).scenes[0].id;
  await js(`window.show.act({ t: 'preview', ref: '${scene}' }).then(() => window.show.act({ t: 'fadeMs', ms: 2000 })).then(() => window.show.act({ t: 'fade' }))`);
  await wait(800);
  assert.strictEqual(await tag(), 'ON AIR', 'the phone left the air at the start of the fade');
  await until('NEXT after the fade', async () => await tag() === 'NEXT');
  step('the phone stays on air until a fade ends');

  await phone.loadURL('https://127.0.0.1:19543/join');
  await until('tally again after a reload', async () => await tag() === 'NEXT');
  await until('video again after a reload', async () => (await phones())[id]?.live);
  step('a phone that reconnects gets its tally and video back');

  await js(`window.show.act({ t: 'cut' })`);
  const mixer = () => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('mixer/mixer.html'));
  const old = mixer();
  old.webContents.forcefullyCrashRenderer();
  await until('a new mixer', () => mixer() && mixer() !== old);
  await wait(1000);
  await until('video after a mixer crash', async () => (await phones())[id]?.live, 30000);
  step('phone video returns after the mixer restarts');

  await js(`window.show.setBeam({ mode: 'full' }).then(() => window.show.act({ t: 'preview', ref: '${scene}' })).then(() => window.show.act({ t: 'cut' }))`);
  await until('the join code on Program', () => js(`(() => { const v = document.querySelector('video'); const c = document.createElement('canvas'); c.width = 320; c.height = 180; const x = c.getContext('2d'); x.drawImage(v, 0, 0, 320, 180); const d = x.getImageData(80, 20, 160, 110).data; let white = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 220 && d[i+1] > 220 && d[i+2] > 220) white++; return white > 3000; })()`));
  await js(`window.show.setBeam({ mode: 'off' })`);
  step('the join code is drawn on Program');

  await js(`window.show.beamRequest('mode', { mode: 'quiz' }).then(() => window.show.beamRequest('quiz', { op: 'save', questions: [{ text: 'Ready?', options: ['Yes', 'No'], correct: 0 }] })).then(() => window.show.beamRequest('quiz', { op: 'start' }))`);
  await js(`window.show.act({ t: 'preview', ref: 'beam' }).then(() => window.show.act({ t: 'cut' }))`);
  await until('the quiz on Program', () => js(`(() => { const v = document.querySelector('video'); const c = document.createElement('canvas'); c.width = 320; c.height = 180; const x = c.getContext('2d'); x.drawImage(v, 0, 0, 320, 180); const d = x.getImageData(0, 0, 320, 90).data; for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i+1] > 200) return true; return false; })()`));
  await until('the question on the phone', () => phone.webContents.executeJavaScript(`document.getElementById('quiz-question').textContent === 'Ready?'`));
  await js(`window.show.beamRequest('mode', { mode: 'show' })`);
  step('the quiz reaches the phones and the picture');

  const crowd = await Promise.all(Array.from({ length: 24 }, (_, i) => fake('crowd-' + i)));
  await Promise.all(crowd.map((_, i) => post('report', { id: 'crowd-' + i, caps: { synced: true, rtt: 8, torch: 'yes' } })));
  await until('25 phones', async () => (await state()).devices.length === 25);
  const sent = await js(`window.show.beamRequest('start', { beats: [0, 500], onMs: 100, leadMs: 1000, flashes: 1, beatMs: 500 })`);
  assert.strictEqual(sent.sent, 25);
  await until('the beats on every phone', () => crowd.every(p => p.text().includes('"schedule"')));
  step('24 more phones join and all get the beats');

  // the panel itself
  await js(`[...document.querySelectorAll('[role=button]')].find(b => b.textContent === 'Beam').click()`);
  await until('the Beam panel', () => js(`document.body.innerText.includes('25 phones')`));
  const press = label => until('button ' + label, () => js(`(() => { const b = [...document.querySelectorAll('[role=button]')].find(b => (b.getAttribute('aria-label') || b.textContent) === ${JSON.stringify(label)}); b?.click(); return !!b; })()`), 5000);
  const shows = text => until(text, () => js(`document.body.innerText.includes(${JSON.stringify(text)})`));
  const shot = async name => { await wait(600); if (process.env.SD_SHOTS) fs.writeFileSync(path.join(process.env.SD_SHOTS, name), (await win.webContents.capturePage()).resize({ width: 1280 }).toPNG()); };
  // a press on the phone sheet puts that camera in Preview
  await js(`[...document.querySelectorAll('[role=button]')].find(b => b.textContent === 'Phones' && !b.getAttribute('aria-label')).click()`);
  await until('the phone on the sheet', () => js(`window.show.outputs().then(o => o.sheet.length === 1)`));
  await js(`(() => { const box = document.querySelector('video[aria-label=Phones]').parentElement, r = box.getBoundingClientRect(); box.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 })); })()`);
  await until('the pressed phone in Preview', () => js(`window.show.switcher().then(s => s.preview === 'phone:${id}')`));
  await shot('beam.png');
  await press('Phone list'); await shows('Video quality'); await shot('beam-phones.png');
  await press('Setup'); await press('Run show check'); await shows('Clock sync'); await shot('beam-setup.png');
  await press('Tempo and light'); await press('Mode: Team picker'); await press('Shuffle teams'); await shows('#1 Team 1');
  await press('Mode: Quiz'); await shows('Start quiz'); await press('Start quiz'); await press('Reveal answer'); await shows('✓'); await press('End quiz'); await shot('beam-quiz.png');
  await press('Mode: Light show'); await press('Start beats'); await shows('running');
  step('the phone sheet, phone list, show check, teams, quiz and tempo work from the panel');

  // the server dies: it starts again, and video and tally return
  await js(`window.show.beamRequest('video', { video: 'on' }).then(() => window.show.act({ t: 'preview', ref: 'phone:${id}' }))`);
  const serverPid = () => { // Windows has no lsof
    const run = (cmd, args) => require('child_process').spawnSync(cmd, args, { encoding: 'utf8' }).stdout || '';
    if (process.platform !== 'win32') return run('lsof', ['-ti', 'tcp:19180', '-sTCP:LISTEN']).trim();
    return run('netstat', ['-ano', '-p', 'tcp']).match(/:19180\s+\S+\s+LISTENING\s+(\d+)/)?.[1] || '';
  };
  const before = serverPid();
  process.kill(Number(before), 'SIGKILL');
  await until('a new server', async () => serverPid() && serverPid() !== before && (await state()).running, 30000);
  await until('NEXT again', async () => await tag() === 'NEXT', 40000);
  await until('video again', async () => (await phones())[id]?.live, 40000);
  step('video and tally return after the Beam server restarts');

  await js(`window.show.setBeamOn(false)`);
  await until('the server gone', () => new Promise(r => http.get('http://127.0.0.1:19180/api/info', x => { x.resume(); r(false); }).on('error', () => r(true))));
  // another Beam server on the port is left alone
  const squatter = require('child_process').spawn('node', [path.join(__dirname, '../../beam/server.mjs')], { stdio: 'ignore', env: { ...process.env, BEAM_CERT_DIR: path.join(dir, 'beam-certs') } });
  try {
  await until('the other server', () => new Promise(r => http.get('http://127.0.0.1:19180/api/info', x => { x.resume(); r(true); }).on('error', () => r(false))));
  await js(`window.show.setBeamOn(true)`);
  assert.match((await state()).error, /uses port 19180/);
  } finally { squatter.kill(); }
  await js(`window.show.setBeamOn(false)`);
  step('Beam stops, and never joins a server it did not start');
}

app.on('browser-window-created', (_e, w) => w.webContents.on('preload-error', (_x, _p, error) => console.log('PRELOAD', error.message)));
app.on('browser-window-created', (_e, w) => w.webContents.once('did-finish-load', () => {
  if (!w.webContents.getURL().endsWith('next/index.html')) return;
  w.webContents.on('console-message', e => { if (e.level === 'error') console.log('UI', e.message); });
  main(w).catch(e => { failed = true; console.log('FAIL', e.message); }).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} // Windows still holds files open
    app.exit(failed ? 1 : 0);
  });
}));
setTimeout(() => { console.log('FAIL the test took too long'); app.exit(1); }, 300000);
require('../main.js');
