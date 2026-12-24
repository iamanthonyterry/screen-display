'use strict';
// Runs the real app hidden, with a fake camera, and checks the parts that broke in live use.
const { app, BrowserWindow, powerSaveBlocker } = require('electron');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-app-test-'));
process.argv.push('--hidden');
Object.assign(process.env, {
  PORT_HTTP: '19380', PORT_HTTPS: '19743', HOST_IP: '127.0.0.1',
  BEAM_CERT_DIR: path.join(tmp, 'certs'), BEAM_PIN_FILE: path.join(tmp, 'host-pin.json'),
  BEAM_STATE_FILE: '', BEAM_QUIZ_RESULTS_FILE: '',
});
app.commandLine.appendSwitch('user-data-dir', path.join(tmp, 'profile'));
app.setPath('userData', path.join(tmp, 'profile'));
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.on('certificate-error', (e, _wc, _url, _err, _cert, cb) => { e.preventDefault(); cb(true); });
app.on('window-all-closed', () => {});
const awake = new Set();
const { start: blockSleep, stop: allowSleep } = powerSaveBlocker;
powerSaveBlocker.start = type => { const id = blockSleep.call(powerSaveBlocker, type); awake.add(id); return id; };
powerSaveBlocker.stop = id => { awake.delete(id); return allowSleep.call(powerSaveBlocker, id); };
const ndi = require('../ndi');
require('../main.js');

const BEAM = 'http://127.0.0.1:19380';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await fn();
    if (v) return v;
  }
  return false;
}
const win = part => until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes(part) && !w.webContents.isLoading()));
const run = (w, js) => w.webContents.executeJavaScript(js, true);

let failed = 0;
async function check(name, fn) {
  let ok = false, detail = '';
  try { const r = await fn(); ok = r === true; detail = ok ? '' : JSON.stringify(r); } catch (e) { detail = e.message; }
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function appChecks(home) {
  await check('a second copy of the app closes at once', async () => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'main.js'), '--hidden', `--user-data-dir=${path.join(tmp, 'profile')}`], { stdio: 'ignore' });
    const code = await Promise.race([new Promise(r => child.once('exit', r)), sleep(10000).then(() => 'still open')]);
    if (code === 'still open') child.kill();
    return code === 0 || { code };
  });
  await check('the laptop stays awake only while Canvas or Beam is open', async () => {
    const idle = awake.size;
    await run(home, 'launcher.openCanvas()');
    await win('canvas.html');
    const open = awake.size;
    await run(home, 'launcher.closeCanvas()');
    return (idle === 0 && open === 1 && awake.size === 0) || { idle, open, after: awake.size };
  });
}

async function canvasChecks(home) {
  await run(home, 'launcher.openCanvas()');
  const canvas = await win('canvas.html');
  // Pick the fake camera, and record every stream the page opens.
  await until(() => run(canvas, 'camSelect.options.length > 1'));
  await run(canvas, `(async () => {
    const md = navigator.mediaDevices, open = md.getUserMedia.bind(md);
    window.opened = [];
    md.getUserMedia = async c => { const s = await open(c); opened.push(s); return s; };
    camSelect.selectedIndex = 1;
    await startCamera(camSelect.value);
  })()`);

  await check('a device change keeps the live camera running', () => run(canvas, `(async () => {
    const before = stream, n = opened.length;
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
    await new Promise(r => setTimeout(r, 1000));
    return stream === before && opened.length === n && camSelect.selectedIndex === 1 &&
      stream.getVideoTracks()[0].readyState === 'live';
  })()`));

  await check('a device change brings back a camera that stopped', () => run(canvas, `(async () => {
    const before = stream;
    stream.getTracks().forEach(t => t.stop());
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
    await new Promise(r => setTimeout(r, 1000));
    return stream !== before && stream.getVideoTracks()[0].readyState === 'live';
  })()`));

  await check('overlapping camera starts leave one camera open', () => run(canvas, `(async () => {
    const id = camSelect.value;
    await Promise.all([startCamera(id), startCamera(id), startCamera(id)]);
    const live = opened.filter(s => s.getVideoTracks()[0].readyState === 'live');
    return live.length === 1 && live[0] === stream;
  })()`));

  await check('triple tap clears when the area is on the right', () => run(canvas, `(async () => {
    $('areaWidth').value = [...$('areaWidth').options].find(o => +o.value < 1).value;
    $('areaSide').value = 'right';
    applyArea();
    const box = committed.parentElement;
    box.setPointerCapture = () => {};
    const x = areaX + 60, tap = (type, dx) => box.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: x + dx, clientY: 200 }));
    const n = strokes.length;
    for (let i = 0; i < 2; i++) { tap('pointerdown', 0); tap('pointermove', 1.5); tap('pointerup', 1.5); }
    const drew = strokes.length === n + 2;
    tap('pointerdown', 0);
    return drew && areaX > 0 && strokes.length === 0;
  })()`));

  if ((await ndi.available()).ok) {
    await check('closing Canvas while NDI starts leaves nothing running', async () => {
      const start = ndi.start;
      ndi.start = () => { ndi.start = start; canvas.destroy(); return start(); };
      await run(home, "launcher.setCanvasOutput('ndi')");
      await sleep(300);
      const s = await run(home, 'launcher.status()');
      const left = BrowserWindow.getAllWindows().filter(w => w.webContents.getURL().includes('output.html')).length;
      return (!ndi.status().ok && left === 0 && s.canvas.target === '') || { sending: ndi.status().ok, left, target: s.canvas.target };
    });
    await check('NDI works again after Canvas is reopened', async () => {
      await run(home, 'launcher.openCanvas()');
      await win('canvas.html');
      const r = await run(home, "launcher.setCanvasOutput('ndi')");
      const on = ndi.status().ok;
      await run(home, "launcher.setCanvasOutput('')");
      return r.ok && on && !ndi.status().ok;
    });
  } else console.log('SKIP  NDI checks: NDI is not available here');
}

async function beamChecks(home) {
  const opened = await run(home, 'launcher.openBeam()');
  if (!opened.ok) throw new Error(opened.error);
  const beam = await win('/console');
  const post = (url, body) => run(beam, `fetch('${url}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then(r => r.json())`);

  await check('a phone that joins during a quiz uses its camera light in the show', async () => {
    await post('/api/mode', { mode: 'quiz' });
    const phone = new BrowserWindow({ show: false, webPreferences: { partition: 'phone', backgroundThrottling: false } });
    await phone.loadURL('https://127.0.0.1:19743/join');
    await sleep(1500); // joined, with no camera open
    await run(phone, `window.torchOn = 0;
      const apply = MediaStreamTrack.prototype.applyConstraints;
      MediaStreamTrack.prototype.applyConstraints = function (c) {
        const a = c && c.advanced && c.advanced[0];
        if (!a || !('torch' in a)) return apply.call(this, c);
        if (a.torch) window.torchOn++;
        return Promise.resolve();
      }; 0`);
    await post('/api/mode', { mode: 'show' });
    await sleep(1500);
    const tested = await run(phone, 'torchOn');
    await post('/api/flash', { onMs: 400 });
    const light = await until(() => run(phone, `torchOn > ${tested} ? 'camera' : document.getElementById('flash').classList.contains('on') && 'screen'`), 1500);
    phone.destroy();
    return light === 'camera' || { light };
  });

  await check('Beam asks for a host PIN first, then stays unlocked in the app', async () => {
    const asked = await until(() => run(beam, "!document.getElementById('lock-skip').hidden && document.getElementById('app').hidden"));
    await run(beam, "document.getElementById('lock-pin').value = '2468'; document.getElementById('lock-form').requestSubmit()");
    const opened = await until(() => run(beam, "!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'"));
    const outside = await (await fetch(BEAM + '/api/info')).json();
    return (asked && opened && outside.locked && !outside.host) || { asked, opened, outside };
  });

  await check('Home output switches work with a host PIN', async () => {
    const s = await run(home, 'launcher.status()');
    const r = await run(home, "launcher.setBeamOutput('ndi', false)");
    return (Boolean(s.beam.ndi) && r.ok !== false) || { s: s.beam, r };
  });

  await check('the Beam server restarts while its window is closed', async () => {
    await run(home, 'launcher.closeBeam()');
    const { execFileSync } = require('child_process');
    const pid = () => { try { return execFileSync('lsof', ['-tnP', '-iTCP:19380', '-sTCP:LISTEN'], { encoding: 'utf8' }).trim(); } catch { return ''; } };
    const first = pid();
    process.kill(Number(first), 'SIGKILL');
    return Boolean(await until(() => { const p = pid(); return p && p !== first; }));
  });
  await check('Beam opens without the PIN after a server restart', async () => {
    await run(home, 'launcher.openBeam()');
    const again = await win('/console');
    return until(() => run(again, "!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'"));
  });
}

app.whenReady().then(async () => {
  try {
    const home = await win('home.html');
    await appChecks(home);
    await canvasChecks(home);
    if (process.platform !== 'win32') await beamChecks(home);
  } catch (e) { failed++; console.log('FAIL  test run stopped  (' + e.stack + ')'); }
  console.log(failed ? `${failed} app checks failed` : 'All app checks passed');
  app.on('will-quit', () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    app.exit(failed ? 1 : 0);
  });
  app.quit();
});
setTimeout(() => { console.log('FAIL  app test took over 90 seconds'); app.exit(1); }, 90000).unref();
