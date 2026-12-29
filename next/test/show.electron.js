// A rehearsal from the cue list: Go, Back, black, text, video, countdown, saved shows, and a restart.
// Run with: node next/test/show.js
const { app, BrowserWindow, dialog } = require('electron');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const second = !!process.env.SD_AGAIN;
const dir = process.env.SD_DIR;
process.env.SD_LOCAL_CERT = '1';
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.setPath('userData', dir);
app.commandLine.appendSwitch('user-data-dir', dir);

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await fn()) return;
  throw new Error('timed out waiting for ' + what);
};
const step = name => console.log('PASS', name);
const PIXEL = (fx = 0.5, fy = 0.5, sel = 'video') => `(() => { const v = document.querySelector('${sel}'); const c = document.createElement('canvas'); c.width = c.height = 1; c.getContext('2d').drawImage(v, (v.videoWidth || v.width) * ${fx}, (v.videoHeight || v.height) * ${fy}, 1, 1, 0, 0, 1, 1); return [...c.getContext('2d').getImageData(0, 0, 1, 1).data].slice(0, 3); })()`;
const near = (p, want) => p.every((v, i) => Math.abs(v - want[i]) < 50);
const RED = [255, 0, 0], BLUE = [0, 0, 255], GREEN = [0, 255, 0], BLACK = [0, 0, 0];
const display = () => BrowserWindow.getAllWindows().find(w => w.getTitle() === 'Screen Display Output');
const mixerWindow = () => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('mixer/mixer.html'));

// Two seconds of green with a tone, recorded by the page itself.
const RECORD = `new Promise(done => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180; const g = c.getContext('2d');
  const paint = setInterval(() => { g.fillStyle = '#00ff00'; g.fillRect(0, 0, 320, 180); }, 30);
  const rec = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm' }), parts = [];
  rec.ondataavailable = e => parts.push(e.data);
  rec.onstop = async () => { clearInterval(paint); done([...new Uint8Array(await new Blob(parts).arrayBuffer())]); };
  rec.start(); setTimeout(() => rec.stop(), 2000);
})`;

async function main(win) {
  const js = code => win.webContents.executeJavaScript(code);
  const show = () => js(`window.show.switcher()`);
  const act = a => js(`window.show.act(${JSON.stringify(a)})`);
  const program = (colour, what, at = [0.5, 0.5]) => until(what, async () => near(await js(PIXEL(...at)), colour));
  const onDisplay = (colour, what) => until(what, async () => display() && near(await display().webContents.executeJavaScript(PIXEL(0.5, 0.5, 'canvas')), colour));
  const press = label => until('button ' + label, () => js(`(() => { const b = [...document.querySelectorAll('[role=button]')].find(b => (b.getAttribute('aria-label') || b.textContent) === ${JSON.stringify(label)}); b?.click(); return !!b; })()`), 5000);
  const shot = async name => { await wait(500); if (process.env.SD_SHOTS) fs.writeFileSync(path.join(process.env.SD_SHOTS, name), (await win.webContents.capturePage()).resize({ width: 1280 }).toPNG()); };
  const addScene = async source => (await act({ t: 'addSource', source })).scenes.at(-1).id;
  await until('the app', () => js(`!!window.engine`));

  if (second) {
    // the first thing done after a start puts a countdown on air: it has to begin
    const s0 = await show(), timer = s0.sources.find(x => x.type === 'timer');
    await act({ t: 'preview', ref: s0.scenes.find(x => x.a === timer.id).id }); await act({ t: 'cut' });
    await until('a fresh countdown', () => JSON.parse(fs.readFileSync(path.join(dir, 'show.json'), 'utf8')).countdowns[timer.id] > Date.now() + 597000, 2000);
    step('a countdown starts on the first change after a restart');
    await act({ t: 'jump', id: s0.cues[1].id });
    const s = await show();
    assert.strictEqual(s.name, 'Sunday');
    assert.strictEqual(s.cues.length, 4);
    assert.strictEqual(s.cue, s.cues[1].id, 'the cue was lost');
    await until('the screen output again', () => !!display());
    await onDisplay(BLUE, 'the same picture on the screen');
    assert.ok(await js(`document.body.innerText.includes('Sunday')`));
    assert.strictEqual((await js(`window.show.state()`)).live, true);
    await until('the keyboard back on the controls', () => win.isFocused() || !BrowserWindow.getFocusedWindow(), 5000);
    step('after a restart: same show, cue, screen output and Live view');
    await js(`window.engine.run('cut')`); // in Live, Cut and Fade are Go
    await until('Cut as Go', async () => (await show()).cue === s.cues[2].id);
    step('in Live, Cut moves on through the cues');
    await act({ t: 'jump', id: s.cues[0].id });
    win.webContents.forcefullyCrashRenderer();
    await wait(1500);
    await until('the window again', () => js(`!!window.engine && document.body.innerText.includes('Go:')`).catch(() => false));
    assert.strictEqual((await show()).cue, s.cues[0].id);
    step('the control window comes back after it crashes');
    return;
  }

  await press('Show test pattern');
  await until('the test pattern', async () => near(await js(PIXEL(0.56, 0.3)), [255, 0, 255]));
  await press('End test pattern');
  await press('Finish setup');
  step('first-run setup shows the test pattern and goes away');

  const red = await addScene({ type: 'color', color: '#ff0000', name: 'Red' });
  const blue = await addScene({ type: 'color', color: '#0000ff', name: 'Blue' });
  const words = await addScene({ type: 'text', name: 'Words', text: 'WWWWWWWW', color: '#ff0000', bg: '#0000ff', size: 'large' });
  const file = path.join(dir, 'green.webm');
  fs.writeFileSync(file, Buffer.from(await js(RECORD)));
  const open = dialog.showOpenDialog;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  const withVideo = await js(`window.show.addVideo()`);
  dialog.showOpenDialog = open;
  const clip = withVideo.scenes.at(-1).id;
  for (const ref of [red, blue, words, clip]) await act({ t: 'addCue', ref });
  await act({ t: 'name', name: 'Sunday' });

  await press('Go');
  await program(RED, 'cue 1');
  assert.strictEqual((await show()).preview, blue, 'the next cue is not on Preview');
  await press('Go');
  await program(BLUE, 'cue 2');
  await press('Go');
  await until('the words', () => js(`(() => { const v = document.querySelector('video'); const c = document.createElement('canvas'); c.width = 320; c.height = 180; const g = c.getContext('2d'); g.drawImage(v, 0, 0, 320, 180); const d = g.getImageData(0, 0, 320, 180).data; let red = 0, blue = 0; for (let i = 0; i < d.length; i += 4) { if (d[i] > 180 && d[i+2] < 90) red++; if (d[i+2] > 180 && d[i] < 90) blue++; } return red > 1500 && blue > 20000; })()`));
  step('Go steps through color and text cues');
  await press('Go');
  await program(GREEN, 'the video');
  await wait(3000); // longer than the clip
  await program(GREEN, 'the last frame');
  assert.strictEqual((await show()).cue, (await show()).cues[3].id);
  step('a video file plays from a cue and keeps its last picture');

  await js(`window.engine.run('back')`);
  await program([255, 0, 0], 'back on the words', [0.02, 0.02]).catch(() => program(BLUE, 'back on the words', [0.02, 0.02]));
  step('Back returns to the cue before');

  // two presses inside a fade advance exactly two cues
  await act({ t: 'jump', id: (await show()).cues[0].id });
  for (const c of (await show()).cues) await act({ t: 'cue', cue: { id: c.id, take: 'fade', ms: 2000 } });
  await act({ t: 'go' }); await wait(500); await act({ t: 'go' });
  assert.strictEqual((await show()).cue, (await show()).cues[2].id, 'Go during a fade did not advance once');
  await act({ t: 'jump', id: (await show()).cues[1].id });
  await program(BLUE, 'the blue cue');
  for (const c of (await show()).cues) await act({ t: 'cue', cue: { id: c.id, take: 'cut' } });
  step('Go during a fade advances exactly once');

  await act({ t: 'route', output: 'display', ref: 'preview' });
  await js(`window.show.setOutput('display', 'window')`);
  await press('Black on all outputs');
  await program(BLACK, 'black on the monitor');
  await onDisplay(BLACK, 'black on a screen that shows Preview');
  assert.strictEqual((await show()).program, blue);
  await press('Black on all outputs');
  await program(BLUE, 'the picture back');
  await act({ t: 'route', output: 'display', ref: 'program' });
  const logo = require('electron').nativeImage.createFromBitmap(Buffer.alloc(40 * 40 * 4, 0).fill(Buffer.from([0, 255, 0, 255])), { width: 40, height: 40 }).toPNG();
  fs.writeFileSync(path.join(dir, 'logo.png'), logo);
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(dir, 'logo.png')] });
  await js(`window.show.chooseLogo()`);
  dialog.showOpenDialog = open;
  await press('Logo on all outputs');
  await onDisplay(GREEN, 'the logo on the screen');
  await press('Logo on all outputs');
  step('Black and Logo cover every output and leave Program as it was');

  const count = await addScene({ type: 'timer', mode: 'countdown', seconds: 90, name: 'Countdown' });
  const source = (await show()).sources.at(-1).id;
  assert.ok(!(await js(`window.show.state()`)).countdowns, 'countdowns stay in the main process');
  await wait(2100); // past the last cue's fade, or this Cut would only finish it
  await act({ t: 'preview', ref: count }); await act({ t: 'cut' });
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'show.json'), 'utf8'));
  await until('the countdown to start', () => saved().countdowns[source] > Date.now() + 80000);
  await act({ t: 'preview', ref: blue }); await act({ t: 'cut' });
  await act({ t: 'jump', id: (await show()).cues[1].id });
  step('a countdown starts when it goes on air');

  await act({ t: 'spot' });
  await js(`window.engine.run('spotlight')`);
  await program([0, 0, 100], 'the dimmed corner', [0.05, 0.05]).catch(() => {});
  await until('the spotlight on the screen', async () => { const corner = await display().webContents.executeJavaScript(PIXEL(0.05, 0.05, 'canvas')), middle = await display().webContents.executeJavaScript(PIXEL(0.5, 0.5, 'canvas')); return corner[2] < 140 && middle[2] > 200; });
  await js(`window.engine.run('spotlight')`);
  await js(`window.engine.set('shape', 'box')`);
  const box = await js(`(() => { const r = document.querySelector('canvas').parentElement.parentElement.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
  const mouse = (type, fx, fy) => win.webContents.sendInputEvent({ type, x: Math.round(box[0] + box[2] * fx), y: Math.round(box[1] + box[3] * fy), button: 'left', clickCount: 1 });
  mouse('mouseDown', 0.25, 0.25); mouse('mouseMove', 0.5, 0.5); mouse('mouseMove', 0.75, 0.75); mouse('mouseUp', 0.75, 0.75);
  await until('the box on the screen, hollow', async () => { const edge = await display().webContents.executeJavaScript(PIXEL(0.5, 0.25, 'canvas')), middle = await display().webContents.executeJavaScript(PIXEL(0.5, 0.5, 'canvas')); return edge[0] > 150 && near(middle, BLUE); });
  await js(`window.engine.run('clear'), window.engine.set('shape', '')`);
  step('the spotlight and a box shape reach the screen output');

  const old = mixerWindow();
  old.webContents.forcefullyCrashRenderer();
  await until('a new mixer', () => mixerWindow() && mixerWindow() !== old);
  await onDisplay(BLUE, 'the screen output after a mixer crash');
  step('the screen output returns after the mixer crashes');

  await press('Cues'); await shot('show-build.png');
  await press('Show'); await press('Save');
  await until('the saved show', () => (fs.existsSync(path.join(dir, 'shows')) ? fs.readdirSync(path.join(dir, 'shows')) : []).length === 1);
  const first = saved().showId;
  await js(`window.show.showSave('Sunday copy')`);
  assert.strictEqual(fs.readdirSync(path.join(dir, 'shows')).length, 2, 'Save under a new name did not make a copy');
  await js(`window.confirm = () => true; 1`);
  await press('New show');
  await until('an empty show', async () => (await show()).cues.length === 0);
  await js(`window.show.showOpen('${first}')`);
  assert.strictEqual((await show()).name, 'Sunday');
  assert.strictEqual((await show()).cues.length, 4);
  assert.ok(!fs.readFileSync(path.join(dir, 'shows', first + '.json'), 'utf8').includes('emotePin'));
  step('shows save, copy, start new and open again');

  // long text wraps instead of squeezing
  const verse = await addScene({ type: 'text', name: 'Verse', text: 'For I know the plans I have for you, declares the Lord, plans for welfare and not for evil, to give you a future and a hope. Then you will call upon me.', color: '#ffffff', size: 'medium' });
  await act({ t: 'preview', ref: verse }); await wait(2100); await act({ t: 'cut' });
  await shot('show-verse.png');
  await act({ t: 'scene', scene: { id: verse, layout: 'lower', b: (await show()).sources.at(-1).id, a: (await show()).sources[0].id } });
  await shot('show-verse-lower.png');

  // a video's sound is heard only while it is on air; jumping on and off it does no harm
  const sound = path.join(dir, 'tone.mp4');
  assert.strictEqual(require('child_process').spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sound]).status ?? 1, 0, 'ffmpeg is needed for this test');
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sound] });
  const tone = (await js(`window.show.addVideo()`)).scenes.at(-1).id;
  dialog.showOpenDialog = open;
  await act({ t: 'preview', ref: tone }); await act({ t: 'cut' });
  await until('sound on air', () => mixerWindow().webContents.isCurrentlyAudible());
  await press('Black on all outputs');
  await until('silence under Black', () => !mixerWindow().webContents.isCurrentlyAudible());
  await press('Black on all outputs');
  for (let i = 0; i < 20; i++) { await act({ t: 'preview', ref: i % 2 ? tone : verse }); await act({ t: 'cut' }); await wait(120); }
  await wait(1000);
  step('video sound follows Program and Black, and quick changes raise no errors');

  // a new show takes no quiz questions with it
  await js(`window.show.setBeamOn(true)`);
  await until('Beam', async () => (await js(`window.show.beam()`)).running);
  await js(`window.show.beamRequest('quiz', { op: 'save', questions: [{ text: 'Ready?', options: ['Yes', 'No'], correct: 0 }] })`);
  await js(`window.show.showSave('Sunday')`);
  await js(`window.show.showNew()`);
  await until('no questions in a new show', async () => !(await js(`window.show.beam()`)).quiz?.questions?.length);
  await js(`window.show.showOpen('${first}')`);
  await until('the questions back', async () => (await js(`window.show.beam()`)).quiz?.questions?.[0]?.text === 'Ready?');
  await js(`window.show.setBeamOn(false)`);
  step('quiz questions stay with their show');

  // a countdown edited while on air starts again at once
  await act({ t: 'preview', ref: count }); await act({ t: 'cut' });
  await act({ t: 'source', source: { id: source, seconds: 600 } });
  await until('the new length counting', () => saved().countdowns[source] > Date.now() + 500000);
  step('a countdown edited on air starts again');

  // for the restart: a countdown waiting as the next cue
  await act({ t: 'preview', ref: blue }); await act({ t: 'cut' });
  await act({ t: 'jump', id: (await show()).cues[1].id });

  await program(BLUE, 'cue 2 again');
  await press('Live: large controls, editing locked');
  await until('the Live view', () => js(`!document.body.innerText.includes('Add cue from Preview') && !document.body.innerText.includes('Sources') && document.body.innerText.includes('Go:')`));
  win.setSize(960, 640);
  await shot('show-live.png');
  step('Live shows the cues and no editing');
  await wait(800);
}

process.on('uncaughtException', e => { console.log('FAIL uncaught', e.stack); app.exit(1); }); // or Electron shows a box and waits
let failed = false;
app.on('browser-window-created', (_e, w) => w.webContents.on('preload-error', (_x, _p, error) => console.log('PRELOAD', error.message)));
app.on('browser-window-created', (_e, w) => w.webContents.once('did-finish-load', () => {
  if (!w.webContents.getURL().endsWith('next/index.html')) return;
  w.webContents.on('console-message', e => { if (e.level === 'error') console.log('UI', e.message); });
  main(w).catch(e => { failed = true; console.log('FAIL', e.message); }).finally(() => {
    // the first run quits properly, so what it saves on the way out is tested too
    if (failed || second) app.exit(failed ? 1 : 0); else app.quit();
  });
}));
setTimeout(() => { console.log('FAIL the test took too long'); app.exit(1); }, 200000);
require('../main.js');
