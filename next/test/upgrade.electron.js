// Runs the real 1.x app to save settings, then 2.0 on the same folder. Run with: electron next/test/upgrade.electron.js
const { app } = require('electron');
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const WANT = {
  pen: 4, size: 2.2, customColor: '#123456', notify: false, midiMap: { clear: 12, pen0: 13 }, midiIn: 'all', // 1.x itself resets this when the named device is not plugged in
  areaWidth: 0.5, areaSide: 'center', remoteOn: false, remotePort: 9001, remotePin: '246810', notesSide: 'top',
  webPens: [0, 2], webTools: ['undo', 'clear'], cam: 'camera-1', bgMode: 'blank', bgColor: '#654321', fit: 'crop', crop: 'bottom',
};
const mode = (process.argv.find(a => a.startsWith('--mode=')) || '').slice(7);
const dirArg = process.argv.find(a => a.startsWith('--user-data-dir='));

if (mode) {
  app.on('browser-window-created', (_e, w) => w.webContents.once('did-finish-load', async () => {
    const url = w.webContents.getURL();
    if (mode === 'seed' || mode === 'check') { // inside 1.x
      if (url.endsWith('home.html')) return w.webContents.executeJavaScript('window.launcher.openCanvas()');
      if (!url.endsWith('canvas.html')) return;
      const js = mode === 'seed'
        ? `localStorage.clear(); for (const [k, v] of Object.entries(${JSON.stringify(WANT)})) localStorage.setItem('sd.' + k, JSON.stringify(v)); ({})`
        : '({ ...localStorage })';
      const result = await w.webContents.executeJavaScript(js);
      if (mode === 'check') fs.writeFileSync(path.join(dirArg.split('=')[1], 'check.json'), JSON.stringify(result));
      w.webContents.session.flushStorageData();
      setTimeout(() => app.quit(), 1500);
    } else if (url.endsWith('next/index.html')) {
      fs.writeFileSync(path.join(dirArg.split('=')[1], 'window-opened'), '');
      setTimeout(() => app.quit(), 500);
    }
  }));
  require(mode === 'next' ? '../main.js' : path.join(ROOT, 'main.js'));
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-upgrade-'));
  const run = m => {
    // --hidden keeps 1.x windows off screen
    const r = spawnSync(process.execPath, [__filename, `--user-data-dir=${dir}`, `--mode=${m}`, '--hidden'], { timeout: 60000 });
    assert.strictEqual(r.status, 0, `${m} failed: ${r.stderr}`);
  };
  try {
    run('seed');
    run('next');
    assert.ok(fs.existsSync(path.join(dir, 'window-opened')), '2.0 did not open its window on first start');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'show.json'), 'utf8'));
    // everything carries over as it was, except the PIN, which 2.0 keeps only as a hash
    const { remotePin, ...kept } = saved.canvas, { remotePin: pin, ...want } = WANT;
    assert.deepStrictEqual(kept, want);
    assert.ok(require('../pin').matches(pin, remotePin), 'the PIN did not carry over');
    run('check');
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'check.json'), 'utf8'));
    for (const [k, v] of Object.entries(WANT)) assert.strictEqual(after['sd.' + k], JSON.stringify(v), `1.x lost ${k}`);
    console.log('PASS 1.x settings carry over to 2.0, and 1.x still has them');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e.message);
    app.exit(1);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} // Windows still holds files open
  }
}
