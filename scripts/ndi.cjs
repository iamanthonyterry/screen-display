'use strict';
// grandi ships an older NDI than NDI's license allows us to distribute, so put the current library from NDI's own
// installer into grandi's platform packages. The files are not committed: NDI does not allow that.
// Running this accepts NDI's SDK license. Windows needs innoextract (choco install innoextract).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const VERSION = '6.4.0.2';
const SDK = {
  darwin: {
    url: 'https://downloads.ndi.tv/SDK/NDI_SDK_Mac/Install_NDI_SDK_v6_Apple.pkg',
    sha256: '4e0781be36a46d50224e2af6c483db8e26c1606870d18e80b906ab3b0f6fbb30',
    packages: ['darwin-arm64', 'darwin-x64'],
    unpack: (file, out) => execFileSync('pkgutil', ['--expand-full', file, out]),
    files: {
      'libndi.dylib': 'NDI_SDK_Component.pkg/Payload/NDI SDK for Apple/lib/macOS/libndi.dylib',
      'libndi_licenses.txt': 'NDI_SDK_Component.pkg/Payload/NDI SDK for Apple/lib/macOS/libndi_licenses.txt',
    },
  },
  win32: {
    url: 'https://downloads.ndi.tv/SDK/NDI_SDK/NDI%206%20SDK.exe',
    sha256: 'f37604ee01cb788ccb954b5b4e5888328ea391d9610e9a8eab65ac68191784ba',
    packages: ['win32-x64'],
    unpack: (file, out) => { fs.mkdirSync(out); execFileSync('innoextract', ['-s', '-d', out, file]); },
    files: {
      'Processing.NDI.Lib.x64.dll': 'app/Bin/x64/Processing.NDI.Lib.x64.dll',
      'libndi_licenses.txt': 'app/Bin/x64/Processing.NDI.Lib.Licenses.txt',
    },
  },
};

async function main() {
  const sdk = SDK[process.platform];
  if (!sdk) return;
  const root = path.join(__dirname, '..', 'node_modules');
  const dirs = sdk.packages.map(p => path.join(root, '@grandi', p)).filter(d => fs.existsSync(d));
  if (!dirs.length) throw new Error('grandi is not installed');
  const library = Object.keys(sdk.files)[0];
  if (dirs.every(d => fs.existsSync(path.join(d, library)) && fs.readFileSync(path.join(d, library)).includes(VERSION))) return;

  const cache = path.join(root, '.cache', 'ndi');
  fs.mkdirSync(cache, { recursive: true });
  const file = path.join(cache, decodeURIComponent(path.basename(sdk.url)));
  const sum = () => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (!fs.existsSync(file) || sum() !== sdk.sha256) {
    console.log('Downloading NDI SDK ' + VERSION + '…');
    const res = await fetch(sdk.url);
    if (!res.ok) throw new Error('NDI download failed: HTTP ' + res.status);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  if (sum() !== sdk.sha256) throw new Error('NDI has published a different installer than ' + VERSION + '. Check the new version and update scripts/ndi.cjs.');

  const out = path.join(cache, 'unpacked');
  fs.rmSync(out, { recursive: true, force: true });
  sdk.unpack(file, out);
  for (const dir of dirs) {
    for (const [name, from] of Object.entries(sdk.files)) {
      fs.rmSync(path.join(dir, name), { force: true }); // unlink first: pnpm links these files from its store
      fs.copyFileSync(path.join(out, from), path.join(dir, name));
    }
  }
  fs.rmSync(out, { recursive: true, force: true });
  console.log('NDI ' + VERSION + ' is in place.');
}

main().catch(e => { console.error(e.message); process.exit(1); });
