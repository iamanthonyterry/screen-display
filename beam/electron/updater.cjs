// Update checks for the installed app. The app reads new releases from GitHub,
// downloads them in the background, and lets the dashboard restart to install.
// Only updates within the same major version are downloaded: 2.0 is a different app, so 1.x
// shows a note about it (update-notice.cjs) instead of installing it, and a release without
// 1.x update files counts as no update rather than an error.
// The caller supplies the Electron objects, so this wiring can be tested
// without Electron.

const { cleanNotice } = require('./update-notice.cjs');

const CHECK_DELAY_MS = 5000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function setupUpdater({
  app,
  ipcMain,
  autoUpdater,
  sendStatus,
  sendNotice = () => {},
  fetchNotice = null,
  openExternal = () => {},
  isAllowed = () => true,
  schedule = setTimeout,
  repeat = setInterval,
}) {
  let currentStatus = null;
  let currentNotice = null;
  const major = v => Number.parseInt(String(v || '').split('.')[0], 10);
  const publish = (status) => {
    currentStatus = status;
    sendStatus(status);
  };

  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.autoDownload = false;
  autoUpdater.on('checking-for-update', () => publish({ state: 'checking' }));
  autoUpdater.on('update-available', (info) => {
    const version = info?.version || '';
    if (major(version) !== major(app.getVersion())) {
      publish({ state: 'current' });
      return;
    }
    publish({ state: 'downloading', version });
    if (typeof autoUpdater.downloadUpdate === 'function') {
      Promise.resolve(autoUpdater.downloadUpdate()).catch(() => {});
    }
  });
  autoUpdater.on('update-not-available', () => publish({ state: 'current' }));
  autoUpdater.on('download-progress', (progress) => publish({
    state: 'downloading',
    percent: Math.round(Number(progress?.percent) || 0),
  }));
  autoUpdater.on('update-downloaded', (info) => publish({ state: 'ready', version: info?.version || '' }));
  autoUpdater.on('error', (err) => {
    const message = String((err && err.message) || err || '');
    // The newest release is not a 1.x one (it has no latest.yml): nothing for 1.x to install.
    if (/latest(-mac|-linux)?\.yml/i.test(message)) {
      publish({ state: 'current' });
      return;
    }
    publish({ state: 'error', message });
  });

  const checkNotice = () => {
    if (typeof fetchNotice !== 'function') return;
    Promise.resolve()
      .then(() => fetchNotice())
      .then((data) => {
        const next = cleanNotice(data);
        if (JSON.stringify(next) === JSON.stringify(currentNotice)) return;
        currentNotice = next;
        sendNotice(currentNotice);
      })
      .catch(() => {});
  };

  const runCheck = () => {
    Promise.resolve(autoUpdater.checkForUpdates()).catch(() => {});
    checkNotice();
  };

  ipcMain.handle('updater:version', () => app.getVersion());
  ipcMain.handle('updater:status', () => currentStatus);
  ipcMain.handle('updater:notice', () => currentNotice);
  ipcMain.handle('updater:open-notice', (event) => {
    if (!isAllowed(event)) return { ok: false, error: 'Not allowed' };
    if (!currentNotice) return { ok: false, error: 'No notice' };
    openExternal(currentNotice.url);
    return { ok: true };
  });
  ipcMain.handle('updater:check', (event) => {
    if (!isAllowed(event)) return { ok: false, error: 'Not allowed' };
    if (!app.isPackaged) {
      publish({ state: 'dev' });
      return { ok: true };
    }
    runCheck();
    return { ok: true };
  });
  ipcMain.handle('updater:install', (event) => {
    if (!isAllowed(event)) return { ok: false, error: 'Not allowed' };
    autoUpdater.quitAndInstall();
    return { ok: true };
  });

  if (app.isPackaged) {
    schedule(runCheck, CHECK_DELAY_MS);
    repeat(runCheck, CHECK_INTERVAL_MS);
  }
}

module.exports = { setupUpdater, CHECK_DELAY_MS, CHECK_INTERVAL_MS };
