// Update checks for the installed app. The app reads new releases from GitHub,
// downloads them in the background, and lets the dashboard restart to install.
// The caller supplies the Electron objects, so this wiring can be tested
// without Electron.

const CHECK_DELAY_MS = 5000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function setupUpdater({
  app,
  ipcMain,
  autoUpdater,
  sendStatus,
  isAllowed = () => true,
  schedule = setTimeout,
  repeat = setInterval,
}) {
  let currentStatus = null;
  const publish = (status) => {
    currentStatus = status;
    sendStatus(status);
  };

  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => publish({ state: 'checking' }));
  autoUpdater.on('update-available', (info) => publish({ state: 'downloading', version: info?.version || '' }));
  autoUpdater.on('update-not-available', () => publish({ state: 'current' }));
  autoUpdater.on('download-progress', (progress) => publish({
    state: 'downloading',
    percent: Math.round(Number(progress?.percent) || 0),
  }));
  autoUpdater.on('update-downloaded', (info) => publish({ state: 'ready', version: info?.version || '' }));
  autoUpdater.on('error', (err) => publish({
    state: 'error',
    message: String((err && err.message) || err || ''),
  }));

  const runCheck = () => {
    Promise.resolve(autoUpdater.checkForUpdates()).catch(() => {});
  };

  ipcMain.handle('updater:version', () => app.getVersion());
  ipcMain.handle('updater:status', () => currentStatus);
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
