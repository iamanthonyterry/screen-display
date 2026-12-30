const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { setupUpdater } = require('../beam/electron/updater.cjs');
const { cleanNotice } = require('../beam/electron/update-notice.cjs');

function rig({ version = '1.1.1', fetchNotice } = {}) {
  const statuses = [];
  const notices = [];
  const opened = [];
  const handlers = new Map();
  const scheduled = [];
  const au = new EventEmitter();
  let downloads = 0;
  au.checkForUpdates = () => Promise.resolve();
  au.downloadUpdate = () => { downloads += 1; return Promise.resolve(); };
  au.quitAndInstall = () => {};
  setupUpdater({
    app: { isPackaged: true, getVersion: () => version },
    ipcMain: { handle: (n, fn) => handlers.set(n, fn) },
    autoUpdater: au,
    sendStatus: s => statuses.push(s),
    sendNotice: n => notices.push(n),
    fetchNotice,
    openExternal: url => opened.push(url),
    schedule: fn => scheduled.push(fn),
    repeat: () => {},
  });
  return { au, statuses, notices, opened, handlers, scheduled, downloads: () => downloads };
}

test('a 1.x update downloads; a 2.0 release is not installed by 1.x', () => {
  const r = rig();
  assert.equal(r.au.autoDownload, false);
  r.au.emit('update-available', { version: '1.1.2' });
  assert.equal(r.downloads(), 1);
  assert.deepEqual(r.statuses.at(-1), { state: 'downloading', version: '1.1.2' });
  r.au.emit('update-available', { version: '2.0.0' });
  assert.equal(r.downloads(), 1);
  assert.deepEqual(r.statuses.at(-1), { state: 'current' });
});

test('a newest release without 1.x update files is no update, other errors still show', () => {
  const r = rig();
  r.au.emit('error', new Error('Cannot find latest-mac.yml in the latest release artifacts'));
  assert.deepEqual(r.statuses.at(-1), { state: 'current' });
  r.au.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
  assert.deepEqual(r.statuses.at(-1), { state: 'error', message: 'net::ERR_INTERNET_DISCONNECTED' });
});

test('the 2.0 note shows only when turned on, and opens only this repo\'s releases', async () => {
  let data = { show: false, message: 'hi', url: 'https://github.com/iamanthonyterry/screen-display/releases' };
  const r = rig({ fetchNotice: () => data });
  r.scheduled[0]();
  await new Promise(setImmediate);
  assert.deepEqual(r.notices, [], 'off: nothing shown');
  assert.equal(r.handlers.get('updater:open-notice')({}).ok, false);
  data = { ...data, show: true };
  r.scheduled[0]();
  await new Promise(setImmediate);
  assert.equal(r.notices.length, 1);
  assert.equal(r.handlers.get('updater:notice')().url, data.url);
  assert.equal(r.handlers.get('updater:open-notice')({}).ok, true);
  assert.deepEqual(r.opened, [data.url]);
});

test('notes with other links or no message are refused', () => {
  const ok = 'https://github.com/iamanthonyterry/screen-display/releases/tag/v2.0.0';
  assert.ok(cleanNotice({ show: true, message: 'Get 2.0', url: ok }));
  for (const url of ['https://evil.example/releases', 'https://github.com/iamanthonyterry/screen-display/releases?x=1',
    'http://github.com/iamanthonyterry/screen-display/releases', 'https://github.com/someone/screen-display/releases']) {
    assert.equal(cleanNotice({ show: true, message: 'Get 2.0', url }), null, url);
  }
  assert.equal(cleanNotice({ show: true, message: '', url: ok }), null);
  assert.equal(cleanNotice(null), null);
});
