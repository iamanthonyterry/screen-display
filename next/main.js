// Screen Display 2.0 shell: one window. Not part of the released 1.x app.
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const store = require('./store');

app.setName(store.APP_NAME);
// The packaged app keeps the 1.x folder so settings carry over. Run from source, it must not touch them.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), app.isPackaged ? 'screen-display' : 'screen-display-next-dev'));
}
if (!app.requestSingleInstanceLock()) app.exit(0);

let win = null, state = null;
const stateFile = () => path.join(app.getPath('userData'), 'show.json');
const commit = changes => { state = { ...state, ...changes }; store.save(stateFile(), state); return view(); };
// The window gets the profile and a summary; the PIN and the rest stay here.
const view = () => ({ appName: store.APP_NAME, profile: state.profile, imported: Object.keys(state.canvas).length });

// 1.x kept Canvas settings in localStorage. Every file:// page shares it, so a blank one can read it.
// The keys are copied, not moved: going back to 1.x keeps working.
async function importV1() {
  const reader = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    await reader.loadFile(path.join(__dirname, 'import.html'));
    const storage = await reader.webContents.executeJavaScript('({ ...localStorage })');
    let launcher;
    try { launcher = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'launcher.json'), 'utf8')); } catch { /* 1.x writes it only after a change */ }
    commit({ ...store.fromV1(storage, launcher), imported: true });
  } finally {
    reader.destroy();
  }
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.senderFrame !== win?.webContents.mainFrame) throw new Error('Not allowed');
    return fn(...args);
  });
}

handle('state', () => view());
handle('profile:save', profile => commit({ profile: store.cleanProfile(profile) }));
handle('profile:logo', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'PNG or JPEG', extensions: ['png', 'jpg', 'jpeg'] }] });
  if (r.canceled) return view();
  const file = r.filePaths[0];
  const data = fs.readFileSync(file);
  const url = `data:image/${/\.png$/i.test(file) ? 'png' : 'jpeg'};base64,${data.toString('base64')}`;
  if (url.length > store.MAX_LOGO) throw new Error('The logo must be smaller than 1 MB.');
  return commit({ profile: store.cleanProfile({ ...state.profile, logo: url }) });
});
handle('profile:export', async () => {
  const r = await dialog.showSaveDialog(win, { defaultPath: 'organization-profile.json' });
  if (!r.canceled) fs.writeFileSync(r.filePath, store.exportProfile(state.profile));
  return view();
});
handle('profile:import', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Profile', extensions: ['json'] }] });
  if (r.canceled) return view();
  if (fs.statSync(r.filePaths[0]).size > 2_000_000) throw new Error('That file is too large to be a profile.');
  return commit({ profile: store.importProfile(fs.readFileSync(r.filePaths[0], 'utf8')) });
});

app.whenReady().then(async () => {
  state = store.load(stateFile());
  if (!state.imported) await importV1().catch(e => console.error('Could not read 1.x settings:', e.message)); // tries again next start
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 960, minHeight: 640, backgroundColor: '#141414', autoHideMenuBar: true,
    title: store.APP_NAME,
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.js') },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile(path.join(__dirname, 'index.html'));
});
app.on('second-instance', () => { if (win) { win.restore(); win.focus(); } });
// The import window closes before the main one exists; that must not end the app.
app.on('window-all-closed', () => { if (win) app.quit(); });
