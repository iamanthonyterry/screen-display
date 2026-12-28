// Phase 0 spike. `--measure [--minutes=30] [--size=1080|2160] [--fake-camera]` runs unattended and writes a report.
const { app, BrowserWindow, ipcMain, powerSaveBlocker, screen } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const arg = (name, fallback) => (process.argv.find(a => a.startsWith(`--${name}=`)) || '').split('=')[1] || fallback;
const config = {
  measure: process.argv.includes('--measure'),
  minutes: Number(arg('minutes', 30)) || 30,
  size: arg('size', '1080') === '2160' ? 2160 : 1080,
  fakeCamera: process.argv.includes('--fake-camera'),
  // Switches for finding a bottleneck: change one at a time.
  outputs: Number(arg('outputs', 2)),
  probes: !process.argv.includes('--no-probes'),
  staticInk: process.argv.includes('--static-ink'),
  label: arg('label', ''),
};
if (config.fakeCamera) app.commandLine.appendSwitch('use-fake-device-for-media-stream');
// Its own settings folder: never the one the released app uses.
app.setPath('userData', path.join(app.getPath('appData'), 'sd-spike'));

app.whenReady().then(() => {
  powerSaveBlocker.start('prevent-display-sleep');
  const win = new BrowserWindow({
    width: 1280, height: 900, backgroundColor: '#141414',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: false, contextIsolation: false, nodeIntegration: true, backgroundThrottling: false },
  });
  // The display window must share the compositor's process, so its settings have to match.
  const same = { nodeIntegration: true, contextIsolation: false, sandbox: false, backgroundThrottling: false };
  win.webContents.setWindowOpenHandler(() => {
    const d = screen.getAllDisplays().find(d => d.id !== screen.getPrimaryDisplay().id);
    return {
      action: 'allow',
      overrideBrowserWindowOptions: d
        ? { ...d.bounds, frame: false, fullscreen: true, webPreferences: same }
        : { width: 640, height: 360, useContentSize: true, webPreferences: same },
    };
  });
  ipcMain.handle('config', () => config);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('closed', () => app.quit());
  if (config.measure) measure();
});

function measure() {
  const node = process.env.npm_node_execpath || 'node';
  const run = (file, ...args) => spawn(node, [path.join(__dirname, file), ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const source = run('source.js', String(config.size));
  const seconds = Math.max(20, config.minutes * 60 - 20); // start late, finish before the app does
  const probes = ['SD Spike Program', 'SD Spike Clean'].slice(0, config.probes ? config.outputs : 0).map(name => {
    const p = run('probe.js', name, String(seconds));
    let out = '';
    p.stdout.on('data', d => { out += d; });
    return { p, done: new Promise(resolve => p.on('close', () => resolve(out.trim() ? JSON.parse(out) : { name, error: 'nothing received' }))) };
  });
  const usage = [];
  ipcMain.on('report', (_e, stats) => {
    const m = app.getAppMetrics();
    const u = { cpu: m.reduce((a, x) => a + x.cpu.percentCPUUsage, 0), memoryMB: m.reduce((a, x) => a + x.memory.workingSetSize, 0) / 1024 };
    usage.push(u);
    console.log(JSON.stringify({ ...u, ...stats }));
  });
  ipcMain.once('finished', async (_e, stats) => {
    const giveUp = setTimeout(() => probes.forEach(x => x.p.kill()), 30000);
    const outputs = await Promise.all(probes.map(x => x.done));
    clearTimeout(giveUp);
    source.kill();
    const settled = usage.slice(Math.min(6, usage.length - 1));
    const report = {
      mac: os.cpus()[0].model, minutes: config.minutes, size: `${config.size}p30`, engine: stats,
      cpuPercent: Math.round(settled.reduce((a, u) => a + u.cpu, 0) / settled.length),
      memoryMB: { start: Math.round(settled[0].memoryMB), end: Math.round(settled.at(-1).memoryMB) },
      outputs,
    };
    const file = path.join(__dirname, 'dist', `report-${config.size}-${config.minutes}min${config.label && '-' + config.label}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log('REPORT', JSON.stringify(report, null, 2));
    app.quit();
  });
  app.on('will-quit', () => { source.kill(); probes.forEach(x => x.p.kill()); });
}
