'use strict';

// electron-builder afterPack hook (runs before signing): give the main
// executable its own LC_UUID so macOS Local Network privacy treats Lifepoint
// Screen Display as its own app instead of sharing another Electron app's decision.
// Then ad-hoc sign the app so the changed executable still has a valid
// signature on Apple Silicon. A real signing identity, when present, replaces
// this signature in electron-builder's normal signing step.

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { patchExecutable } = require('./macho-uuid.cjs');

const ARCH_UNIVERSAL = 4; // builder-util Arch enum

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  // A universal build runs this for x64, for arm64, and then for the merged app.
  // Re-signing the per-arch copies makes their CodeResources files differ, so the
  // merge stops. Change only the merged app.
  if (String(context.appOutDir).includes('universal') && context.arch !== ARCH_UNIVERSAL) return;
  const { appInfo } = context.packager;
  const appPath = path.join(context.appOutDir, `${appInfo.productFilename}.app`);
  const exe = path.join(appPath, 'Contents', 'MacOS', appInfo.productFilename);
  for (const { arch, before, after } of patchExecutable(exe, appInfo.id)) {
    console.log(` • afterPack: ${arch} main executable LC_UUID ${before} -> ${after}`);
  }

  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const reason = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :NSLocalNetworkUsageDescription', plist], {
    encoding: 'utf8',
  }).trim();
  if (!reason) throw new Error('afterPack: NSLocalNetworkUsageDescription is missing from Info.plist');

  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
};
