'use strict';

// electron-builder afterPack hook (runs before signing): give the main
// executable its own LC_UUID so macOS Local Network privacy treats Lifepoint
// Screen Display as its own app instead of sharing another Electron app's decision.
// Then ad-hoc sign the app so the changed executable still has a valid
// signature on Apple Silicon. A real signing identity, when present, replaces
// this signature in electron-builder's normal signing step.

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { appUuid, patchExecutable } = require('./macho-uuid.cjs');

// builder-util Arch enum: 1 = x64, 3 = arm64.
const ARCH_NAMES = { 1: 'x64', 3: 'arm64' };

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  // A universal build packs x64 and arm64 separately, merges them, then signs
  // the merged app. Re-signing the per-arch copies here makes their
  // CodeResources files differ, so the merge stops. Let electron-builder finish
  // the universal app; the default Electron UUID stays in that case.
  if (String(context.appOutDir).includes('universal')) return;
  const arch = ARCH_NAMES[context.arch];
  if (!arch) throw new Error(`afterPack: unexpected arch ${context.arch}`);
  const { appInfo } = context.packager;
  const appPath = path.join(context.appOutDir, `${appInfo.productFilename}.app`);
  const exe = path.join(appPath, 'Contents', 'MacOS', appInfo.productFilename);
  const uuid = appUuid(appInfo.id, arch);
  const { before, after } = patchExecutable(exe, uuid);
  if (after !== uuid) throw new Error(`afterPack: LC_UUID is ${after}, expected ${uuid}`);
  console.log(` • afterPack: ${arch} main executable LC_UUID ${before} -> ${after}`);

  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const reason = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :NSLocalNetworkUsageDescription', plist], {
    encoding: 'utf8',
  }).trim();
  if (!reason) throw new Error('afterPack: NSLocalNetworkUsageDescription is missing from Info.plist');

  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
};
