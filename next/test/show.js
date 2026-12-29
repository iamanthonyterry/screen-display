// The rehearsal runs twice on one settings folder, the second time to check what a restart brings back.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-show-'));
let status = 0;
for (const again of ['', '1']) {
  status = spawnSync(require('electron'), [path.join(__dirname, 'show.electron.js')], { env: { ...process.env, SD_DIR: dir, SD_AGAIN: again }, stdio: 'inherit', timeout: 250000 }).status ?? 1;
  if (status) break;
}
fs.rmSync(dir, { recursive: true, force: true });
process.exit(status);
