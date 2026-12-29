'use strict';
// Installs are run with --ignore-scripts, so Electron's own installer is run here.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const electronInstall = path.join(__dirname, '..', 'node_modules', 'electron', 'install.js');
if (fs.existsSync(electronInstall)) execFileSync(process.execPath, [electronInstall], { cwd: path.dirname(electronInstall), stdio: 'inherit' });
