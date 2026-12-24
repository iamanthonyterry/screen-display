// Start the app from source with the product name and icon, not Electron's.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP_NAME = 'Lifepoint Screen Display';

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return r;
}

function makeIcns(iconPng, outIcns, tmpDir) {
  const iconset = path.join(tmpDir, 'icon.iconset');
  fs.mkdirSync(iconset, { recursive: true });
  const sizes = [16, 32, 128, 256, 512];
  for (const s of sizes) {
    run('sips', ['-z', String(s), String(s), iconPng, '--out', path.join(iconset, `icon_${s}x${s}.png`)]);
    run('sips', ['-z', String(s * 2), String(s * 2), iconPng, '--out', path.join(iconset, `icon_${s}x${s}@2x.png`)]);
  }
  run('iconutil', ['-c', 'icns', iconset, '-o', outIcns]);
}

// macOS shows the menu bar name, Dock name and Dock icon of the .app bundle.
// Copy Electron's bundle once, rename it and give it the product icon.
function ensureMacBundle() {
  if (process.platform !== 'darwin') return null;
  const electronApp = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app');
  if (!fs.existsSync(electronApp)) throw new Error('Electron is not installed. Run pnpm run setup first.');
  const cacheDir = path.join(ROOT, 'node_modules', '.cache');
  const bundle = path.join(cacheDir, APP_NAME + '.app');
  const stampFile = path.join(cacheDir, 'lifepoint-dev-app.stamp');
  const iconPng = path.join(ROOT, 'build', 'icon.png');
  const version = require(path.join(ROOT, 'node_modules', 'electron', 'package.json')).version;
  const stamp = `${version}|${fs.statSync(iconPng).mtimeMs}|${fs.statSync(__filename).mtimeMs}`;
  let oldStamp = '';
  try { oldStamp = fs.readFileSync(stampFile, 'utf8'); } catch { /* build it */ }
  if (oldStamp === stamp && fs.existsSync(bundle)) return bundle;

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.rmSync(bundle, { recursive: true, force: true });
  // cp -c makes an APFS clone, so this takes little time and disk space.
  let copied = spawnSync('cp', ['-Rc', electronApp, bundle]);
  if (copied.status !== 0) copied = spawnSync('cp', ['-R', electronApp, bundle]);
  if (copied.status !== 0) throw new Error('Could not copy Electron.app');

  const plist = path.join(bundle, 'Contents', 'Info.plist');
  for (const [key, value] of [
    ['CFBundleName', APP_NAME],
    ['CFBundleDisplayName', APP_NAME],
    ['CFBundleIdentifier', 'com.screendisplay.app'],
  ]) {
    run('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist]);
  }
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lifepoint-icon-'));
  try {
    makeIcns(iconPng, path.join(bundle, 'Contents', 'Resources', 'electron.icns'), tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  // Changing Info.plist and the icon breaks the code signature; sign again for local use.
  run('codesign', ['--force', '--deep', '--sign', '-', bundle]);
  fs.writeFileSync(stampFile, stamp);
  return bundle;
}

const bundle = ensureMacBundle();
const electron = bundle
  ? path.join(bundle, 'Contents', 'MacOS', 'Electron')
  : require('electron');
const args = [ROOT, ...process.argv.slice(2)];
const child = spawn(electron, args, { stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
