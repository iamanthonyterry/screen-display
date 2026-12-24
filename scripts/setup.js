'use strict';
// Replaces the install scripts we skip with `pnpm install --ignore-scripts`:
//  - electron's own postinstall (downloads the Electron binary)
//  - node-syphon's postinstall, which curls an unpinned "latest" release. Here the Syphon
//    framework comes from a pinned release tag and is checked against a SHA-256 hash.
// Syphon is macOS-only; on other platforms only the Electron step runs.
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const FRAMEWORK_URL = 'https://github.com/benoitlahoz/node-syphon/releases/download/v1.1.5/SyphonFramework.zip';
const FRAMEWORK_SHA256 = '9d31b2c4c079ab5d2b9260c155e964eb238cf889620e2eb86c8d9c6aa4e5ff08';

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

async function syphon() {
  const pkg = path.join(root, 'node_modules', 'node-syphon');
  if (process.platform !== 'darwin' || !fs.existsSync(pkg)) return;
  const dest = path.join(pkg, 'dist', 'Frameworks');
  if (fs.existsSync(path.join(dest, 'Syphon.framework'))) return;

  console.log('Fetching Syphon framework (pinned)…');
  const res = await fetch(FRAMEWORK_URL);
  if (!res.ok) throw new Error('Syphon framework download failed: HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  const sum = crypto.createHash('sha256').update(buf).digest('hex');
  if (sum !== FRAMEWORK_SHA256) throw new Error(`Syphon framework hash mismatch (got ${sum}); refusing to install it`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'syphon-'));
  try {
    const zip = path.join(tmp, 'SyphonFramework.zip');
    fs.writeFileSync(zip, buf);
    fs.mkdirSync(dest, { recursive: true });
    run('ditto', ['-x', '-k', zip, dest]); // ditto keeps the framework's symlinks intact
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(async () => {
  const electronInstall = path.join(root, 'node_modules', 'electron', 'install.js');
  if (fs.existsSync(electronInstall)) run(process.execPath, [electronInstall], { cwd: path.dirname(electronInstall) });
  await syphon();
})().catch(e => { console.error(e.message); process.exit(1); });
