// Saved fake-camera checks for Lifepoint Beam. Run with: pnpm run test:beam
// It starts its own server on ports 19080 and 19443 with a temporary
// certificate folder, so it does not touch the real show or its PIN.

const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { X509Certificate } = require('node:crypto');
const WebSocket = require('ws');
const sharp = require('sharp');
const { parseDefaultGateway, parseDefaultRoute, isTunnelInterface, classifyProbeError } = require('../electron/local-network.cjs');
const { readPublicDomain, verifyPublicCert } = require('../electron/public-domain.cjs');
const { restartServer } = require('../electron/server-lifecycle.cjs');
const { setupUpdater, CHECK_DELAY_MS, CHECK_INTERVAL_MS } = require('../electron/updater.cjs');
const { readUuid, setUuid, appUuid, findUuidOffset } = require('../../scripts/macho-uuid.cjs');

const ROOT = path.join(__dirname, '..');
const HTTP_PORT = 19080;
const HTTPS_PORT = 19443;
const HTTP = `http://127.0.0.1:${HTTP_PORT}`;
const HTTPS = `https://127.0.0.1:${HTTPS_PORT}`;

app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('ignore-certificate-errors');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Keep the test running between windows until the summary is printed.
app.on('window-all-closed', () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tempDir = '';
let server = null;
let serverLog = '';
let total = 0;
let failed = 0;

function check(name, ok, detail = '') {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
}

async function waitFor(fn, timeout = 8000, interval = 150) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      /* keep waiting */
    }
    await sleep(interval);
  }
  return false;
}

async function api(pathname, body, headers = {}) {
  const options = body === undefined
    ? { headers }
    : { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
  const res = await fetch(HTTP + pathname, options);
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* some replies have no body */
  }
  return { status: res.status, data, headers: res.headers };
}

function page(win, js) {
  return win.webContents.executeJavaScript(js, true);
}

// A dashboard without a host PIN asks for one first. These checks go past that.
function skipPinSetup(win) {
  win.webContents.on('did-finish-load', () => {
    if (!win.webContents.getURL().endsWith('/console')) return;
    win.webContents.executeJavaScript(`(async () => {
      for (let i = 0; i < 100 && document.getElementById('app').hidden; i += 1) {
        const skip = document.getElementById('lock-skip');
        if (!skip.hidden) skip.click();
        await new Promise((r) => setTimeout(r, 50));
      }
    })()`, true).catch(() => {});
  });
}

function newWindow(url, { backgroundThrottling = true, partition = '' } = {}) {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 760,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: false,
      nodeIntegration: false,
      backgroundThrottling,
      ...(partition ? { partition } : {}),
    },
  });
  skipPinSetup(win);
  win.loadURL(url).catch(() => {});
  return win;
}

function newAppWindow(url) {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 760,
    webPreferences: {
      preload: path.join(ROOT, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  skipPinSetup(win);
  win.loadURL(url).catch(() => {});
  return win;
}

const READ_PHONE = `(() => {
  const t = document.getElementById('selfview')?.srcObject?.getVideoTracks?.()[0];
  const s = t?.getSettings?.() || {};
  return {
    live: t?.readyState === 'live',
    w: s.width, h: s.height, fps: s.frameRate, facing: s.facingMode,
    errors: window.__errors || [],
    visibility: document.visibilityState,
  };
})()`;

const READ_LAST_VIDEO = `(() => {
  const tiles = [...document.querySelectorAll('.tile')];
  const tile = tiles[tiles.length - 1];
  const v = tile?.querySelector('video');
  return v ? [v.videoWidth || 0, v.videoHeight || 0] : [0, 0];
})()`;

const phoneState = (win) => page(win, READ_PHONE);
const lastVideo = (win) => page(win, READ_LAST_VIDEO);
const senderParams = (win) => page(win, `(() => {
  const pcs = window.__pcs || [];
  const pc = pcs[pcs.length - 1];
  const s = pc?.getSenders?.().find((x) => x.track && x.track.kind === 'video');
  try {
    const p = s?.getParameters?.();
    return { deg: p?.degradationPreference || '', bitrate: p?.encodings?.[0]?.maxBitrate || 0 };
  } catch {
    return null;
  }
})()`);

const READ_CHECKS = `(() => {
  const rows = [...document.querySelectorAll('#check-list .check-row')].map((r) => {
    const nextEl = r.querySelector('.check-next');
    const actionBtn = r.querySelector('.check-action button');
    return {
      id: r.dataset.check || '',
      title: r.querySelector('.check-title')?.textContent || '',
      status: r.dataset.status || '',
      badge: r.querySelector('.check-badge')?.textContent || '',
      detail: r.querySelector('.check-detail')?.textContent || '',
      next: nextEl?.textContent || '',
      nextShown: Boolean(nextEl && !nextEl.hidden),
      action: actionBtn?.textContent || '',
      actionShown: Boolean(actionBtn && !actionBtn.closest('.check-action').hidden),
    };
  });
  return {
    open: document.getElementById('check-dialog').open,
    summary: document.getElementById('check-summary').textContent,
    rows,
    busy: document.getElementById('run-check').disabled,
  };
})()`;

const readChecks = (win) => page(win, READ_CHECKS);

async function finishedChecks(win, timeout = 12000) {
  return waitFor(async () => {
    const c = await readChecks(win);
    return c.open && !c.busy && c.rows.length === 8 && c.rows.every((r) => r.status === 'pass' || r.status === 'fail') ? c : false;
  }, timeout, 150);
}

async function captureNdiFrame(win) {
  await page(win, `window.__ndiCapture = ''; window.__wantNdiCapture = true; true`);
  const dataUrl = await waitFor(() => page(win, `window.__ndiCapture || ''`), 4000, 50);
  if (!dataUrl) return null;
  const png = Buffer.from(String(dataUrl).replace(/^data:image\/png;base64,/, ''), 'base64');
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let count = 0;
  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const i = (y * info.width + x) * 4;
      if (data[i] > 242 && data[i + 1] > 242 && data[i + 2] > 242) {
        count += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!count) return { count: 0, imgW: info.width, imgH: info.height };
  return {
    count,
    minX, minY, maxX, maxY,
    cx: Math.round((minX + maxX) / 2),
    cy: Math.round((minY + maxY) / 2),
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    imgW: info.width,
    imgH: info.height,
  };
}

async function sampleBlink(phone, startAt, beats) {
  const results = [];
  for (const beat of beats) {
    // Sample in the middle of the 350 ms light window.
    const at = startAt + beat + 175;
    await sleep(Math.max(0, at - Date.now()));
    results.push(await page(phone, `document.getElementById('flash').classList.contains('on')`));
  }
  return results;
}

async function sampleOffsets(phone, startAt, offsets) {
  const results = [];
  for (const offset of offsets) {
    await sleep(Math.max(0, startAt + offset - Date.now()));
    results.push(await page(phone, `document.getElementById('flash').classList.contains('on')`));
  }
  return results;
}

function openFakePhone(id) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${HTTP}/api/events?id=${encodeURIComponent(id)}`, (res) => {
      res.resume(); // keep the stream open
      resolve(req);
    });
    req.on('error', reject);
  });
}

async function fakePhone({ id, name, caps, online = true }) {
  const req = online ? await openFakePhone(id) : null;
  await api('/api/report', { id, caps: { video: 'off', at: Date.now(), ...caps } });
  await api('/api/device', { id, name });
  return req;
}

function copyCerts(certDir) {
  fs.mkdirSync(certDir, { recursive: true });
  const src = path.join(ROOT, 'certs');
  if (fs.existsSync(path.join(src, 'server.crt')) && fs.existsSync(path.join(src, 'server.key'))) {
    for (const name of ['server.crt', 'server.key', 'rootCA.pem', 'rootCA.key', 'rootCA.srl', 'ca.crt']) {
      const from = path.join(src, name);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(certDir, name));
    }
    return;
  }
  const out = spawnSync('bash', [path.join(ROOT, 'make-cert.sh'), '127.0.0.1'], {
    cwd: ROOT,
    env: { ...process.env, CERT_DIR: certDir },
    encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error('Could not make a test certificate: ' + out.stderr);
}

function makeCerts() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-test-'));
  const certDir = path.join(tempDir, 'certs');
  copyCerts(certDir);
  return certDir;
}

async function startServer() {
  const certDir = makeCerts();
  server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: tempDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT_HTTP: String(HTTP_PORT),
      PORT_HTTPS: String(HTTPS_PORT),
      HOST_IP: '127.0.0.1',
      BEAM_CERT_DIR: certDir,
      BEAM_PIN_FILE: path.join(tempDir, 'host-pin.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  const up = await waitFor(async () => (await fetch(`${HTTP}/api/info`)).ok, 15000, 250);
  if (!up) throw new Error('The test server did not start.\n' + serverLog);
}

function stopServer() {
  if (server) {
    try { server.kill(); } catch { /* already gone */ }
    server = null;
  }
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* already gone */ }
    tempDir = '';
  }
}

// The phone certificate is tied to the laptop address. A new address must get a
// new server certificate, signed by the same local authority so phones that
// already installed it keep working.
async function checkCertRenewal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-renew-'));
  const certDir = path.join(dir, 'certs');
  fs.mkdirSync(certDir);
  let proc = null;
  try {
    const made = spawnSync('bash', [path.join(ROOT, 'make-cert.sh'), '10.11.12.13'], {
      cwd: ROOT,
      env: { ...process.env, CERT_DIR: certDir },
      encoding: 'utf8',
    });
    if (made.status !== 0) {
      check('server renews the phone certificate for a new laptop address', false, 'make-cert.sh failed');
      return;
    }
    const caBefore = fs.readFileSync(path.join(certDir, 'rootCA.pem'));
    const caCopyBefore = fs.readFileSync(path.join(certDir, 'ca.crt'));
    proc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: dir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: '19082',
        PORT_HTTPS: '19446',
        HOST_IP: '10.99.88.77',
        BEAM_CERT_DIR: certDir,
        BEAM_PIN_FILE: path.join(dir, 'host-pin.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    proc.stdout.on('data', (d) => { log += d; });
    proc.stderr.on('data', (d) => { log += d; });
    const up = await waitFor(async () => {
      try {
        const res = await fetch('http://127.0.0.1:19082/api/info');
        return res.ok ? await res.json() : false;
      } catch {
        return false;
      }
    }, 15000, 200);
    let httpsOk = false;
    if (up) {
      httpsOk = await new Promise((resolve) => {
        const req = https.get('https://127.0.0.1:19446/api/time', { rejectUnauthorized: false }, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
        req.setTimeout(3000, () => {
          req.destroy();
          resolve(false);
        });
      });
    }
    const cert = new X509Certificate(fs.readFileSync(path.join(certDir, 'server.crt')));
    const ca = new X509Certificate(caBefore);
    const sameCa =
      Buffer.compare(caBefore, fs.readFileSync(path.join(certDir, 'rootCA.pem'))) === 0 &&
      Buffer.compare(caCopyBefore, fs.readFileSync(path.join(certDir, 'ca.crt'))) === 0;
    const ok =
      Boolean(up) && up.lanIp === '10.99.88.77' && Boolean(cert.checkIP('10.99.88.77')) &&
      Boolean(cert.checkIP('127.0.0.1')) && Boolean(cert.checkHost('localhost')) &&
      cert.verify(ca.publicKey) && sameCa && httpsOk;
    check(
      'server renews the phone certificate for a new laptop address',
      ok,
      ok ? String(cert.subjectAltName || 'new address covered') : `HTTPS ${httpsOk ? 'ok' : 'failed'}, ${up ? 'server up' : 'server down'}: ${log.trim().slice(-160)}`,
    );
  } catch (err) {
    check('server renews the phone certificate for a new laptop address', false, err.message);
  } finally {
    if (proc) {
      try { proc.kill(); } catch { /* already gone */ }
    }
    await sleep(250);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

function opensslRun(args, cwd) {
  const out = spawnSync('openssl', args, { cwd, encoding: 'utf8' });
  if (out.status !== 0) throw new Error((out.stderr || out.stdout || 'openssl failed').trim());
}

// Make a test chain: root -> intermediate -> leaf for the domain. The server
// test trusts the root with NODE_EXTRA_CA_CERTS. server.crt gets leaf +
// intermediate, like a real fullchain file.
function writePublicCert(certDir, domain, workDir) {
  const base = path.join(workDir, 'public-chain');
  fs.mkdirSync(base, { recursive: true });
  const rootCnf = path.join(base, 'root.cnf');
  const intCnf = path.join(base, 'intermediate.cnf');
  const leafCnf = path.join(base, 'leaf.cnf');
  fs.writeFileSync(
    rootCnf,
    '[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = v3_ca\n[dn]\nCN = Beam Public Test Root\n' +
      'O = Lifepoint Beam Public Test\n[v3_ca]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n',
  );
  fs.writeFileSync(
    intCnf,
    '[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = Beam Public Test Intermediate\nO = Lifepoint Beam Public Test\n' +
      '[v3_ca]\nbasicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\nauthorityKeyIdentifier = keyid\n',
  );
  fs.writeFileSync(
    leafCnf,
    `[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = ${domain}\nO = Lifepoint Beam Public Test\n` +
      `[v3_leaf]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature,keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:${domain}\n`,
  );
  const rootKey = path.join(base, 'root.key');
  const rootCert = path.join(base, 'root.crt');
  const intKey = path.join(base, 'intermediate.key');
  const intCsr = path.join(base, 'intermediate.csr');
  const intCert = path.join(base, 'intermediate.crt');
  const leafKey = path.join(base, 'leaf.key');
  const leafCsr = path.join(base, 'leaf.csr');
  const leafCert = path.join(base, 'leaf.crt');
  opensslRun(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '30', '-keyout', rootKey, '-out', rootCert, '-config', rootCnf], base);
  opensslRun(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', intKey, '-out', intCsr, '-config', intCnf], base);
  opensslRun(['x509', '-req', '-in', intCsr, '-CA', rootCert, '-CAkey', rootKey, '-CAcreateserial', '-out', intCert, '-days', '30', '-sha256', '-extfile', intCnf, '-extensions', 'v3_ca'], base);
  opensslRun(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', leafKey, '-out', leafCsr, '-config', leafCnf], base);
  opensslRun(['x509', '-req', '-in', leafCsr, '-CA', intCert, '-CAkey', intKey, '-CAcreateserial', '-out', leafCert, '-days', '30', '-sha256', '-extfile', leafCnf, '-extensions', 'v3_leaf'], base);
  const leafPem = fs.readFileSync(leafCert, 'utf8');
  fs.copyFileSync(leafKey, path.join(certDir, 'server.key'));
  fs.writeFileSync(path.join(certDir, 'server.crt'), leafPem + fs.readFileSync(intCert, 'utf8'));
  return { rootFile: rootCert, leafPem };
}

function httpsGet(port, pathname, servername) {
  return new Promise((resolve) => {
    const req = https.get(
      { host: '127.0.0.1', port, path: pathname, rejectUnauthorized: false, servername },
      (res) => {
        const peer = res.socket?.getPeerCertificate?.();
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({
          status: res.statusCode,
          location: String(res.headers.location || ''),
          body,
          raw: peer?.raw ? Buffer.from(peer.raw) : Buffer.alloc(0),
        }));
      },
    );
    req.on('error', (err) => resolve({ status: 0, location: '', body: '', raw: Buffer.alloc(0), error: err.message }));
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
  });
}

async function checkPublicDomainMode() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-public-'));
  const certDir = path.join(dir, 'certs');
  const domain = 'show.example.com';
  const publicHttpPort = 19083;
  const publicHttpsPort = 19447;
  const baseEnv = { ...process.env };
  delete baseEnv.BEAM_PUBLIC_DOMAIN;
  let proc = null;
  let publicDash = null;

  try {
    fs.mkdirSync(certDir, { recursive: true });

    // Settings: environment variable, file, and invalid values.
    const envDomain = readPublicDomain('', { ...baseEnv, BEAM_PUBLIC_DOMAIN: '  Show.Example.COM.  ' });
    const fileDir = path.join(dir, 'setting');
    fs.mkdirSync(fileDir);
    fs.writeFileSync(path.join(fileDir, 'public-domain.txt'), `${domain}\n`);
    const fileDomain = readPublicDomain(fileDir, baseEnv);
    const emptyDir = path.join(dir, 'setting-empty');
    fs.mkdirSync(emptyDir);
    fs.writeFileSync(path.join(emptyDir, 'public-domain.txt'), '   \n');
    const emptySetting = readPublicDomain(emptyDir, baseEnv);
    const unreadableDir = path.join(dir, 'setting-unreadable');
    fs.mkdirSync(path.join(unreadableDir, 'public-domain.txt'), { recursive: true });
    const unreadableSetting = readPublicDomain(unreadableDir, baseEnv);
    const badValues = ['https://show.example.com', 'show.example.com:8443', '192.168.2.25', 'localhost', 'show.local'];
    const badSettings = badValues.map((value) => readPublicDomain('', { ...baseEnv, BEAM_PUBLIC_DOMAIN: value }));
    const settingsOk = envDomain.domain === domain && envDomain.error === '' &&
      fileDomain.domain === domain && fileDomain.error === '' &&
      emptySetting.domain === '' && emptySetting.error.includes('is empty') &&
      unreadableSetting.domain === '' && Boolean(unreadableSetting.error) &&
      badSettings.every((item) => item.domain === '' && Boolean(item.error));
    check(
      'public-domain setting accepts a domain and rejects bad values, empty or unreadable files',
      settingsOk,
      settingsOk ? domain : JSON.stringify({ envDomain, fileDomain, emptySetting, unreadableSetting, badSettings }),
    );

    // A local authority and leaf exist first, then the public certificate takes
    // the leaf's place. Starting in public mode must not renew that leaf.
    const local = spawnSync('bash', [path.join(ROOT, 'make-cert.sh'), '10.11.12.13'], {
      cwd: ROOT,
      env: { ...baseEnv, CERT_DIR: certDir },
      encoding: 'utf8',
    });
    if (local.status !== 0) throw new Error('make-cert.sh failed: ' + (local.stderr || 'unknown error'));
    const localKey = fs.readFileSync(path.join(certDir, 'server.key'));
    const chain = writePublicCert(certDir, domain, dir);
    fs.writeFileSync(path.join(certDir, 'public-domain.txt'), `${domain}\n`);
    const publicCert = fs.readFileSync(path.join(certDir, 'server.crt'));
    const publicKey = fs.readFileSync(path.join(certDir, 'server.key'));
    const localCa = fs.readFileSync(path.join(certDir, 'rootCA.pem'));
    const caCopy = fs.readFileSync(path.join(certDir, 'ca.crt'));

    const goodCert = verifyPublicCert({ cert: publicCert, key: publicKey, domain });
    const goodTo = goodCert.validTo || Date.now();
    const goodFrom = goodCert.validFrom || Date.now();
    const hasError = (result, text) => result.ok === false && String(result.error || '').includes(text);
    const wrongName = verifyPublicCert({ cert: publicCert, key: publicKey, domain: 'other.example.com' });
    const expired = verifyPublicCert({ cert: publicCert, key: publicKey, domain, now: goodTo + 1000 });
    const early = verifyPublicCert({ cert: publicCert, key: publicKey, domain, now: goodFrom - 1000 });
    const wrongKey = verifyPublicCert({ cert: publicCert, key: localKey, domain });
    const certCheckOk = Boolean(goodCert.ok) &&
      hasError(wrongName, 'does not cover') &&
      hasError(expired, 'expired') &&
      hasError(early, 'not valid yet') &&
      hasError(wrongKey, 'does not match');
    check(
      'public certificate check needs the domain, valid dates and matching key',
      certCheckOk,
      certCheckOk ? String(new X509Certificate(publicCert).subjectAltName || '') : JSON.stringify({ goodCert, wrongName, expired, early, wrongKey }),
    );

    proc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: dir,
      env: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: String(publicHttpPort),
        PORT_HTTPS: String(publicHttpsPort),
        HOST_IP: '10.99.88.77',
        BEAM_CERT_DIR: certDir,
        BEAM_PIN_FILE: path.join(dir, 'host-pin.json'),
        NODE_EXTRA_CA_CERTS: chain.rootFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    proc.stdout.on('data', (d) => { log += d; });
    proc.stderr.on('data', (d) => { log += d; });
    const pubHttp = `http://127.0.0.1:${publicHttpPort}`;
    const expectedJoin = `https://${domain}:${publicHttpsPort}/join`;
    const info = await waitFor(async () => {
      try {
        const res = await fetch(`${pubHttp}/api/info`, { cache: 'no-store' });
        return res.ok ? await res.json() : false;
      } catch {
        return false;
      }
    }, 15000, 200);
    const infoOk = Boolean(info) && info.publicDomain === domain &&
      info.joinUrl === expectedJoin && info.setupUrl === expectedJoin;
    check(
      'public-domain mode uses the domain for join links and QR codes',
      infoOk,
      infoOk ? expectedJoin : `info=${JSON.stringify(info)} log=${log.trim().slice(-200)}`,
    );

    let joinRes = null;
    let installRes = null;
    let setupRes = null;
    let caRes = null;
    if (info) {
      joinRes = await fetch(`${pubHttp}/join`, { redirect: 'manual', cache: 'no-store' });
      installRes = await fetch(`${pubHttp}/install`, { redirect: 'manual', cache: 'no-store' });
      setupRes = await fetch(`${pubHttp}/setup.html`, { redirect: 'manual', cache: 'no-store' });
      caRes = await fetch(`${pubHttp}/ca.crt`, { cache: 'no-store' });
    }
    const skipOk = Boolean(joinRes && installRes && setupRes && caRes) &&
      joinRes.status === 302 && joinRes.headers.get('location') === expectedJoin &&
      installRes.status === 302 && installRes.headers.get('location') === expectedJoin &&
      setupRes.status === 302 && setupRes.headers.get('location') === expectedJoin &&
      caRes.status === 404;
    check(
      'public-domain mode skips the certificate setup page and CA download',
      skipOk,
      skipOk ? 'join, install and setup redirect to public https' : JSON.stringify({
        join: joinRes && [joinRes.status, joinRes.headers.get('location')],
        install: installRes && [installRes.status, installRes.headers.get('location')],
        setup: setupRes && [setupRes.status, setupRes.headers.get('location')],
        ca: caRes && caRes.status,
      }),
    );

    const [httpsJoin, httpsSetup] = info ? await Promise.all([
      httpsGet(publicHttpsPort, '/join', domain),
      httpsGet(publicHttpsPort, '/setup.html', domain),
    ]) : [null, null];
    const expectedRaw = new X509Certificate(publicCert).raw;
    const httpsOk = Boolean(httpsJoin) && httpsJoin.status === 200 &&
      httpsJoin.body.includes('id="selfview"') && !httpsJoin.body.includes('Install certificate') &&
      Buffer.compare(httpsJoin.raw, expectedRaw) === 0 &&
      Boolean(httpsSetup) && httpsSetup.status === 302 && httpsSetup.location === expectedJoin;
    check(
      'public-domain HTTPS serves the join page with the configured certificate and skips setup',
      httpsOk,
      httpsOk ? `cert covers ${domain}` : JSON.stringify({ status: httpsJoin?.status, setup: httpsSetup?.status, error: httpsJoin?.error }),
    );

    const untouched = fs.existsSync(path.join(certDir, 'server.crt')) &&
      Buffer.compare(publicCert, fs.readFileSync(path.join(certDir, 'server.crt'))) === 0 &&
      Buffer.compare(publicKey, fs.readFileSync(path.join(certDir, 'server.key'))) === 0 &&
      Buffer.compare(localCa, fs.readFileSync(path.join(certDir, 'rootCA.pem'))) === 0 &&
      Buffer.compare(caCopy, fs.readFileSync(path.join(certDir, 'ca.crt'))) === 0 &&
      !log.includes('Made a new phone certificate');
    check(
      'public-domain mode leaves the public certificate and local authority unchanged',
      untouched,
      untouched ? 'certificate, key and local authority bytes are the same' : log.trim().slice(-200),
    );

    publicDash = newWindow(`${pubHttp}/console`, { backgroundThrottling: false });
    const joinPanel = await waitFor(async () => {
      const data = await page(publicDash, `(() => ({
        ready: !document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live',
        url: document.getElementById('join-url').textContent,
        qr: document.getElementById('qr-join').src,
        steps: document.getElementById('join-steps').textContent,
        count: document.querySelectorAll('#join-steps li').length,
      }))()`);
      return data.ready && data.count === 3 && data.url ? data : false;
    }, 8000, 150);
    const qrData = joinPanel ? decodeURIComponent((joinPanel.qr.match(/[?&]data=([^&]+)/) || [])[1] || '') : '';
    const panelOk = Boolean(joinPanel) && joinPanel.url === expectedJoin && qrData === expectedJoin &&
      !/certificate/i.test(joinPanel.steps) && /Allow the camera/i.test(joinPanel.steps);
    check(
      'Add phones shows the public join link and steps without a certificate',
      panelOk,
      panelOk ? joinPanel.url : JSON.stringify(joinPanel),
    );

    publicDash.destroy();
    publicDash = null;
    proc.kill();
    proc = null;
    await sleep(250);

    // A local certificate for another address must be rejected in public mode
    // and must not be renewed, rewritten, or replaced.
    const badDir = path.join(dir, 'bad');
    const badCertDir = path.join(badDir, 'certs');
    fs.mkdirSync(badCertDir, { recursive: true });
    const badLocal = spawnSync('bash', [path.join(ROOT, 'make-cert.sh'), '10.11.12.13'], {
      cwd: ROOT,
      env: { ...baseEnv, CERT_DIR: badCertDir },
      encoding: 'utf8',
    });
    if (badLocal.status !== 0) throw new Error('make-cert.sh failed for the bad cert check: ' + (badLocal.stderr || 'unknown error'));
    const badCertBefore = fs.readFileSync(path.join(badCertDir, 'server.crt'));
    const badCaBefore = fs.readFileSync(path.join(badCertDir, 'rootCA.pem'));
    const badRun = spawnSync(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: badDir,
      env: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: '19084',
        PORT_HTTPS: '19448',
        HOST_IP: '10.99.88.77',
        BEAM_CERT_DIR: badCertDir,
        BEAM_PIN_FILE: path.join(badDir, 'host-pin.json'),
        BEAM_PUBLIC_DOMAIN: domain,
      },
      encoding: 'utf8',
      timeout: 6000,
    });
    const badOut = `${badRun.stderr || ''}${badRun.stdout || ''}`;
    const mismatchOk = badRun.status !== 0 && !badRun.error && badOut.includes('does not cover') &&
      Buffer.compare(badCertBefore, fs.readFileSync(path.join(badCertDir, 'server.crt'))) === 0 &&
      Buffer.compare(badCaBefore, fs.readFileSync(path.join(badCertDir, 'rootCA.pem'))) === 0;
    check(
      'wrong public certificate stops the server without local renewal',
      mismatchOk,
      mismatchOk ? 'server exited and files are unchanged' : `status=${badRun.status}, error=${badRun.error?.message || ''}, out=${badOut.trim().slice(-200)}`,
    );

    // A missing public certificate must not cause a local certificate to be made.
    const missingDir = path.join(dir, 'missing');
    const missingCertDir = path.join(missingDir, 'certs');
    fs.mkdirSync(missingDir, { recursive: true });
    const missingRun = spawnSync(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: missingDir,
      env: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: '19085',
        PORT_HTTPS: '19449',
        HOST_IP: '10.99.88.77',
        BEAM_CERT_DIR: missingCertDir,
        BEAM_PIN_FILE: path.join(missingDir, 'host-pin.json'),
        BEAM_PUBLIC_DOMAIN: domain,
      },
      encoding: 'utf8',
      timeout: 6000,
    });
    const missingOut = `${missingRun.stderr || ''}${missingRun.stdout || ''}`;
    const missingOk = missingRun.status !== 0 && !missingRun.error &&
      /public certificate or key is missing/i.test(missingOut) &&
      !fs.existsSync(path.join(missingCertDir, 'server.crt'));
    check(
      'missing public certificate stops the server without making a local certificate',
      missingOk,
      missingOk ? 'no certificate created' : `status=${missingRun.status}, out=${missingOut.trim().slice(-200)}`,
    );

    // A blank public-domain.txt must be an error, not a fallback that renews the
    // public certificate with a local one.
    const blankDir = path.join(dir, 'blank');
    const blankCertDir = path.join(blankDir, 'certs');
    fs.mkdirSync(blankCertDir, { recursive: true });
    for (const name of ['server.crt', 'server.key', 'rootCA.pem', 'rootCA.key', 'ca.crt']) {
      fs.copyFileSync(path.join(certDir, name), path.join(blankCertDir, name));
    }
    fs.writeFileSync(path.join(blankCertDir, 'public-domain.txt'), '   \n');
    const blankCertBefore = fs.readFileSync(path.join(blankCertDir, 'server.crt'));
    const blankRun = spawnSync(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: blankDir,
      env: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: '19086',
        PORT_HTTPS: '19450',
        HOST_IP: '10.99.88.77',
        BEAM_CERT_DIR: blankCertDir,
        BEAM_PIN_FILE: path.join(blankDir, 'host-pin.json'),
      },
      encoding: 'utf8',
      timeout: 6000,
    });
    const blankOut = `${blankRun.stderr || ''}${blankRun.stdout || ''}`;
    const blankOk = blankRun.status !== 0 && !blankRun.error && /is empty/i.test(blankOut) &&
      Buffer.compare(blankCertBefore, fs.readFileSync(path.join(blankCertDir, 'server.crt'))) === 0;
    check(
      'empty public-domain.txt stops the server instead of renewing a local certificate',
      blankOk,
      blankOk ? 'server exited and the public certificate is unchanged' : `status=${blankRun.status}, error=${blankRun.error?.message || ''}, out=${blankOut.trim().slice(-200)}`,
    );

    // The full chain is required. Trust the test root, but leave out the
    // intermediate: the TLS check must reject the incomplete leaf only.
    const chainDir = path.join(dir, 'incomplete');
    const chainCertDir = path.join(chainDir, 'certs');
    fs.mkdirSync(chainCertDir, { recursive: true });
    fs.writeFileSync(path.join(chainCertDir, 'server.crt'), chain.leafPem);
    fs.writeFileSync(path.join(chainCertDir, 'server.key'), publicKey);
    fs.writeFileSync(path.join(chainCertDir, 'public-domain.txt'), `${domain}\n`);
    const chainCertBefore = fs.readFileSync(path.join(chainCertDir, 'server.crt'));
    const chainRun = spawnSync(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: chainDir,
      env: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: '19087',
        PORT_HTTPS: '19451',
        HOST_IP: '10.99.88.77',
        BEAM_CERT_DIR: chainCertDir,
        BEAM_PIN_FILE: path.join(chainDir, 'host-pin.json'),
        NODE_EXTRA_CA_CERTS: chain.rootFile,
      },
      encoding: 'utf8',
      timeout: 6000,
    });
    const chainOut = `${chainRun.stderr || ''}${chainRun.stdout || ''}`;
    const chainOk = chainRun.status !== 0 && !chainRun.error && /not trusted/i.test(chainOut) &&
      /full public certificate chain/i.test(chainOut) &&
      Buffer.compare(chainCertBefore, fs.readFileSync(path.join(chainCertDir, 'server.crt'))) === 0;
    check(
      'an incomplete public certificate chain stops the server',
      chainOk,
      chainOk ? 'leaf without intermediate was rejected' : `status=${chainRun.status}, error=${chainRun.error?.message || ''}, out=${chainOut.trim().slice(-200)}`,
    );

    // The local certificate script also refuses to replace a public certificate,
    // even when public-domain.txt is empty.
    const guardDir = path.join(dir, 'guard');
    const guardCertDir = path.join(guardDir, 'certs');
    fs.mkdirSync(guardCertDir, { recursive: true });
    fs.writeFileSync(path.join(guardCertDir, 'public-domain.txt'), '');
    const guard = spawnSync('bash', [path.join(ROOT, 'make-cert.sh'), '10.0.0.5'], {
      cwd: ROOT,
      env: { ...baseEnv, CERT_DIR: guardCertDir },
      encoding: 'utf8',
    });
    const guardOk = guard.status !== 0 && /will not replace/.test(guard.stdout || '') &&
      !fs.existsSync(path.join(guardCertDir, 'server.crt'));
    check(
      'make-cert.sh refuses to replace a public certificate',
      guardOk,
      guardOk ? 'local certificate script stopped' : `status=${guard.status}, out=${(guard.stdout || '') + (guard.stderr || '')}`,
    );
  } catch (err) {
    check('public-domain mode checks run', false, err.message);
  } finally {
    if (publicDash) {
      try { publicDash.destroy(); } catch { /* already gone */ }
    }
    if (proc) {
      try { proc.kill(); } catch { /* already gone */ }
    }
    await sleep(250);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

async function checkDomainSettings() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-domain-'));
  const certDir = path.join(dir, 'certs');
  const domain = 'show.example.com';
  const httpPort = 19088;
  const httpsPort = 19452;
  const envHttpPort = 19089;
  const envHttpsPort = 19453;
  const baseEnv = { ...process.env };
  delete baseEnv.BEAM_PUBLIC_DOMAIN;
  let proc = null;
  let envProc = null;
  let dash = null;
  let envDash = null;
  let restartCalls = 0;
  ipcMain.handle('beam:restart-server', () => {
    restartCalls += 1;
    return { ok: true };
  });
  ipcMain.handle('updater:version', () => '0.4.0');
  ipcMain.handle('updater:status', () => null);

  try {
    fs.mkdirSync(certDir, { recursive: true });
    const made = spawnSync('bash', [path.join(ROOT, 'make-cert.sh'), '10.11.12.13'], {
      cwd: ROOT,
      env: { ...baseEnv, CERT_DIR: certDir },
      encoding: 'utf8',
    });
    if (made.status !== 0) throw new Error('make-cert.sh failed: ' + (made.stderr || 'unknown error'));
    const localKey = fs.readFileSync(path.join(certDir, 'server.key'), 'utf8');
    const publicSourceDir = path.join(dir, 'public-source');
    fs.mkdirSync(publicSourceDir);
    const chain = writePublicCert(publicSourceDir, domain, dir);
    const publicCert = fs.readFileSync(path.join(publicSourceDir, 'server.crt'), 'utf8');
    const publicKey = fs.readFileSync(path.join(publicSourceDir, 'server.key'), 'utf8');

    const wsDir = path.join(dir, 'ws-guard');
    fs.mkdirSync(wsDir, { recursive: true });
    const ws = spawnSync('bash', [path.join(ROOT, 'make-cert.sh'), '10.0.0.5'], {
      cwd: ROOT,
      env: { ...baseEnv, CERT_DIR: wsDir, BEAM_PUBLIC_DOMAIN: '   ' },
      encoding: 'utf8',
    });
    const wsOk = ws.status === 0 && fs.existsSync(path.join(wsDir, 'server.crt'));
    check(
      'make-cert.sh ignores a whitespace-only BEAM_PUBLIC_DOMAIN',
      wsOk,
      wsOk ? 'local certificate made' : `status=${ws.status}, out=${(ws.stdout || '') + (ws.stderr || '')}`,
    );

    const start = (port, httpsPortValue, extraEnv = {}) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
        cwd: dir,
        env: {
          ...baseEnv,
          ELECTRON_RUN_AS_NODE: '1',
          PORT_HTTP: String(port),
          PORT_HTTPS: String(httpsPortValue),
          HOST_IP: '10.99.88.77',
          BEAM_CERT_DIR: certDir,
          BEAM_PIN_FILE: path.join(dir, 'host-pin.json'),
          NODE_EXTRA_CA_CERTS: chain.rootFile,
          ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let log = '';
      child.stdout.on('data', (d) => { log += d; });
      child.stderr.on('data', (d) => { log += d; });
      return { child, log: () => log };
    };
    const waitInfo = (port) => waitFor(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/info`, { cache: 'no-store' });
        return res.ok ? await res.json() : false;
      } catch {
        return false;
      }
    }, 15000, 200);
    const call = async (port, pathname, body, headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, body === undefined
        ? { headers, cache: 'no-store' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      let data = null;
      try { data = await res.json(); } catch { /* no body */ }
      return { status: res.status, data };
    };
    const rawGet = (port, pathname, headers) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(body); } catch { /* no body */ }
          resolve({ status: res.statusCode, data });
        });
      });
      req.on('error', reject);
      req.end();
    });
    const stop = async (child) => {
      if (!child) return;
      try { child.kill(); } catch { /* already gone */ }
      await sleep(250);
    };
    const waitDash = (win) => waitFor(async () => {
      const data = await page(win, `({ ready: !document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live', hasBtn: Boolean(document.getElementById('settings-button')) })`);
      return data.ready && data.hasBtn ? data : false;
    }, 8000, 150);
    const openDialog = async (win) => {
      await page(win, `document.getElementById('settings-button').click(); true`);
      return waitFor(async () => {
        const data = await page(win, `(() => ({
          open: document.getElementById('settings-dialog').open,
          current: document.getElementById('domain-current').textContent,
          value: document.getElementById('domain-name').value,
          nameDisabled: document.getElementById('domain-name').disabled,
          saveDisabled: document.getElementById('save-domain').disabled,
          localHidden: document.getElementById('use-local-domain').hidden,
          certType: document.getElementById('domain-cert').type,
          keyType: document.getElementById('domain-key').type,
        }))()`);
        return data.open && data.current && data.current !== 'Loading...' ? data : false;
      }, 5000, 150);
    };
    const readStatus = (win) => page(win, `({ open: document.getElementById('settings-dialog').open, status: document.getElementById('domain-status').textContent, hidden: document.getElementById('domain-status').hidden })`);

    // Start in local mode.
    let run = start(httpPort, httpsPort);
    proc = run.child;
    const localInfo = await waitInfo(httpPort);
    if (!localInfo) throw new Error('local settings server did not start: ' + run.log().trim().slice(-300));
    const localDomainInfo = await call(httpPort, '/api/domain');
    const localGetOk = localDomainInfo.status === 200 && localDomainInfo.data?.mode === 'local' &&
      localDomainInfo.data?.domain === '' && localDomainInfo.data?.local === true &&
      localDomainInfo.data?.managedByEnv === false && localDomainInfo.data?.certPresent === true &&
      localDomainInfo.data?.keyPresent === true;
    check(
      'domain settings API reports local mode and can be edited on the laptop',
      localGetOk,
      localGetOk ? 'local mode' : JSON.stringify(localDomainInfo),
    );

    // Validation and safety checks must not change the local files.
    const certPath = path.join(certDir, 'server.crt');
    const keyPath = path.join(certDir, 'server.key');
    const domainPath = path.join(certDir, 'public-domain.txt');
    const beforeCert = fs.readFileSync(certPath);
    const beforeKey = fs.readFileSync(keyPath);
    const badDomain = await call(httpPort, '/api/domain', { mode: 'public', domain: 'localhost', cert: publicCert, key: publicKey });
    const badName = await call(httpPort, '/api/domain', { mode: 'public', domain, cert: publicCert, key: localKey });
    const badChain = await call(httpPort, '/api/domain', { mode: 'public', domain, cert: chain.leafPem, key: publicKey });
    const badOrigin = await call(httpPort, '/api/domain', { mode: 'public', domain, cert: publicCert, key: publicKey }, { Origin: 'https://evil.example' });
    const unchanged = Buffer.compare(beforeCert, fs.readFileSync(certPath)) === 0 &&
      Buffer.compare(beforeKey, fs.readFileSync(keyPath)) === 0 && !fs.existsSync(domainPath);
    const validationOk = badDomain.status === 400 && /public domain name/i.test(badDomain.data?.error || '') &&
      badName.status === 400 && /does not match/i.test(badName.data?.error || '') &&
      badChain.status === 400 && /not trusted/i.test(badChain.data?.error || '') &&
      badOrigin.status === 403 && unchanged;
    check(
      'domain settings reject a bad domain, wrong key, incomplete chain and other origins without changing files',
      validationOk,
      validationOk ? 'all rejected' : JSON.stringify({ badDomain, badName, badChain, badOrigin, unchanged }),
    );
    const badHost = await rawGet(httpPort, '/api/domain', { Host: 'evil.example' });
    const tooBig = await call(httpPort, '/api/domain', { mode: 'public', domain, cert: 'x'.repeat(300 * 1024), key: publicKey });
    const guardOk = badHost.status === 200 && badHost.data?.local === false &&
      tooBig.status === 413 && /too large/i.test(tooBig.data?.error || '');
    check(
      'domain settings reject a non-local host and an oversized file',
      guardOk,
      guardOk ? 'guards work' : JSON.stringify({ badHost, tooBig }),
    );

    // Local-mode dialog in the app window, with the real preload bridge.
    dash = newAppWindow(`http://127.0.0.1:${httpPort}/console`);
    if (!(await waitDash(dash))) throw new Error('local settings dashboard did not start');
    const localDialog = await openDialog(dash);
    const localDialogOk = Boolean(localDialog) && /local certificate/i.test(localDialog.current) &&
      localDialog.value === '' && localDialog.localHidden === true && localDialog.saveDisabled === false &&
      localDialog.certType === 'file' && localDialog.keyType === 'file';
    check(
      'Settings dialog shows local mode with domain and certificate file fields',
      localDialogOk,
      localDialogOk ? 'local dialog ready' : JSON.stringify(localDialog),
    );

    // A bad domain from the UI shows the server error and keeps the dialog open.
    await page(dash, `(() => {
      const certText = ${JSON.stringify(publicCert)};
      const keyText = ${JSON.stringify(publicKey)};
      const certDt = new DataTransfer();
      certDt.items.add(new File([certText], 'fullchain.pem', { type: 'application/x-pem-file' }));
      const certInput = document.getElementById('domain-cert');
      certInput.files = certDt.files;
      certInput.dispatchEvent(new Event('change', { bubbles: true }));
      const keyDt = new DataTransfer();
      keyDt.items.add(new File([keyText], 'privkey.pem', { type: 'application/x-pem-file' }));
      const keyInput = document.getElementById('domain-key');
      keyInput.files = keyDt.files;
      keyInput.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('domain-name').value = 'localhost';
      document.getElementById('domain-form').requestSubmit();
      return true;
    })()`);
    const uiError = await waitFor(async () => {
      const data = await readStatus(dash);
      return data.open && !data.hidden && /public domain name/i.test(data.status) ? data : false;
    }, 5000, 150);
    check('Settings dialog shows a validation error and stays open', Boolean(uiError), uiError?.status || 'no error shown');

    // Save a valid public domain and files through the app window. The real
    // preload bridge calls the test IPC handler, which stands in for the app
    // restart and reload.
    await page(dash, `(() => {
      document.getElementById('domain-name').value = ${JSON.stringify(domain)};
      document.getElementById('domain-form').requestSubmit();
      return true;
    })()`);
    const uiSaved = await waitFor(async () => {
      const data = await readStatus(dash);
      return data.open && !data.hidden && /Restarting the server/i.test(data.status) ? data : false;
    }, 8000, 150);
    const savedDomain = fs.existsSync(domainPath) ? fs.readFileSync(domainPath, 'utf8').trim() : '';
    const savedCert = fs.existsSync(certPath) ? fs.readFileSync(certPath, 'utf8').trim() : '';
    const savedKey = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8').trim() : '';
    const filesSaved = savedDomain === domain && savedCert === publicCert.trim() && savedKey === publicKey.trim() && restartCalls === 1;
    check(
      'Settings dialog saves a public domain and certificate files, then restarts through the app bridge',
      Boolean(uiSaved) && filesSaved,
      uiSaved ? `${uiSaved.status} (restart calls: ${restartCalls})` : `files saved: ${filesSaved}, restart calls: ${restartCalls}`,
    );
    dash.destroy();
    dash = null;
    await stop(proc);
    proc = null;

    // Restart in public mode: the saved domain and certificate are used.
    run = start(httpPort, httpsPort);
    proc = run.child;
    const publicInfo = await waitInfo(httpPort);
    const expectedJoin = `https://${domain}:${httpsPort}/join`;
    const publicInfoOk = Boolean(publicInfo) && publicInfo.publicDomain === domain &&
      publicInfo.joinUrl === expectedJoin && publicInfo.setupUrl === expectedJoin;
    check(
      'saved domain settings start the server in public-domain mode',
      publicInfoOk,
      publicInfoOk ? expectedJoin : `info=${JSON.stringify(publicInfo)} log=${run.log().trim().slice(-200)}`,
    );
    const publicDomainInfo = await call(httpPort, '/api/domain');
    const publicGetOk = publicDomainInfo.status === 200 && publicDomainInfo.data?.mode === 'public' &&
      publicDomainInfo.data?.domain === domain && publicDomainInfo.data?.local === true &&
      publicDomainInfo.data?.managedByEnv === false;
    check(
      'domain settings API reports the saved public domain',
      publicGetOk,
      publicGetOk ? domain : JSON.stringify(publicDomainInfo),
    );

    // Public-mode dialog.
    dash = newWindow(`http://127.0.0.1:${httpPort}/console`, { backgroundThrottling: false });
    if (!(await waitDash(dash))) throw new Error('public settings dashboard did not start');
    const publicDialog = await openDialog(dash);
    const publicDialogOk = Boolean(publicDialog) && publicDialog.current.includes(domain) &&
      publicDialog.value === domain && publicDialog.localHidden === false && publicDialog.saveDisabled === false;
    check(
      'Settings dialog shows the public domain and the local-certificate button',
      publicDialogOk,
      publicDialogOk ? publicDialog.current : JSON.stringify(publicDialog),
    );

    // Switch back to the local certificate through the UI.
    await page(dash, `document.getElementById('use-local-domain').click(); true`);
    const localSaved = await waitFor(async () => {
      const data = await readStatus(dash);
      return data.open && !data.hidden && /restart the server/i.test(data.status) ? data : false;
    }, 8000, 150);
    const domainFileGone = !fs.existsSync(domainPath);
    check(
      'Use local certificate removes the public-domain setting',
      Boolean(localSaved) && domainFileGone,
      localSaved ? localSaved.status : `public-domain.txt gone: ${domainFileGone}`,
    );
    dash.destroy();
    dash = null;
    await stop(proc);
    proc = null;

    // Restart in local mode: the server makes a local leaf again.
    run = start(httpPort, httpsPort);
    proc = run.child;
    const backLocalInfo = await waitInfo(httpPort);
    const backLocalCert = new X509Certificate(fs.readFileSync(certPath));
    const backLocalOk = Boolean(backLocalInfo) && backLocalInfo.publicDomain === '' &&
      Boolean(backLocalCert.checkIP('10.99.88.77')) && Boolean(backLocalCert.checkIP('127.0.0.1')) &&
      Boolean(backLocalCert.checkHost('localhost'));
    check(
      'Use local certificate starts the server in local mode again',
      backLocalOk,
      backLocalOk ? String(backLocalCert.subjectAltName || 'local certificate') : `info=${JSON.stringify(backLocalInfo)} log=${run.log().trim().slice(-200)}`,
    );
    await stop(proc);
    proc = null;

    // Environment override: the UI and API must not change the domain.
    const envCertDir = path.join(dir, 'env-certs');
    fs.mkdirSync(envCertDir, { recursive: true });
    fs.copyFileSync(path.join(publicSourceDir, 'server.crt'), path.join(envCertDir, 'server.crt'));
    fs.copyFileSync(path.join(publicSourceDir, 'server.key'), path.join(envCertDir, 'server.key'));
    envProc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: dir,
      env: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: String(envHttpPort),
        PORT_HTTPS: String(envHttpsPort),
        HOST_IP: '10.99.88.77',
        BEAM_CERT_DIR: envCertDir,
        BEAM_PIN_FILE: path.join(dir, 'host-pin.json'),
        BEAM_PUBLIC_DOMAIN: domain,
        NODE_EXTRA_CA_CERTS: chain.rootFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let envLog = '';
    envProc.stdout.on('data', (d) => { envLog += d; });
    envProc.stderr.on('data', (d) => { envLog += d; });
    const envInfo = await waitInfo(envHttpPort);
    if (!envInfo) throw new Error('env settings server did not start: ' + envLog.trim().slice(-300));
    const envGet = await call(envHttpPort, '/api/domain');
    const envPost = await call(envHttpPort, '/api/domain', { mode: 'local' });
    const envOk = envGet.status === 200 && envGet.data?.managedByEnv === true &&
      envGet.data?.mode === 'public' && envGet.data?.domain === domain &&
      envPost.status === 409 && /BEAM_PUBLIC_DOMAIN/.test(envPost.data?.error || '') &&
      !fs.existsSync(path.join(envCertDir, 'public-domain.txt'));
    check(
      'BEAM_PUBLIC_DOMAIN locks the domain settings and blocks changes',
      envOk,
      envOk ? 'locked by environment variable' : JSON.stringify({ envGet, envPost }),
    );

    envDash = newWindow(`http://127.0.0.1:${envHttpPort}/console`, { backgroundThrottling: false });
    if (!(await waitDash(envDash))) throw new Error('env settings dashboard did not start');
    const envDialog = await openDialog(envDash);
    const envDialogOk = Boolean(envDialog) && /BEAM_PUBLIC_DOMAIN/.test(envDialog.current) &&
      envDialog.nameDisabled === true && envDialog.saveDisabled === true && envDialog.localHidden === true;
    check(
      'Settings dialog is read-only when BEAM_PUBLIC_DOMAIN is set',
      envDialogOk,
      envDialogOk ? 'read-only' : JSON.stringify(envDialog),
    );
  } catch (err) {
    check('domain settings checks run', false, err.message);
  } finally {
    ipcMain.removeHandler('beam:restart-server');
    ipcMain.removeHandler('updater:version');
    ipcMain.removeHandler('updater:status');
    if (dash) { try { dash.destroy(); } catch { /* already gone */ } }
    if (envDash) { try { envDash.destroy(); } catch { /* already gone */ } }
    if (proc) { try { proc.kill(); } catch { /* already gone */ } }
    if (envProc) { try { envProc.kill(); } catch { /* already gone */ } }
    await sleep(250);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

async function checkServerRestart() {
  let stopped = 0;
  let ensured = 0;
  let reloaded = 0;
  let up = true;
  const external = await restartServer({
    hasServer: false,
    stopServer: async () => { stopped += 1; },
    serverIsUp: async () => true,
    ensureServer: async () => { ensured += 1; return true; },
    reload: () => { reloaded += 1; },
  });
  check(
    'server restart leaves an external server alone',
    external.ok === false && external.external === true && stopped === 0 && ensured === 0 && reloaded === 0,
    JSON.stringify(external),
  );

  const success = await restartServer({
    hasServer: true,
    stopServer: async () => { stopped += 1; up = false; },
    serverIsUp: async () => up,
    ensureServer: async () => { ensured += 1; return true; },
    reload: () => { reloaded += 1; },
    wait: async () => {},
    timeout: 50,
  });
  check(
    'server restart stops the old server, starts a new one and reloads the window',
    success.ok === true && stopped === 1 && ensured === 1 && reloaded === 1,
    JSON.stringify({ success, stopped, ensured, reloaded }),
  );

  let ensureCalls = 0;
  let reloadCalls = 0;
  const stuck = await restartServer({
    hasServer: true,
    stopServer: async () => {},
    serverIsUp: async () => true,
    ensureServer: async () => { ensureCalls += 1; return true; },
    reload: () => { reloadCalls += 1; },
    wait: async () => {},
    timeout: 20,
  });
  check(
    'server restart stops when the old server does not stop',
    stuck.ok === false && stuck.error === 'The old server did not stop.' && ensureCalls === 0 && reloadCalls === 0,
    JSON.stringify(stuck),
  );

  const failed = await restartServer({
    hasServer: true,
    stopServer: async () => {},
    serverIsUp: async () => false,
    ensureServer: async () => false,
    reload: () => { reloadCalls += 1; },
    wait: async () => {},
    timeout: 20,
  });
  check(
    'server restart reports when the new server does not start',
    failed.ok === false && failed.error === 'The server did not start.' && reloadCalls === 0,
    JSON.stringify(failed),
  );
}

function childServerPids(parentPid) {
  const out = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' });
  const pids = [];
  for (const line of String(out.stdout || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (match && Number(match[2]) === parentPid && match[3].includes('server.mjs')) pids.push(Number(match[1]));
  }
  return pids;
}

async function checkSavedStateAndShutdown() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-saved-'));
  const certDir = path.join(dir, 'certs');
  const httpPort = 19180;
  const httpsPort = 19543;
  const base = `http://127.0.0.1:${httpPort}`;
  let proc = null;
  let log = '';
  let streamReq = null;

  const post = async (pathname, body) => {
    const res = await fetch(base + pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* no body */ }
    return { status: res.status, data };
  };

  const start = async () => {
    log = '';
    proc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: dir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PORT_HTTP: String(httpPort),
        PORT_HTTPS: String(httpsPort),
        HOST_IP: '127.0.0.1',
        BEAM_CERT_DIR: certDir,
        BEAM_PIN_FILE: path.join(dir, 'host-pin.json'),
        BEAM_STATE_FILE: '',
        BEAM_QUIZ_RESULTS_FILE: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => { log += d; });
    proc.stderr.on('data', (d) => { log += d; });
    const up = await waitFor(async () => {
      try { return (await fetch(`${base}/api/info`)).ok; } catch { return false; }
    }, 15000, 200);
    if (!up) throw new Error('saved-state server did not start: ' + log.slice(-300));
  };

  const stop = () => new Promise((resolve) => {
    const child = proc;
    proc = null;
    if (!child) { resolve({ code: null, signal: null }); return; }
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    child.once('exit', (code, signal) => finish({ code, signal }));
    try { child.kill('SIGTERM'); } catch { finish({ code: null, signal: null }); return; }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 5000).unref?.();
  });

  try {
    copyCerts(certDir);
    await start();

    await post('/api/pattern', { pattern: 'alternate' });
    await post('/api/color', { color: 'red' });
    await post('/api/quality', { quality: 'medium' });
    await post('/api/lightmode', { mode: 'screen' });
    await post('/api/video', { video: 'on' });
    await post('/api/teams/config', { count: 3, names: ['Red Team', 'Blue Team', 'Green Team'] });
    const questions = [
      { text: 'What colour is the sky?', options: ['Green', 'Blue'], correct: 1 },
      { text: 'Two plus two?', options: ['3', '4', '5'], correct: 1 },
    ];
    await post('/api/quiz', { op: 'save', questions });

    // Stop with an open console stream and check for a clean, fast exit.
    let streamOpen = false;
    let streamClosed = false;
    streamReq = http.get(`${base}/api/events?console=1`, (res) => {
      streamOpen = res.statusCode === 200;
      res.resume();
      res.on('end', () => { streamClosed = true; });
      res.on('close', () => { streamClosed = true; });
    });
    streamReq.on('error', () => { streamClosed = true; });
    const opened = await waitFor(() => streamOpen, 4000, 100);
    const stateFile = path.join(certDir, 'show-state.json');
    const stateSaved = fs.existsSync(stateFile);
    const stoppedAt = Date.now();
    const exit = await stop();
    const stopMs = Date.now() - stoppedAt;
    if (!streamClosed) await waitFor(() => streamClosed, 1000, 50);
    const termOk = Boolean(opened) && stateSaved && exit.code === 0 && exit.signal === null &&
      streamClosed && stopMs < 1900 && log.includes('Lifepoint Beam is stopping (SIGTERM).');
    check(
      'SIGTERM stops the server cleanly, closes open streams and saves show state',
      termOk,
      termOk ? `${stopMs} ms, exit 0` : JSON.stringify({ opened, stateSaved, exit, stopMs, streamClosed, log: log.slice(-200) }),
    );

    // Start again in the same cert folder. Settings, team names and quiz questions load back.
    await start();
    const info = await (await fetch(`${base}/api/info`)).json();
    const quiz = await post('/api/quiz', { op: 'start' });
    const loaded = quiz.data?.quiz?.questions || [];
    const loadedOk = info.settings?.pattern === 'alternate' &&
      info.settings?.color === 'red' && info.settings?.quality === 'medium' &&
      info.settings?.lightMode === 'screen' && info.settings?.video === 'on' &&
      info.teams?.count === 3 &&
      JSON.stringify(info.teams?.names) === JSON.stringify(['Red Team', 'Blue Team', 'Green Team']) &&
      loaded.length === 2 &&
      loaded[0]?.text === questions[0].text && loaded[0]?.correct === 1 &&
      loaded[1]?.text === questions[1].text && loaded[1]?.correct === 1;
    check(
      'saved settings, team names and quiz questions load after a server restart',
      loadedOk,
      loadedOk ? 'settings, 3 team names, 2 questions' : JSON.stringify({ info, loaded }),
    );

    // Answer both questions and open the scoreboard; results go to quiz-results.json.
    await post('/api/report', { id: 'saved-state-phone', caps: { video: 'off' } });
    await post('/api/quiz/answer', { id: 'saved-state-phone', questionId: loaded[0]?.id, option: 1 });
    await post('/api/quiz', { op: 'next' });
    await post('/api/quiz/answer', { id: 'saved-state-phone', questionId: loaded[1]?.id, option: 1 });
    const scores = await post('/api/quiz', { op: 'next' });
    let results = null;
    try {
      results = JSON.parse(fs.readFileSync(path.join(certDir, 'quiz-results.json'), 'utf8'));
    } catch { /* file was not written */ }
    const resultsOk = scores.data?.quiz?.phase === 'scores' &&
      Array.isArray(results?.questions) && results.questions.length === 2 &&
      results.questions[0]?.text === questions[0].text &&
      Array.isArray(results?.scores) && results.scores.length === 1 && results.scores[0]?.score === 2 &&
      typeof results?.savedAt === 'string' && results.savedAt.length > 0;
    check(
      'quiz results are written to quiz-results.json when the scoreboard opens',
      resultsOk,
      resultsOk ? `2 questions, score ${results.scores[0].score}` : JSON.stringify({ phase: scores.data?.quiz?.phase, results }),
    );
  } catch (err) {
    check('saving and shutdown checks run', false, err.message);
  } finally {
    try { streamReq?.destroy(); } catch { /* already closed */ }
    if (proc) await stop();
    await sleep(150);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

async function checkDesktopServerRestart() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-app-restart-'));
  const certDir = path.join(dir, 'certs');
  const httpPort = 19181;
  const httpsPort = 19544;
  const base = `http://127.0.0.1:${httpPort}`;
  let appProc = null;
  let appLog = '';
  let firstPid = 0;
  let secondPid = 0;

  try {
    copyCerts(certDir);
    const env = {
      ...process.env,
      PORT_HTTP: String(httpPort),
      PORT_HTTPS: String(httpsPort),
      HOST_IP: '127.0.0.1',
      BEAM_CERT_DIR: certDir,
      BEAM_PIN_FILE: path.join(dir, 'host-pin.json'),
      BEAM_STATE_FILE: '',
      BEAM_QUIZ_RESULTS_FILE: '',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    // The merged app is a launcher: start it hidden, then open Beam from the
    // home page the way a user does.
    const runner = path.join(dir, 'launcher-runner.cjs');
    const appDir = path.join(ROOT, '..');
    fs.writeFileSync(runner, [
      `const { app, BrowserWindow } = require('electron');`,
      `require(${JSON.stringify(path.join(appDir, 'main.js'))});`,
      `app.whenReady().then(async () => {`,
      `  let home = null;`,
      `  for (let i = 0; i < 50 && !home; i += 1) {`,
      `    home = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('home.html'));`,
      `    if (!home) await new Promise((r) => setTimeout(r, 200));`,
      `  }`,
      `  if (!home) { console.error('no home window'); app.exit(1); return; }`,
      `  for (let i = 0; i < 50; i += 1) {`,
      `    try {`,
      `      const r = await home.webContents.executeJavaScript('window.launcher.openBeam()', true);`,
      `      if (r && r.ok) { console.log('beam is open'); return; }`,
      `    } catch { /* page bridge not ready yet */ }`,
      `    await new Promise((r) => setTimeout(r, 200));`,
      `  }`,
      `  console.error('Beam did not open');`,
      `  app.exit(1);`,
      `});`,
    ].join('\n'));
    fs.mkdirSync(path.join(dir, 'profile'), { recursive: true });
    appProc = spawn(process.execPath, [runner, '--hidden', `--user-data-dir=${path.join(dir, 'profile')}`], {
      cwd: dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    appProc.stdout.on('data', (d) => { appLog += d; });
    appProc.stderr.on('data', (d) => { appLog += d; });

    const up = await waitFor(async () => {
      try { return (await fetch(`${base}/api/info`)).ok; } catch { return false; }
    }, 25000, 250);
    if (!up) throw new Error('desktop app server did not start: ' + appLog.slice(-300));

    const found = await waitFor(() => {
      const pids = childServerPids(appProc.pid);
      if (pids.length) { firstPid = pids[0]; return true; }
      return false;
    }, 5000, 100);
    if (!found) throw new Error('desktop app server process not found');
    // The app restarts only a server that it has seen working, so let it finish opening Beam.
    if (!await waitFor(() => appLog.includes('beam is open'), 10000, 100)) throw new Error('Beam did not open');

    // Stop the server child without telling the app.
    process.kill(firstPid, 'SIGKILL');

    const restarted = await waitFor(async () => {
      if (appProc.exitCode !== null) return false;
      const pids = childServerPids(appProc.pid).filter((pid) => pid !== firstPid);
      if (!pids.length) return false;
      try {
        const res = await fetch(`${base}/api/info`);
        if (!res.ok) return false;
        secondPid = pids[0];
        return true;
      } catch {
        return false;
      }
    }, 15000, 250);

    const restartOk = Boolean(restarted) && appProc.exitCode === null &&
      secondPid !== 0 && secondPid !== firstPid &&
      appLog.includes('[beam] restarting server in 1000 ms');
    check(
      'desktop app starts the server again after the server stops',
      restartOk,
      restartOk ? `server pid ${firstPid} to ${secondPid}` : JSON.stringify({ restarted, appRunning: appProc.exitCode === null, firstPid, secondPid, log: appLog.slice(-400) }),
    );
  } catch (err) {
    check('desktop app server restart check runs', false, err.message);
  } finally {
    const pids = appProc ? childServerPids(appProc.pid) : [];
    if (appProc && appProc.exitCode === null && appProc.signalCode === null) {
      try { appProc.kill('SIGTERM'); } catch { /* already gone */ }
      await Promise.race([
        new Promise((resolve) => appProc.once('exit', resolve)),
        sleep(2000),
      ]);
      if (appProc.exitCode === null && appProc.signalCode === null) {
        try { appProc.kill('SIGKILL'); } catch { /* already gone */ }
        await sleep(300);
      }
    }
    const remaining = [...new Set([firstPid, secondPid, ...pids].filter(Boolean))];
    for (const pid of remaining) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
    const gone = await waitFor(() => remaining.every((pid) => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }), 2000, 100);
    if (!gone) {
      for (const pid of remaining) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    await sleep(150);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

async function checkUpdaterModule() {
  const statuses = [];
  const handlers = new Map();
  const scheduled = [];
  const repeated = [];
  const autoUpdater = new EventEmitter();
  autoUpdater.autoInstallOnAppQuit = false;
  let checks = 0;
  let installs = 0;
  autoUpdater.checkForUpdates = () => { checks += 1; return Promise.resolve(); };
  autoUpdater.quitAndInstall = () => { installs += 1; };
  setupUpdater({
    app: { isPackaged: true, getVersion: () => '0.4.0' },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    autoUpdater,
    sendStatus: (status) => statuses.push(status),
    isAllowed: (event) => event.allowed !== false,
    schedule: (fn, ms) => scheduled.push({ fn, ms }),
    repeat: (fn, ms) => repeated.push({ fn, ms }),
  });
  const allow = { allowed: true };
  const deny = { allowed: false };
  const checkResult = handlers.get('updater:check')(allow);
  const deniedCheck = handlers.get('updater:check')(deny);
  const deniedInstall = handlers.get('updater:install')(deny);
  const installResult = handlers.get('updater:install')(allow);
  const version = handlers.get('updater:version')();
  const initialStatus = handlers.get('updater:status')();
  const timersOk = scheduled.length === 1 && scheduled[0].ms === CHECK_DELAY_MS &&
    repeated.length === 1 && repeated[0].ms === CHECK_INTERVAL_MS;
  if (scheduled[0]) scheduled[0].fn();
  if (repeated[0]) repeated[0].fn();
  autoUpdater.emit('checking-for-update');
  autoUpdater.emit('update-available', { version: '0.4.1' });
  autoUpdater.emit('download-progress', { percent: 42.6 });
  autoUpdater.emit('update-not-available');
  autoUpdater.emit('update-downloaded', { version: '0.4.1' });
  autoUpdater.emit('error', new Error('offline'));
  const wantStatuses = [
    { state: 'checking' },
    { state: 'downloading', version: '0.4.1' },
    { state: 'downloading', percent: 43 },
    { state: 'current' },
    { state: 'ready', version: '0.4.1' },
    { state: 'error', message: 'offline' },
  ];
  const cachedStatus = handlers.get('updater:status')();
  const wiringOk = autoUpdater.autoInstallOnAppQuit === true &&
    version === '0.4.0' && initialStatus === null &&
    JSON.stringify(cachedStatus) === JSON.stringify(wantStatuses[wantStatuses.length - 1]) &&
    checkResult?.ok === true && installResult?.ok === true &&
    deniedCheck?.ok === false && deniedCheck?.error === 'Not allowed' &&
    deniedInstall?.ok === false && checks === 3 && installs === 1 && timersOk &&
    JSON.stringify(statuses) === JSON.stringify(wantStatuses);
  check(
    'updater checks GitHub releases on start and every four hours, caches status, and guards restart',
    wiringOk,
    wiringOk ? 'wiring and events match' : JSON.stringify({ checks, installs, timersOk, initialStatus, cachedStatus, deniedCheck, deniedInstall, statuses }),
  );

  const devStatuses = [];
  const devHandlers = new Map();
  let devChecks = 0;
  let devTimers = 0;
  const devUpdater = new EventEmitter();
  devUpdater.checkForUpdates = () => { devChecks += 1; return Promise.resolve(); };
  devUpdater.quitAndInstall = () => {};
  setupUpdater({
    app: { isPackaged: false, getVersion: () => '0.4.0' },
    ipcMain: { handle: (name, fn) => devHandlers.set(name, fn) },
    autoUpdater: devUpdater,
    sendStatus: (status) => devStatuses.push(status),
    schedule: () => { devTimers += 1; },
    repeat: () => { devTimers += 1; },
  });
  const devResult = devHandlers.get('updater:check')({ allowed: true });
  const devStatus = devHandlers.get('updater:status')();
  const devOk = devResult?.ok === true && devChecks === 0 && devTimers === 0 &&
    JSON.stringify(devStatuses) === JSON.stringify([{ state: 'dev' }]) &&
    JSON.stringify(devStatus) === JSON.stringify({ state: 'dev' });
  check(
    'updater check in a source copy reports that updates need the installed app',
    devOk,
    devOk ? 'dev mode only' : JSON.stringify({ devResult, devChecks, devTimers, devStatuses }),
  );
}

function checkReleaseConfig() {
  const appDir = path.join(ROOT, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  const workflow = fs.readFileSync(path.join(appDir, '.github', 'workflows', 'build.yml'), 'utf8');
  const stepText = run => {
    const at = workflow.indexOf('        run: ' + run + '\n');
    if (at === -1) return '';
    const next = workflow.indexOf('\n      - ', at);
    return workflow.slice(at, next === -1 ? undefined : next);
  };
  const appleSecrets = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
  const buildSteps = [stepText('pnpm run release:mac'), stepText('pnpm run build:mac')];
  const signingMapped = buildSteps.every(step =>
    appleSecrets.every(name => step.includes(name + ': ${{ secrets.' + name + ' }}')) &&
    !step.includes('CSC_LINK'));
  const keychainReady = workflow.includes('security import') &&
    workflow.includes('security set-key-partition-list') &&
    workflow.includes('CSC_LINK: ${{ secrets.CSC_LINK }}') &&
    workflow.includes('CSC_KEY_PASSWORD: ${{ secrets.CSC_KEY_PASSWORD }}') &&
    workflow.includes('CSC_KEYCHAIN=$KEYCHAIN');
  const files = pkg.build?.files || [];
  const ok = pkg.build?.publish?.provider === 'github' &&
    pkg.build?.publish?.owner === 'iamanthonyterry' && pkg.build?.publish?.repo === 'screen-display' &&
    pkg.build?.mac?.target?.includes('dmg') && pkg.build?.mac?.target?.includes('zip') &&
    pkg.build?.mac?.artifactName === 'ScreenDisplay-${version}-mac.${ext}' &&
    pkg.build?.nsis?.artifactName === 'ScreenDisplay-Setup-${version}.exe' &&
    files.includes('beam/**') && files.includes('next/**') && files.includes('remote.html') && files.includes('remote-server.js') &&
    pkg.build?.afterPack === 'scripts/after-pack.cjs' &&
    Boolean(pkg.build?.mac?.extendInfo?.NSLocalNetworkUsageDescription) &&
    Boolean(pkg.dependencies?.['electron-updater']) && Boolean(pkg.dependencies?.sharp) && Boolean(pkg.dependencies?.qrcode) &&
    pkg.main === 'next/main.js' && pkg.scripts?.['release:mac']?.startsWith('pnpm run ndi && pnpm run next:build') && pkg.scripts?.['release:mac']?.includes('--publish always') &&
    pkg.scripts?.['build:mac']?.includes('dmg zip --universal') &&
    pkg.scripts?.['release:win']?.includes('--publish always') &&
    /tags:\s*\[['"]v\*['"]\]/.test(workflow) && /workflow_dispatch/.test(workflow) &&
    workflow.includes('pnpm run release:mac') && workflow.includes('pnpm run build:mac') &&
    workflow.includes('pnpm run release:win') && workflow.includes('pnpm run build:win') &&
    workflow.includes('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}') &&
    signingMapped && keychainReady &&
    workflow.includes('macos-latest') && workflow.includes('windows-latest');
  check('release config publishes public GitHub releases from version tags for Mac and Windows', ok);
}

async function checkUpdaterSettings() {
  let checkCalls = 0;
  let installCalls = 0;
  let sender = null;
  let currentStatus = null;
  ipcMain.handle('updater:version', () => '0.4.0');
  ipcMain.handle('updater:status', () => currentStatus);
  ipcMain.handle('updater:check', (event) => {
    checkCalls += 1;
    sender = event.sender;
    return { ok: true };
  });
  ipcMain.handle('updater:install', () => {
    installCalls += 1;
    return { ok: true };
  });
  const sendStatus = (status) => {
    currentStatus = status;
    sender.send('updater:status', status);
  };
  let appWin = null;
  let browserWin = null;
  try {
    appWin = newAppWindow(`${HTTP}/console`);
    const ready = await waitFor(() => page(appWin, `!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'`), 8000);
    if (!ready) throw new Error('updater dashboard did not start');
    await page(appWin, `document.getElementById('settings-button').click(); true`);
    const initial = await waitFor(() => page(appWin, `(() => {
      const dlg = document.getElementById('settings-dialog');
      const status = document.getElementById('update-status');
      const btn = document.getElementById('update-button');
      const row = document.getElementById('update-row');
      return dlg.open && status.textContent === 'Version 0.4.0' ? {
        status: status.textContent,
        button: btn.textContent,
        buttonHidden: btn.hidden || row.hidden,
        inDialog: dlg.contains(status) && dlg.contains(btn),
        disabled: btn.disabled,
      } : false;
    })()`), 4000);
    check(
      'Settings dialog shows the app version and a Check for updates button in the app',
      Boolean(initial) && initial.inDialog && !initial.buttonHidden && initial.button === 'Check for updates' && !initial.disabled,
      JSON.stringify(initial),
    );
    await page(appWin, `document.getElementById('update-button').click(); true`);
    const checked = await waitFor(() => checkCalls === 1, 2000);
    const checkingView = await waitFor(() => page(appWin, `document.getElementById('update-status').textContent === 'Version 0.4.0 — Checking for updates…'`), 2000);
    sendStatus({ state: 'downloading', version: '0.4.1' });
    const downloading = await waitFor(() => page(appWin, `document.getElementById('update-status').textContent === 'Version 0.4.0 — Downloading update…'`), 2000);
    sendStatus({ state: 'downloading', percent: 42 });
    const progress = await waitFor(() => page(appWin, `document.getElementById('update-status').textContent === 'Version 0.4.0 — Downloading update 42%'`), 2000);
    sendStatus({ state: 'current' });
    const current = await waitFor(() => page(appWin, `document.getElementById('update-status').textContent === 'Version 0.4.0 — Up to date'`), 2000);
    sendStatus({ state: 'error', message: 'offline' });
    const failed = await waitFor(() => page(appWin, `document.getElementById('update-status').textContent === 'Version 0.4.0 — Update check failed'`), 2000);
    sendStatus({ state: 'ready', version: '0.4.1' });
    const readyView = await waitFor(() => page(appWin, `(() => {
      const status = document.getElementById('update-status').textContent;
      const btn = document.getElementById('update-button');
      const toast = document.getElementById('settings-status');
      return status === 'Version 0.4.0 — Update 0.4.1 ready' && btn.textContent === 'Restart to update' ? {
        status, button: btn.textContent,
        toast: !toast.hidden ? toast.textContent : '',
      } : false;
    })()`), 2000);
    appWin.webContents.reload();
    const reloaded = await waitFor(() => page(appWin, `!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'`), 8000);
    if (reloaded) await page(appWin, `document.getElementById('settings-button').click(); true`);
    const restored = reloaded && await waitFor(() => page(appWin, `(() => {
      const dlg = document.getElementById('settings-dialog');
      const status = document.getElementById('update-status').textContent;
      const btn = document.getElementById('update-button');
      return dlg.open && status === 'Version 0.4.0 — Update 0.4.1 ready' && btn.textContent === 'Restart to update' ? {
        status, button: btn.textContent,
      } : false;
    })()`), 4000);
    await page(appWin, `document.getElementById('update-button').click(); true`);
    const installDone = await waitFor(() => installCalls === 1, 2000);
    check(
      'Settings updates show checking, progress, current, error and ready, keep ready after reload, then restart to update',
      checked && Boolean(checkingView) && Boolean(downloading) && Boolean(progress) && Boolean(current) && Boolean(failed) &&
        Boolean(readyView) && readyView.toast.includes('Update ready') && Boolean(restored) && Boolean(installDone),
      JSON.stringify({ checked, checkingView, downloading, progress, current, failed, readyView, restored, installDone }),
    );
    appWin.destroy();
    appWin = null;

    browserWin = newWindow(`${HTTP}/console`, { backgroundThrottling: false });
    const browserReady = await waitFor(() => page(browserWin, `!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'`), 8000);
    if (!browserReady) throw new Error('browser dashboard did not start');
    await page(browserWin, `document.getElementById('settings-button').click(); true`);
    const browserView = await waitFor(() => page(browserWin, `(() => {
      const dlg = document.getElementById('settings-dialog');
      const status = document.getElementById('update-status');
      const row = document.getElementById('update-row');
      return dlg.open && status.textContent === 'Open the Screen Display app to check for updates.' && row.hidden ? {
        status: status.textContent, rowHidden: row.hidden,
      } : false;
    })()`), 4000);
    check(
      'Settings in a web browser says to open the app to check for updates',
      Boolean(browserView),
      JSON.stringify(browserView),
    );
    browserWin.destroy();
    browserWin = null;
  } finally {
    ipcMain.removeHandler('updater:version');
    ipcMain.removeHandler('updater:status');
    ipcMain.removeHandler('updater:check');
    ipcMain.removeHandler('updater:install');
    if (appWin) { try { appWin.destroy(); } catch { /* already gone */ } }
    if (browserWin) { try { browserWin.destroy(); } catch { /* already gone */ } }
    await sleep(200);
  }
}

async function run() {
  await app.whenReady();
  await startServer();
  check('test server starts', true);
  await checkCertRenewal();
  await checkPublicDomainMode();
  await checkDomainSettings();
  await checkServerRestart();
  await checkSavedStateAndShutdown();
  await checkDesktopServerRestart();
  await checkUpdaterModule();
  checkReleaseConfig();
  await checkUpdaterSettings();

  if (process.platform === 'darwin') {
    const stockExe = fs.readFileSync(process.execPath);
    const ownUuid = appUuid('com.lifepoint.beam', process.arch === 'arm64' ? 'arm64' : 'x64');
    const patchedExe = setUuid(Buffer.from(stockExe), ownUuid);
    const at = findUuidOffset(stockExe);
    let changed = 0;
    let outside = 0;
    for (let i = 0; i < stockExe.length; i += 1) {
      if (stockExe[i] !== patchedExe[i]) {
        changed += 1;
        if (i < at || i >= at + 16) outside += 1;
      }
    }
    check(
      'macOS build helper gives the app its own executable UUID',
      readUuid(stockExe) !== ownUuid && readUuid(patchedExe) === ownUuid && changed > 0 && outside === 0 && patchedExe.length === stockExe.length,
      `${readUuid(stockExe)} -> ${readUuid(patchedExe)}`,
    );
  } else {
    check('macOS build helper gives the app its own executable UUID', true, 'not macOS');
  }

  const routeInfo = parseDefaultRoute('   route to: default\ngateway: 192.168.2.1\ninterface: en0\n');
  const vpnRoute = parseDefaultRoute('gateway: 10.8.0.1\ninterface: utun3\n');
  const localNetOk =
    parseDefaultGateway('   route to: default\ngateway: 192.168.2.1\ninterface: en0\n') === '192.168.2.1' &&
    parseDefaultGateway('no gateway here') === '' &&
    routeInfo.gateway === '192.168.2.1' && routeInfo.interface === 'en0' &&
    isTunnelInterface(vpnRoute.interface) && isTunnelInterface('ipsec0') && !isTunnelInterface('en0') &&
    classifyProbeError('EHOSTUNREACH') === 'denied' &&
    classifyProbeError('ECONNREFUSED') === 'allowed' &&
    classifyProbeError('ENETUNREACH') === 'no-network' &&
    classifyProbeError('ETIMEDOUT') === 'allowed';
  check('Local Network check reads the Mac gateway, VPN route and access errors', localNetOk);

  await api('/api/quality', { quality: 'low' });
  await api('/api/video', { video: 'off' });
  await api('/api/pattern', { pattern: 'all' });
  await api('/api/lightmode', { mode: 'auto' });

  const dash = newWindow(`${HTTP}/console`);
  const dashReady = await waitFor(
    () => page(dash, `!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'`),
    8000,
  );
  check('dashboard opens without a PIN', Boolean(dashReady) && (await page(dash, `document.getElementById('lock').hidden`)));

  // Start with clean QR options so saved values from an earlier run do not
  // change the defaults check.
  await page(dash, `localStorage.removeItem('beam-qr-options'); true`);
  dash.webContents.reload();
  await waitFor(
    () => page(dash, `!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'`),
    8000,
  );

  // ---------- join QR on the output ----------

  const qrControls = await page(dash, `(() => ({
    modes: [...document.querySelectorAll('#qr-mode button')].map((b) => b.dataset.qr),
    on: document.querySelector('#qr-mode button.on')?.dataset.qr || '',
    hint: document.getElementById('qr-hint')?.textContent || '',
    optionsInSettings: document.getElementById('settings-dialog').contains(document.getElementById('qr-corner-options')),
    optionsHidden: document.getElementById('qr-corner-options').hidden,
    qualityInSettings: document.getElementById('settings-dialog').contains(document.getElementById('quality')),
    beatsInSettings: document.getElementById('settings-dialog').contains(document.getElementById('beats')),
    sidebarHasQrOptions: Boolean(document.querySelector('.side #qr-corner-options')),
    sidebarHasQuality: Boolean(document.querySelector('.side #quality')),
    sidebarHasBeats: Boolean(document.querySelector('.side #beats')),
    corners: [...document.querySelectorAll('#qr-corner option')].map((o) => o.value),
    sizes: [...document.querySelectorAll('#qr-size option')].map((o) => o.value),
    caption: document.getElementById('qr-caption')?.value || '',
    showUrl: document.getElementById('qr-url-toggle')?.checked,
  }))()`);
  check(
    'dashboard offers off, corner and full screen join QR, with QR options, video quality and beat list in Settings',
    JSON.stringify(qrControls.modes) === JSON.stringify(['off', 'corner', 'full']) && qrControls.on === 'off' &&
      qrControls.hint.includes('bottom right') && qrControls.hint.includes('Settings') &&
      qrControls.optionsInSettings && !qrControls.optionsHidden &&
      qrControls.qualityInSettings && qrControls.beatsInSettings &&
      !qrControls.sidebarHasQrOptions && !qrControls.sidebarHasQuality && !qrControls.sidebarHasBeats &&
      JSON.stringify(qrControls.corners) === JSON.stringify(['br', 'bl', 'tr', 'tl']) &&
      JSON.stringify(qrControls.sizes) === JSON.stringify(['small', 'medium', 'large']) &&
      qrControls.caption === 'Scan to join' && qrControls.showUrl === false,
    JSON.stringify(qrControls),
  );

  await page(dash, `document.getElementById('settings-button').click(); true`);
  const settingsSections = await waitFor(() => page(dash, `(() => {
    const dlg = document.getElementById('settings-dialog');
    const opts = document.getElementById('qr-corner-options');
    const quality = document.getElementById('quality');
    const beats = document.getElementById('beats');
    return dlg.open && dlg.contains(opts) && dlg.contains(quality) && dlg.contains(beats) &&
      getComputedStyle(opts).display !== 'none' && getComputedStyle(quality).display !== 'none' &&
      getComputedStyle(beats).display !== 'none';
  })()`), 4000);
  check('Settings dialog shows the join QR options, video quality and beat list controls', Boolean(settingsSections));
  await page(dash, `(() => {
    document.querySelector('#quality button[data-quality="low"]').click();
    const corner = document.getElementById('qr-corner');
    corner.value = 'bl';
    corner.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  const settingsFeedback = await waitFor(() => page(dash, `(() => {
    const status = document.getElementById('settings-status');
    return !status.hidden && status.textContent.includes('Video: Low');
  })()`), 3000);
  check('Settings dialog shows feedback for changes made inside it', Boolean(settingsFeedback));
  await page(dash, `(() => {
    const corner = document.getElementById('qr-corner');
    corner.value = 'br';
    corner.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await page(dash, `document.getElementById('close-settings').click(); true`);
  await waitFor(() => page(dash, `!document.getElementById('settings-dialog').open`), 2000);

  // Keep the real output window hidden during the test.
  dash.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      show: false,
      backgroundColor: '#000000',
      webPreferences: { backgroundThrottling: false },
    },
  }));

  await page(dash, `document.querySelector('#qr-mode button[data-qr="corner"]').click()`);
  const cornerSelected = await waitFor(() => page(dash, `(() => {
    const opts = document.getElementById('qr-corner-options');
    const dlg = document.getElementById('settings-dialog');
    return document.querySelector('#qr-mode button[data-qr="corner"]').classList.contains('on') &&
      !document.querySelector('#qr-mode button[data-qr="off"]').classList.contains('on') &&
      dlg.contains(opts) && !opts.hidden;
  })()`), 2000);
  check('dashboard selects the corner join QR and keeps its options in Settings', Boolean(cornerSelected));

  const beforeOpen = new Set(BrowserWindow.getAllWindows());
  await page(dash, `document.getElementById('new-output').click()`);
  const outWin = await waitFor(() => BrowserWindow.getAllWindows().find((w) => !beforeOpen.has(w) && w.webContents.getURL().includes('/out?n=')), 6000);
  check('Open output window opens the output page', Boolean(outWin), outWin ? outWin.webContents.getURL() : 'no window');

  const outLoaded = outWin && await waitFor(() => page(outWin, `(() => {
    const img = document.getElementById('qr-img');
    const url = document.getElementById('qr-url');
    return Boolean(img.src.includes('/qr?') && img.complete && img.naturalWidth > 0 && url.textContent.includes('/join'));
  })()`), 8000);
  check('output window loads the join QR image', Boolean(outLoaded));

  const cornerView = outWin && await waitFor(() => page(outWin, `(() => {
    const qr = document.getElementById('qr');
    const img = document.getElementById('qr-img');
    const url = document.getElementById('qr-url');
    const rect = qr.getBoundingClientRect();
    const ok = !qr.hidden && qr.classList.contains('corner') && qr.classList.contains('pos-br') && qr.classList.contains('qr-medium') &&
      img.complete && img.naturalWidth > 0 &&
      rect.left > innerWidth / 2 && rect.top > innerHeight / 2 &&
      rect.right < innerWidth - 10 && rect.bottom < innerHeight - 10 &&
      innerWidth - rect.right < 80 && innerHeight - rect.bottom < 80 &&
      rect.width * rect.height < innerWidth * innerHeight * 0.25 &&
      document.getElementById('hint').hidden &&
      url.hidden && getComputedStyle(url).display === 'none';
    return ok ? {
      right: Math.round(innerWidth - rect.right), bottom: Math.round(innerHeight - rect.bottom),
      w: Math.round(rect.width), h: Math.round(rect.height),
      caption: document.getElementById('qr-text').textContent,
    } : false;
  })()`), 4000);
  check(
    'new output window shows the bottom-right join QR',
    Boolean(cornerView) && cornerView.caption === 'Scan to join',
    cornerView ? `${cornerView.w}x${cornerView.h}, ${cornerView.right}px from right, ${cornerView.bottom}px from bottom` : 'not placed',
  );
  const defaultCornerWidth = cornerView ? cornerView.w : 0;

  // The show check reads the real output window: the corner QR is visible even
  // when no phone is selected, but the Output check must still fail.
  await page(dash, `document.getElementById('show-check').click()`);
  const outputCheck = await finishedChecks(dash);
  const outputRow = outputCheck?.rows.find((r) => r.id === 'output');
  const qrOutputRow = outputCheck?.rows.find((r) => r.id === 'qr');
  check(
    'Show check verifies the real output QR and reports a missing picture',
    outputRow?.status === 'fail' && outputRow.detail.includes('no phone is selected') &&
      qrOutputRow?.status === 'pass' && qrOutputRow.detail.includes('bottom right corner') && qrOutputRow.detail.includes('1 output window'),
    outputCheck ? `output=${outputRow?.status}:${outputRow?.detail} ; qr=${qrOutputRow?.status}:${qrOutputRow?.detail}` : 'no result',
  );
  await page(dash, `document.getElementById('close-check').click()`);
  await waitFor(() => page(dash, `!document.getElementById('check-dialog').open`), 2000);

  // Corner options: bottom-left, large, custom caption, and the web address.
  await page(dash, `(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('qr-corner', 'bl');
    set('qr-size', 'large');
    const cap = document.getElementById('qr-caption');
    cap.value = 'Scan for lights';
    cap.dispatchEvent(new Event('input', { bubbles: true }));
    const url = document.getElementById('qr-url-toggle');
    url.checked = true;
    url.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  const cornerCustom = outWin && await waitFor(() => page(outWin, `(() => {
    const qr = document.getElementById('qr');
    const rect = qr.getBoundingClientRect();
    const url = document.getElementById('qr-url');
    const text = document.getElementById('qr-text');
    const ok = qr.classList.contains('pos-bl') && qr.classList.contains('qr-large') &&
      rect.left < 80 && rect.bottom > innerHeight - 80 && rect.top + rect.height / 2 > innerHeight / 2 &&
      !url.hidden && getComputedStyle(url).display !== 'none' && url.textContent.includes('/join') &&
      text.textContent === 'Scan for lights' && !text.hidden;
    return ok ? { left: Math.round(rect.left), bottom: Math.round(innerHeight - rect.bottom), w: Math.round(rect.width), h: Math.round(rect.height), url: url.textContent } : false;
  })()`), 3000);
  check(
    'corner QR options move the card, change its size, caption and address',
    Boolean(cornerCustom) && cornerCustom.w > defaultCornerWidth * 1.2 && cornerCustom.h > 0,
    cornerCustom ? `${cornerCustom.w}x${cornerCustom.h}, ${cornerCustom.left}px from left, ${cornerCustom.bottom}px from bottom, ${cornerCustom.url}` : 'not updated',
  );
  const qrStored = await page(dash, `JSON.parse(localStorage.getItem('beam-qr-options') || '{}')`);
  check(
    'corner QR options are saved for the next dashboard load',
    qrStored.corner === 'bl' && qrStored.size === 'large' &&
      qrStored.caption === 'Scan for lights' && qrStored.showUrl === true,
    JSON.stringify(qrStored),
  );

  // Top-right corner with no caption.
  await page(dash, `(() => {
    const corner = document.getElementById('qr-corner');
    corner.value = 'tr';
    corner.dispatchEvent(new Event('change', { bubbles: true }));
    const cap = document.getElementById('qr-caption');
    cap.value = '';
    cap.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const cornerTop = outWin && await waitFor(() => page(outWin, `(() => {
    const qr = document.getElementById('qr');
    const rect = qr.getBoundingClientRect();
    const text = document.getElementById('qr-text');
    return qr.classList.contains('pos-tr') && rect.right > innerWidth / 2 && rect.top < 80 && rect.left > innerWidth / 2 &&
      text.hidden && getComputedStyle(text).display === 'none';
  })()`), 3000);
  check('corner QR moves to the top right and can hide its caption', Boolean(cornerTop));

  // A long caption with no spaces must wrap inside the white card.
  await page(dash, `(() => {
    const corner = document.getElementById('qr-corner');
    corner.value = 'tl';
    corner.dispatchEvent(new Event('change', { bubbles: true }));
    const cap = document.getElementById('qr-caption');
    cap.value = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ12';
    cap.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const longCaption = outWin && await waitFor(() => page(outWin, `(() => {
    const qr = document.getElementById('qr');
    const text = document.getElementById('qr-text');
    const box = qr.getBoundingClientRect();
    const r = text.getBoundingClientRect();
    const ok = text.textContent === 'ABCDEFGHIJKLMNOPQRSTUVWXYZ12' && !text.hidden &&
      r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1 &&
      box.left < innerWidth / 2 && box.top < innerHeight / 2;
    return ok ? { boxLeft: Math.round(box.left), boxRight: Math.round(box.right), h: Math.round(r.height) } : false;
  })()`), 3000);
  check(
    'a long corner caption wraps inside the output card',
    Boolean(longCaption),
    longCaption ? `${longCaption.h}px tall inside ${longCaption.boxLeft}-${longCaption.boxRight}` : 'overflow or missing',
  );

  // Put the defaults back for the next checks.
  await page(dash, `(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('qr-corner', 'br');
    set('qr-size', 'medium');
    const cap = document.getElementById('qr-caption');
    cap.value = 'Scan to join';
    cap.dispatchEvent(new Event('input', { bubbles: true }));
    const url = document.getElementById('qr-url-toggle');
    url.checked = false;
    url.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);

  await page(dash, `document.querySelector('#qr-mode button[data-qr="full"]').click()`);
  const fullView = outWin && await waitFor(() => page(outWin, `(() => {
    const qr = document.getElementById('qr');
    const rect = qr.getBoundingClientRect();
    const text = document.getElementById('qr-text');
    const url = document.getElementById('qr-url');
    return !qr.hidden && !qr.classList.contains('corner') && !document.getElementById('hint').hidden &&
      Math.abs(rect.left) < 1 && Math.abs(rect.top) < 1 &&
      Math.abs(rect.width - innerWidth) < 1 && Math.abs(rect.height - innerHeight) < 1 &&
      text.textContent.includes('Scan to join the light show') && !text.hidden &&
      !url.hidden && url.textContent.includes('/join');
  })()`), 3000);
  check('dashboard Full screen switches the output window', Boolean(fullView));

  await page(dash, `document.querySelector('#qr-mode button[data-qr="off"]').click()`);
  const offView = outWin && await waitFor(() => page(outWin, `(() => {
    const qr = document.getElementById('qr');
    return qr.hidden && !qr.classList.contains('corner') && document.getElementById('empty').style.display === 'flex';
  })()`), 3000);
  check('dashboard Off hides the join QR on the output window', Boolean(offView));
  outWin?.destroy();
  await sleep(200);

  // ---------- show check with no phones ----------

  await page(dash, `document.getElementById('show-check').click()`);
  const firstCheck = await finishedChecks(dash);
  const expectedChecks = [
    ['laptop', 'Laptop connection', 'fail'],
    ['local-network', 'Local Network permission', 'pass'],
    ['camera-light', 'Phone camera light', 'fail'],
    ['clock', 'Clock sync', 'fail'],
    ['video', 'Video', 'fail'],
    ['output', 'Output', 'fail'],
    ['qr', 'Join QR', 'fail'],
    ['ndi', 'NDI', 'fail'],
  ];
  const firstChecksOk = Boolean(firstCheck) &&
    JSON.stringify(firstCheck.rows.map((r) => [r.id, r.title, r.status])) === JSON.stringify(expectedChecks) &&
    firstCheck.rows.every((r) => r.badge === (r.status === 'pass' ? 'Pass' : 'Fail') && r.detail && r.nextShown && r.next.startsWith('Next step:')) &&
    firstCheck.summary.includes('1 of 8 checks passed') && firstCheck.summary.includes('7 need attention');
  check(
    'Show check lists all eight checks with pass or fail and a next step',
    firstChecksOk,
    firstCheck ? firstCheck.summary : 'no result',
  );
  const nextSteps = firstCheck ? Object.fromEntries(firstCheck.rows.map((r) => [r.id, r.next])) : {};
  check(
    'Show check gives the next step for missing phones, video, output, QR and NDI',
    nextSteps['camera-light']?.includes('Add phones') &&
      nextSteps.clock?.includes('Add phones') &&
      nextSteps.video?.includes('Light + video') &&
      nextSteps.output?.includes('Add output') &&
      nextSteps.qr?.includes('Corner') && nextSteps.qr?.includes('Full screen') &&
      nextSteps.ndi?.includes('NDI'),
    JSON.stringify(nextSteps),
  );
  const laptopRow = firstCheck?.rows.find((r) => r.id === 'laptop');
  check(
    'Show check fails the laptop check when only a loopback address is available',
    laptopRow?.status === 'fail' && laptopRow.detail.includes('no Wi-Fi network address') && laptopRow.next.includes('same Wi-Fi'),
    laptopRow ? `${laptopRow.detail} | ${laptopRow.next}` : 'no row',
  );

  // Join QR on with no place to show it.
  await page(dash, `document.querySelector('#qr-mode button[data-qr="corner"]').click()`);
  await page(dash, `document.getElementById('run-check').click()`);
  const noDisplayCheck = await finishedChecks(dash);
  const qrNoDisplay = noDisplayCheck?.rows.find((r) => r.id === 'qr');
  check(
    'Show check fails Join QR when no output or NDI can show it',
    qrNoDisplay?.status === 'fail' && qrNoDisplay.detail.includes('no output window or NDI feed can show it') && qrNoDisplay.next.includes('Add an output'),
    qrNoDisplay ? `${qrNoDisplay.detail} | ${qrNoDisplay.next}` : 'no row',
  );
  await page(dash, `document.querySelector('#qr-mode button[data-qr="off"]').click()`);

  // NDI status that stops gaining frames must fail.
  await page(dash, `(() => {
    window.__origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input) === '/api/ndi') {
        return new Response(JSON.stringify({ available: true, on: true, name: 'Lifepoint Beam', frames: 42, width: 1280, height: 720, rate: 1 }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return window.__origFetch(input, init);
    };
    return true;
  })()`);
  await page(dash, `document.getElementById('run-check').click()`);
  const stalledCheck = await finishedChecks(dash);
  const stalledNdi = stalledCheck?.rows.find((r) => r.id === 'ndi');
  check(
    'Show check fails NDI when no new pictures arrive',
    stalledNdi?.status === 'fail' && stalledNdi.detail.includes('no pictures are arriving') && stalledNdi.next.includes('stop and start NDI'),
    stalledNdi ? `${stalledNdi.detail} | ${stalledNdi.next}` : 'no row',
  );
  await page(dash, `(() => { window.fetch = window.__origFetch; delete window.__origFetch; return true; })()`);

  // Simulate a denied Local Network permission from the desktop app.
  await page(dash, `(() => {
    window.__openedSettings = false;
    window.beamNative = {
      checkLocalNetwork: async () => ({ applicable: true, granted: false, reason: 'denied' }),
      openLocalNetworkSettings: async () => { window.__openedSettings = true; return true; },
    };
    return true;
  })()`);
  await page(dash, `document.getElementById('run-check').click()`);
  const deniedCheck = await finishedChecks(dash);
  const localRow = deniedCheck?.rows.find((r) => r.id === 'local-network');
  check(
    'Show check reports a blocked Local Network permission and how to fix it',
    localRow?.status === 'fail' && localRow.badge === 'Fail' && localRow.detail.includes('macOS is blocking') &&
      localRow.next.includes('System Settings') && localRow.next.includes('Local Network') &&
      localRow.next.includes('Screen Display') && localRow.action === 'Open Local Network settings' && localRow.actionShown,
    localRow ? `${localRow.detail} | ${localRow.next}` : 'no row',
  );
  let openedSettings = false;
  if (localRow?.actionShown) {
    await page(dash, `document.querySelector('.check-row[data-check="local-network"] .check-action button').click()`);
    openedSettings = await waitFor(() => page(dash, `window.__openedSettings === true`), 1500);
  }
  check('Local Network check opens the macOS settings from its next step', Boolean(openedSettings));
  await page(dash, `(() => { delete window.beamNative; window.__openedSettings = false; return true; })()`);
  await page(dash, `document.getElementById('close-check').click()`);
  const checkClosed = await waitFor(() => page(dash, `!document.getElementById('check-dialog').open`), 2000);
  check('Show check closes cleanly', Boolean(checkClosed));

  // ---------- show check with screen-light, unsynced and weak-clock phones ----------

  const fScreen = await fakePhone({ id: 'fake-screen-5555', name: 'Screen Phone', caps: { torch: 'none', synced: false, rtt: 4, hidden: false } });
  const fFar = await fakePhone({ id: 'fake-far-6666', name: 'Far Phone', caps: { torch: 'yes', synced: true, rtt: 200, hidden: false } });
  await waitFor(() => page(dash, `document.querySelectorAll('.tile').length === 2`), 4000);
  await page(dash, `document.getElementById('show-check').click()`);
  const phoneCheckA = await finishedChecks(dash);
  const camA = phoneCheckA?.rows.find((r) => r.id === 'camera-light');
  const clockA = phoneCheckA?.rows.find((r) => r.id === 'clock');
  check(
    'Show check reports screen-light phones and clock sync errors by name',
    camA?.status === 'pass' && camA.detail.includes('working camera light') && camA.detail.includes('screen light') &&
      clockA?.status === 'fail' && clockA.detail.includes('Screen Phone has not synced yet') &&
      clockA.detail.includes('Far Phone has a clock error of ±100 ms') && clockA.next.includes('router'),
    phoneCheckA ? `camera=${camA?.detail} ; clock=${clockA?.detail}` : 'no result',
  );
  fFar.destroy();
  const farOffline = await waitFor(() => page(dash, `(() => {
    const tiles = [...document.querySelectorAll('.tile')];
    return tiles.length === 2 && tiles.filter((t) => t.classList.contains('offline')).length === 1 && tiles.some((t) => !t.classList.contains('offline'));
  })()`), 4000);
  await page(dash, `document.querySelector('#video-mode button[data-video="on"]').click()`);
  await waitFor(() => page(dash, `document.querySelector('#video-mode button[data-video="on"]').classList.contains('on')`), 2000);
  await page(dash, `document.getElementById('run-check').click()`);
  const phoneCheckB = await finishedChecks(dash);
  const camB = phoneCheckB?.rows.find((r) => r.id === 'camera-light');
  const clockB = phoneCheckB?.rows.find((r) => r.id === 'clock');
  const videoB = phoneCheckB?.rows.find((r) => r.id === 'video');
  check(
    'Show check fails a screen-light phone and video that never arrives',
    Boolean(farOffline) &&
      camB?.status === 'fail' && camB.detail.includes('use the screen light, not the camera light') && camB.next.includes('camera light') &&
      clockB?.status === 'fail' && clockB.detail.includes('Screen Phone has not synced yet') &&
      videoB?.status === 'fail' && videoB.detail.includes('No live video has arrived from 1 phone') && videoB.next.includes('Keep phones awake'),
    phoneCheckB ? `camera=${camB?.status}:${camB?.detail} ; clock=${clockB?.status}:${clockB?.detail} ; video=${videoB?.status}:${videoB?.detail}` : 'no result',
  );
  await page(dash, `document.querySelector('#mode button[data-mode="screen"]').click()`);
  await waitFor(() => page(dash, `document.querySelector('#mode button[data-mode="screen"]').classList.contains('on')`), 2000);
  await page(dash, `document.getElementById('run-check').click()`);
  const phoneCheckC = await finishedChecks(dash);
  const camC = phoneCheckC?.rows.find((r) => r.id === 'camera-light');
  check(
    'Show check tells the host to leave Screen only mode for the camera light',
    camC?.status === 'fail' && camC.detail.includes('Screen only') && camC.next.includes('Auto'),
    camC ? `${camC.detail} | ${camC.next}` : 'no row',
  );
  await page(dash, `document.querySelector('#mode button[data-mode="auto"]').click()`);
  await waitFor(() => page(dash, `document.querySelector('#mode button[data-mode="auto"]').classList.contains('on')`), 2000);
  await page(dash, `document.querySelector('#video-mode button[data-video="off"]').click()`);
  await waitFor(() => page(dash, `document.querySelector('#video-mode button[data-video="off"]').classList.contains('on')`), 2000);
  fScreen.destroy();
  await waitFor(() => page(dash, `!document.getElementById('prune-offline').hidden`), 4000);
  await page(dash, `document.getElementById('prune-offline').click()`);
  await waitFor(() => page(dash, `document.querySelectorAll('.tile').length === 0`), 4000);
  await page(dash, `document.getElementById('close-check').click()`);
  await waitFor(() => page(dash, `!document.getElementById('check-dialog').open`), 2000);

  // ---------- phone page and the first Low run ----------

  const phone = newWindow(`${HTTPS}/join`, { backgroundThrottling: false });
  const camUp = await waitFor(async () => (await phoneState(phone)).live, 10000);
  check('phone opens the camera with no tap', Boolean(camUp));

  const blank = await page(phone, `(() => ({
    title: document.title,
    heading: document.querySelector('.splash h1')?.textContent || '',
    text: document.body.innerText.trim(),
    oldControls: Boolean(document.querySelector('#controls, #start, #main, .rows, .selftag, #v-cam, #note')),
    recoverHidden: document.getElementById('recover').hidden,
    splashVisible: getComputedStyle(document.querySelector('.splash')).display !== 'none',
    errors: window.__errors || [],
  }))()`);
  check(
    'phone page shows only the name',
    blank.title === 'Lifepoint Beam' && blank.heading === 'Lifepoint Beam' && blank.text === 'Lifepoint Beam' && blank.splashVisible,
    JSON.stringify({ title: blank.title, text: blank.text }),
  );
  check('old hidden phone controls are gone', !blank.oldControls && blank.recoverHidden);

  const p0 = await phoneState(phone);
  check('camera opens at 640x480 and 15 fps', p0.w === 640 && p0.h === 480 && p0.fps === 15, `${p0.w}x${p0.h}@${p0.fps}`);

  await page(dash, `document.querySelector('#video-mode button[data-video="on"]').click()`);
  const live1 = await waitFor(async () => {
    const [w, h] = await lastVideo(dash);
    return w > 0 ? [w, h] : false;
  }, 12000);
  check('dashboard gets video after Light + video', Boolean(live1), live1 ? `${live1[0]}x${live1[1]}` : 'timeout');

  const low1 = [];
  if (live1) {
    for (let i = 0; i < 4; i += 1) {
      const [w, h] = await lastVideo(dash);
      low1.push(`${w}x${h}`);
      await sleep(450);
    }
  }
  check('Low sends 640x480 from the first frame', low1.length === 4 && low1.every((s) => s === '640x480'), low1.join(', '));
  const spLow = await senderParams(phone);
  check(
    'Low sender keeps the size and has a 1.2 Mbit cap',
    spLow?.deg === 'maintain-resolution' && spLow?.bitrate === 1200000,
    JSON.stringify(spLow),
  );

  // ---------- quality changes ----------

  await page(dash, `document.querySelector('#quality button[data-quality="medium"]').click()`);
  const med = await waitFor(async () => {
    const [w, h] = await lastVideo(dash);
    return w === 960 && h === 540;
  }, 8000);
  check('Medium sends 960x540', med, (await lastVideo(dash)).join('x'));
  const spMed = await senderParams(phone);
  check('Medium sender has a 2.5 Mbit cap', spMed?.bitrate === 2500000, JSON.stringify(spMed));

  await page(dash, `document.querySelector('#quality button[data-quality="high"]').click()`);
  const high = await waitFor(async () => {
    const [w, h] = await lastVideo(dash);
    return w === 1280 && h === 720;
  }, 8000);
  check('High sends 1280x720', high, (await lastVideo(dash)).join('x'));
  const spHigh = await senderParams(phone);
  check('High sender has a 4 Mbit cap', spHigh?.bitrate === 4000000, JSON.stringify(spHigh));

  await page(dash, `document.querySelector('#quality button[data-quality="low"]').click()`);
  const backLow = await waitFor(async () => {
    const [w, h] = await lastVideo(dash);
    return w === 640 && h === 480;
  }, 8000);
  check('Low again sends 640x480', backLow, (await lastVideo(dash)).join('x'));
  const spLow2 = await senderParams(phone);
  check('Low sender cap returns to 1.2 Mbit', spLow2?.bitrate === 1200000, JSON.stringify(spLow2));

  // ---------- flip camera ----------

  await page(dash, `[...document.querySelectorAll('.tile')].pop().click()`);
  const pcsBefore = await page(phone, `window.__pcs.length`);
  await page(dash, `document.getElementById('flip-camera').click()`);
  const newPc = await waitFor(async () => {
    const count = await page(phone, `window.__pcs.length`);
    return count > pcsBefore ? count : false;
  }, 6000);
  await sleep(1200);
  const flipState = await waitFor(async () => {
    const p = await phoneState(phone);
    const conn = await page(phone, `window.__pcs[window.__pcs.length - 1]?.connectionState`);
    const [w, h] = await lastVideo(dash);
    const live = await page(dash, `Boolean([...document.querySelectorAll('.tile')].pop()?.classList.contains('live'))`);
    return p.live && conn === 'connected' && live && w === 640 && h === 480 ? { conn, w, h, facing: p.facing } : false;
  }, 8000);
  check(
    'Flip camera keeps 640x480',
    Boolean(newPc) && Boolean(flipState),
    flipState ? `${flipState.w}x${flipState.h}, facing ${flipState.facing}` : `new pc: ${Boolean(newPc)}`,
  );

  // ---------- name and group ----------

  await page(dash, `(() => { [...document.querySelectorAll('.tile')].pop().querySelector('.edit').click(); })()`);
  const dialogOpen = await waitFor(() => page(dash, `document.getElementById('device-dialog').open`), 2500);
  check('name and group dialog opens', Boolean(dialogOpen));
  await page(dash, `(() => {
    document.getElementById('device-name').value = 'Front Left';
    document.getElementById('device-group').value = '2';
    document.getElementById('device-form').requestSubmit();
  })()`);
  const named = await waitFor(async () => {
    const info = await page(dash, `(() => {
      const t = [...document.querySelectorAll('.tile')].pop();
      return { name: t?.querySelector('.name')?.textContent || '', meta: t?.querySelector('.meta')?.textContent || '', prog: document.getElementById('prog-name').textContent };
    })()`);
    return info.name === 'Front Left' && info.meta.includes('group 2') ? info : false;
  }, 5000);
  check('phone name and group show on the tile', Boolean(named), named ? named.meta : 'not saved');
  check('program name follows the renamed phone', named?.prog === 'Front Left', named?.prog || '');

  // ---------- the group number changes the blink pattern ----------

  const phoneId = await page(phone, `sessionStorage.getItem('beam-id')`);
  const beats = [0, 600, 1200, 1800];
  await page(dash, `document.querySelector('#pattern button[data-pattern="alternate"]').click()`);
  await sleep(250);

  const showEven = (await api('/api/start', { beats, onMs: 350, leadMs: 1500 })).data;
  const evenBlink = showEven?.ok ? await sampleBlink(phone, showEven.startAt, beats) : [];
  await sleep(Math.max(0, (showEven?.startAt || 0) + 2800 - Date.now()));
  check(
    'group 2 (even) blinks on beats 0 and 2 in Alternate',
    evenBlink.length === 4 && JSON.stringify(evenBlink) === JSON.stringify([true, false, true, false]),
    evenBlink.join(','),
  );

  await api('/api/device', { id: phoneId, group: '3' });
  await sleep(250);
  const showOdd = (await api('/api/start', { beats, onMs: 350, leadMs: 1500 })).data;
  const oddBlink = showOdd?.ok ? await sampleBlink(phone, showOdd.startAt, beats) : [];
  await sleep(Math.max(0, (showOdd?.startAt || 0) + 2800 - Date.now()));
  check(
    'changing to group 3 (odd) flips the blink beats',
    oddBlink.length === 4 && JSON.stringify(oddBlink) === JSON.stringify([false, true, false, true]),
    oddBlink.join(','),
  );
  await page(dash, `document.querySelector('#pattern button[data-pattern="all"]').click()`);
  await api('/api/device', { id: phoneId, group: '2' });

  // ---------- flash length and flashes per beat ----------

  const setFlashLength = async (value) => {
    await page(dash, `(() => {
      const el = document.getElementById('flash-length');
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  };

  await setFlashLength('0.5');
  const halfFlash = await page(dash, `({ hint: document.getElementById('flash-hint').textContent, hidden: document.getElementById('onms-wrap').hidden })`);
  check('flash length follows the beat', halfFlash.hint.includes('250 ms on') && halfFlash.hidden === true, halfFlash.hint);

  await page(dash, `(() => {
    const el = document.getElementById('flash-length');
    el.value = '0.25';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#flashes button[data-flashes="2"]').click();
  })()`);
  const quarterFlash = await page(dash, `document.getElementById('flash-hint').textContent`);
  check(
    'quarter-beat flash and two flashes per beat show in the hint',
    quarterFlash.includes('125 ms on') && quarterFlash.includes('2 flashes per beat'),
    quarterFlash,
  );

  await page(dash, `(() => {
    const el = document.getElementById('flash-length');
    el.value = 'fixed';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const ms = document.getElementById('onms');
    ms.value = '200';
    ms.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#flashes button[data-flashes="1"]').click();
  })()`);
  const fixedFlash = await page(dash, `({ hint: document.getElementById('flash-hint').textContent, shown: !document.getElementById('onms-wrap').hidden })`);
  check('fixed flash time still works', fixedFlash.shown && fixedFlash.hint.includes('200 ms on'), fixedFlash.hint);

  const pulseShow = (await api('/api/start', {
    beats: [0, 1000], onMs: 200, flashes: 2, beatMs: 1000, leadMs: 1200,
  })).data;
  const pulseSamples = pulseShow?.ok ? await sampleOffsets(phone, pulseShow.startAt, [100, 350, 600, 950, 1100, 1450, 1600, 1950]) : [];
  check(
    'two flashes per beat land in the right windows',
    JSON.stringify(pulseSamples) === JSON.stringify([true, false, true, false, true, false, true, false]),
    pulseSamples.join(','),
  );
  await sleep(300);

  await page(dash, `document.querySelector('#pattern button[data-pattern="alternate"]').click()`);
  await sleep(250);
  const pulseAlt = (await api('/api/start', {
    beats: [0, 1000], onMs: 200, flashes: 2, beatMs: 1000, leadMs: 1200,
  })).data;
  const altSamples = pulseAlt?.ok ? await sampleOffsets(phone, pulseAlt.startAt, [100, 600, 1100, 1600]) : [];
  await sleep(300);
  await page(dash, `document.querySelector('#pattern button[data-pattern="all"]').click()`);
  await sleep(250);
  check(
    'flashes per beat keep the beat number for patterns',
    altSamples.length === 4 && JSON.stringify(altSamples) === JSON.stringify([true, true, false, false]),
    altSamples.join(','),
  );

  // ---------- MIDI clock and notes ----------
  // The test preload gives the dashboard a fake MIDI input. These checks drive
  // the real Web MIDI handler with clock, transport and note messages.

  await page(dash, `document.getElementById('midi-connect').click()`);
  const midiConnected = await waitFor(async () => {
    const info = await page(dash, `({
      row: !document.getElementById('midi-input-row').hidden,
      value: document.getElementById('midi-input').value,
      status: document.getElementById('midi-status').textContent,
    })`);
    return info.row && info.value === 'fake-midi-in' && info.status.includes('Fake MIDI Clock') ? info : false;
  }, 4000);
  check('dashboard connects to a MIDI input', Boolean(midiConnected), midiConnected?.status || 'no input');

  await page(dash, `document.querySelector('#midi-follow button[data-follow="on"]').click()`);
  const followDisabled = await page(dash, `({
    start: document.getElementById('start-beats').disabled,
    bpm: document.getElementById('bpm').disabled,
    len: document.getElementById('len').disabled,
  })`);
  check('Follow clock takes over the manual tempo controls', followDisabled.start && followDisabled.bpm && followDisabled.len);

  // Synthetic clock ticks at 120 BPM: 24 ticks per beat, 20.833 ms each.
  await page(dash, `(() => {
    const tick = 60000 / (120 * 24);
    const now = performance.now();
    for (let i = 0; i < 30; i += 1) window.__midi.emit([0xF8], now - (29 - i) * tick);
    return true;
  })()`);
  const measured = await waitFor(async () => {
    const info = await page(dash, `({
      status: document.getElementById('midi-status').textContent,
      bpm: document.getElementById('bpm').value,
      hint: document.getElementById('flash-hint').textContent,
    })`);
    return info.status.includes('120.0 BPM') && info.status.includes('waiting for Start') && info.bpm === '120' ? info : false;
  }, 4000);
  check(
    'MIDI clock sets the tempo and waits for Start',
    Boolean(measured) && measured.hint.includes('120 BPM (MIDI clock)'),
    measured ? measured.status : 'no status',
  );

  await setFlashLength('0.5');
  await page(dash, `(() => {
    const gen = { on: false, timer: 0, wall0: 0, tickMs: 60000 / (120 * 24), nextAt: 0, n: 0, t0: 0, beats: [] };
    gen.start = () => {
      gen.on = true;
      gen.n = 0;
      gen.beats = [];
      gen.t0 = performance.now();
      gen.wall0 = Date.now();
      gen.nextAt = gen.t0;
      window.__midi.emit([0xFA], gen.t0);
      const loop = () => {
        if (!gen.on) return;
        const due = performance.now() + 2;
        while (gen.nextAt <= due) {
          const at = gen.nextAt;
          window.__midi.emit([0xF8], at);
          if (gen.n % 24 === 0) gen.beats.push({ beat: gen.n / 24, wall: gen.wall0 + (at - gen.t0) });
          gen.n += 1;
          gen.nextAt += gen.tickMs;
        }
        gen.timer = setTimeout(loop, 2);
      };
      loop();
    };
    gen.setTempo = (bpm) => { gen.tickMs = 60000 / (bpm * 24); };
    gen.stop = () => {
      gen.on = false;
      clearTimeout(gen.timer);
      window.__midi.emit([0xFC], performance.now());
    };
    window.__clockGen = gen;
    return true;
  })()`);
  // The phone notes when its flash changes. Looking from here can come too late on a busy computer.
  await page(phone, `(() => {
    const flash = document.getElementById('flash');
    window.__flashes = [];
    new MutationObserver(() => {
      window.__flashes.push([flash.classList.contains('on'), Date.now()]);
    }).observe(flash, { attributes: true, attributeFilter: ['class'] });
    return true;
  })()`);
  await page(dash, `window.__clockGen.start(); true`);
  const wall0 = await page(dash, `window.__clockGen.wall0`);
  const beatMs = 500;
  await sleep(Math.max(0, wall0 + 3.75 * beatMs - Date.now()));
  const flashTimes = (await page(phone, `window.__flashes`)).map(([on, at]) => [on, Math.round(at - wall0)]);
  const near = (on, at) => flashTimes.some(([o, t]) => o === on && Math.abs(t - at) <= 125);
  check(
    'Follow clock starts the phones on the MIDI beat',
    [1, 2, 3].every((n) => near(true, n * beatMs) && near(false, (n + 0.5) * beatMs)),
    flashTimes.map(([on, t]) => `${on ? 'on' : 'off'} ${t}`).join(', '),
  );
  const followState = await waitFor(async () => {
    const info = await page(dash, `({
      status: document.getElementById('midi-status').textContent,
      beat: document.getElementById('beat-status').textContent,
    })`);
    return info.status.includes('following') ? info : false;
  }, 2500);
  check('dashboard shows the clock is following', Boolean(followState), followState?.status || 'no status');

  // Change tempo while the transport keeps running: 120 -> 150 BPM.
  await page(dash, `window.__clockGen.setTempo(150); true`);
  const faster = await waitFor(async () => {
    const info = await page(dash, `({
      status: document.getElementById('midi-status').textContent,
      bpm: document.getElementById('bpm').value,
      beats: window.__clockGen.beats.length,
    })`);
    return info.status.includes('150.0 BPM') && info.status.includes('following') && info.bpm === '150' && info.beats > 4 ? info : false;
  }, 5000, 100);
  check('a live tempo change updates the clock follow', Boolean(faster), faster?.status || 'no status');
  const nearBeat = await page(dash, `(() => {
    const beats = window.__clockGen.beats.map((b) => b.wall);
    const last = beats[beats.length - 1];
    const k = Math.max(1, Math.ceil((Date.now() + 500 - last) / 400));
    return last + k * 400;
  })()`);
  // the phone's own record again: looking from here missed the window on a busy computer
  await sleep(Math.max(0, nearBeat + 1200 - Date.now()));
  const fasterTimes = (await page(phone, `window.__flashes`)).map(([on, at]) => [on, Math.round(at - nearBeat)]).filter(([, t]) => t > -200);
  const fasterNear = (on, at) => fasterTimes.some(([o, t]) => o === on && Math.abs(t - at) <= 125);
  check(
    'Follow clock flashes on the new tempo beats',
    // from the second beat: the first can still be settling on a busy computer
    fasterNear(true, 400) && fasterNear(false, 600) && fasterNear(true, 800) && fasterNear(false, 1000),
    fasterTimes.map(([on, t]) => `${on ? 'on' : 'off'} ${t}`).join(', '),
  );

  await page(dash, `window.__clockGen.stop(); true`);
  const stoppedOff = await waitFor(async () => !(await page(phone, `document.getElementById('flash').classList.contains('on')`)), 1200, 50);
  const stoppedStatus = await waitFor(async () => {
    const s = await page(dash, `document.getElementById('midi-status').textContent`);
    return s.includes('waiting for Start') ? s : false;
  }, 2500);
  check('MIDI Stop stops the phones', Boolean(stoppedOff) && Boolean(stoppedStatus), stoppedStatus || 'no status');

  await page(dash, `(() => {
    const tick = 60000 / (90 * 24);
    const now = performance.now();
    for (let i = 0; i < 30; i += 1) window.__midi.emit([0xF8], now - (29 - i) * tick);
    return true;
  })()`);
  const retuned = await waitFor(async () => {
    const info = await page(dash, `({
      status: document.getElementById('midi-status').textContent,
      bpm: document.getElementById('bpm').value,
      hint: document.getElementById('flash-hint').textContent,
    })`);
    return info.status.includes('90.0 BPM') && info.bpm === '90' && info.hint.includes('90 BPM (MIDI clock)') ? info : false;
  }, 4000);
  check('MIDI clock tempo changes update the dashboard', Boolean(retuned), retuned?.status || 'no status');

  await page(dash, `(() => {
    const el = document.getElementById('flash-length');
    el.value = 'fixed';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const ms = document.getElementById('onms');
    ms.value = '200';
    ms.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const flashOn = () => page(phone, `document.getElementById('flash').classList.contains('on')`);
  await page(dash, `window.__midi.emit([0x90, 60, 100])`);
  let strayOn = false;
  const strayEnd = Date.now() + 320;
  while (Date.now() < strayEnd) {
    if (await flashOn()) {
      strayOn = true;
      break;
    }
    await sleep(15);
  }
  check('MIDI notes do not flash while the note option is off', !strayOn);

  await page(dash, `document.getElementById('midi-notes').click()`);
  const notesOn = await page(dash, `document.getElementById('midi-notes').checked`);
  await page(dash, `window.__midi.emit([0x90, 60, 100])`);
  const noteOn = await waitFor(flashOn, 600, 15);
  const noteOff = noteOn ? await waitFor(async () => !(await flashOn()), 900, 20) : false;
  check('MIDI notes flash all phones once when enabled', notesOn === true && Boolean(noteOn) && Boolean(noteOff), noteOn ? 'on then off' : 'no flash');

  await page(dash, `document.getElementById('midi-notes').click()`);
  await page(dash, `document.querySelector('#midi-follow button[data-follow="off"]').click()`);
  const manualBack = await waitFor(async () => {
    const info = await page(dash, `({
      start: document.getElementById('start-beats').disabled,
      bpm: document.getElementById('bpm').disabled,
      follow: document.querySelector('#midi-follow button[data-follow="off"]').classList.contains('on'),
    })`);
    return !info.start && !info.bpm && info.follow ? info : false;
  }, 3000);
  check('turning Follow clock off gives back manual tempo controls', Boolean(manualBack));
  await setFlashLength('0.25');
  await page(dash, `document.querySelector('#flashes button[data-flashes="1"]').click()`);
  await api('/api/stop', {});
  await sleep(300);

  // ---------- dashboard reload gets the video back ----------

  await page(dash, `location.reload()`);
  await waitFor(
    () => page(dash, `!document.getElementById('app').hidden && document.getElementById('conn').textContent === 'live'`),
    8000,
  );
  const afterReload = await waitFor(async () => {
    const [w, h] = await lastVideo(dash);
    const name = await page(dash, `document.querySelector('.tile .name')?.textContent || ''`);
    return w === 640 && h === 480 && name === 'Front Left' ? [w, h] : false;
  }, 12000);
  check('dashboard reload gets video back', Boolean(afterReload), afterReload ? afterReload.join('x') : 'timeout');
  // Two streams would both answer the phone, and its video stays black.
  const extraStreams = await page(dash, `(async () => {
    const Real = window.EventSource;
    let opened = 0;
    window.EventSource = function (url) { opened += 1; return new Real(url); };
    document.getElementById('lock-skip').click();
    document.getElementById('lock-skip').click();
    await new Promise((r) => setTimeout(r, 600));
    window.EventSource = Real;
    return opened;
  })()`);
  check('starting the dashboard twice opens one stream', extraStreams === 0, `${extraStreams} extra`);

  // ---------- show check with phones, video, output, QR and NDI ----------

  // The fake camera has no torch. Make the phone report a working camera light
  // so the passing branch of Show check can be checked too.
  await page(phone, `(() => {
    if (window.__beamCapsPatch) return true;
    window.__beamCapsPatch = true;
    const orig = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (String(input).includes('/api/report') && init?.body) {
        try {
          const body = JSON.parse(init.body);
          if (body.caps) {
            body.caps.torch = 'yes';
            init = { ...init, body: JSON.stringify(body) };
          }
        } catch { /* send as is */ }
      }
      return orig(input, init);
    };
    return true;
  })()`);
  await api('/api/report', {
    id: phoneId,
    caps: { video: 'on', torch: 'yes', wakeLock: 'yes', rtt: 4, synced: true, hidden: false, at: Date.now() },
  });
  await waitFor(() => page(dash, `!([...document.querySelectorAll('.tile')].pop()?.querySelector('.meta')?.textContent || '').includes('screen light')`), 3000);

  await page(dash, `[...document.querySelectorAll('.tile')].pop().click()`);
  await sleep(250);
  await page(dash, `document.querySelector('#qr-mode button[data-qr="corner"]').click()`);
  const beforeCheckOut = new Set(BrowserWindow.getAllWindows());
  await page(dash, `document.getElementById('new-output').click()`);
  const checkOutWin = await waitFor(() => BrowserWindow.getAllWindows().find((w) => !beforeCheckOut.has(w) && w.webContents.getURL().includes('/out?n=')), 6000);
  const checkOutLive = await waitFor(async () => {
    const info = await page(dash, `(() => ({
      live: Boolean(document.querySelector('#outputs .output-row .dot.ok')),
      rows: document.querySelectorAll('#outputs .output-row').length,
    }))()`);
    return info.rows > 0 && info.live ? info : false;
  }, 6000);
  check('output window shows live video for Show check', Boolean(checkOutWin) && Boolean(checkOutLive));

  const outputUiMoved = await page(dash, `(() => ({
    kinds: Boolean(document.getElementById('output-kind')),
    newLabel: document.getElementById('new-output')?.textContent || '',
    noSizeSelect: !document.getElementById('ndi-size'),
  }))()`);
  check(
    'Beam output tab has only the screen window; NDI, Syphon and size are on the home page',
    !outputUiMoved.kinds && /screen window/i.test(outputUiMoved.newLabel) && outputUiMoved.noSizeSelect,
    JSON.stringify(outputUiMoved),
  );
  // The home page starts NDI and Syphon through the server API; the dashboard
  // sees the state and pumps the program feed.
  await api('/api/ndi/start', {});
  const ndiUp = await waitFor(async () => {
    const s = (await api('/api/ndi')).data;
    return s?.on && s.frames > 0 ? s : false;
  }, 8000);

  // The test server is on loopback. Report a LAN address so the laptop check
  // sees the kind of address a real Wi-Fi laptop has.
  await page(dash, `(() => {
    window.__origInfoFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const res = await window.__origInfoFetch(input, init);
      if (String(input) === '/api/info') {
        const info = await res.clone().json();
        info.lanIp = '192.168.1.50';
        return new Response(JSON.stringify(info), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return res;
    };
    return true;
  })()`);

  await page(dash, `document.getElementById('show-check').click()`);
  const showCheck = await finishedChecks(dash);
  const passedIds = showCheck ? showCheck.rows.filter((r) => r.status === 'pass').map((r) => r.id) : [];
  const failedIds = showCheck ? showCheck.rows.filter((r) => r.status === 'fail').map((r) => r.id) : [];
  const allIds = ['laptop', 'local-network', 'camera-light', 'clock', 'video', 'output', 'qr', 'ndi'];
  const allPassed = Boolean(showCheck) && showCheck.rows.every((r) => r.nextShown) &&
    passedIds.length === (ndiUp ? 8 : 7) && passedIds.every((id) => allIds.includes(id)) &&
    (ndiUp
      ? showCheck.summary.includes('All 8 checks passed')
      : JSON.stringify(failedIds) === JSON.stringify(['ndi']) && showCheck.summary.includes('7 of 8 checks passed'));
  check(
    'Show check passes with phones, video, output, QR and NDI ready',
    allPassed,
    showCheck
      ? `${showCheck.summary} | ${showCheck.rows.map((r) => r.id + '=' + r.status + ':' + r.detail).join(' ; ')}`
      : 'no result',
  );
  check(
    'passing Show check rows say no action is needed',
    Boolean(showCheck) && showCheck.rows.length === 8 &&
      showCheck.rows.filter((r) => r.status === 'pass').every((r) => r.next === 'Next step: No action needed.'),
    showCheck ? JSON.stringify(showCheck.rows.map((r) => [r.id, r.next])) : '',
  );
  await page(dash, `(() => { window.fetch = window.__origInfoFetch; delete window.__origInfoFetch; return true; })()`);
  await page(dash, `document.getElementById('close-check').click()`);
  await api('/api/ndi/stop', {});
  await waitFor(async () => !(await api('/api/ndi')).data?.on, 4000);
  checkOutWin?.destroy();
  await sleep(300);

  // ---------- a locked or hidden phone shows in health ----------

  // Electron keeps the page "visible" while background throttling is off, so
  // turn throttling on to make the hide behave like a locked phone screen.
  phone.webContents.setBackgroundThrottling(true);
  phone.showInactive();
  await sleep(500);
  phone.hide();
  const phoneHidden = await waitFor(async () => (await phoneState(phone)).visibility === 'hidden', 4000);
  const hiddenAlert = await waitFor(async () => {
    const chips = await page(dash, `[...document.querySelectorAll('#health-list .alert')].map((e) => e.textContent)`);
    return chips.find((t) => t.includes('locked or in another app') && t.includes('Front Left')) || false;
  }, 5000);
  check('hidden phone shows in the health strip', Boolean(phoneHidden) && Boolean(hiddenAlert), hiddenAlert || (phoneHidden ? 'no alert' : 'page not hidden'));
  phone.showInactive();
  const alertGone = await waitFor(async () => {
    const chips = await page(dash, `[...document.querySelectorAll('#health-list .alert')].map((e) => e.textContent)`);
    return !chips.some((t) => t.includes('locked or in another app'));
  }, 5000);
  check('health clears when the phone is back', Boolean(alertGone));

  // ---------- offline health and cleanup ----------

  phone.destroy();
  const offlineShown = await waitFor(async () => {
    const info = await page(dash, `(() => ({
      offline: document.querySelectorAll('.tile.offline').length,
      health: document.getElementById('health').hidden ? '' : document.getElementById('health-list').textContent,
      pruneHidden: document.getElementById('prune-offline').hidden,
    }))()`);
    return info.offline >= 1 && info.health.includes('offline') && info.health.includes('Front Left') && !info.pruneHidden
      ? info
      : false;
  }, 6000);
  check('offline phone shows in the health strip', Boolean(offlineShown), offlineShown?.health || 'not shown');

  const fHidden = await fakePhone({ id: 'fake-hidden-1111', name: 'Hidden Phone', caps: { torch: 'yes', synced: true, rtt: 4, hidden: true } });
  const fSync = await fakePhone({ id: 'fake-nosync-2222', name: 'No Sync Phone', caps: { torch: 'yes', synced: false, rtt: 4, hidden: false } });
  const fWeak = await fakePhone({ id: 'fake-weak-3333', name: 'Weak Clock Phone', caps: { torch: 'none', synced: true, rtt: 200, hidden: false } });
  await fakePhone({ id: 'fake-gone-4444', name: 'Gone Phone', caps: { torch: 'yes', synced: true, rtt: 4, hidden: false }, online: false });

  const healthOk = await waitFor(async () => {
    const h = await page(dash, `document.getElementById('health-list').textContent`);
    const wanted = [
      'Hidden Phone',
      'No Sync Phone',
      'Weak Clock Phone',
      'Gone Phone',
      'locked or in another app',
      'not clock synced',
      'clock error over 40 ms',
      'using screen light',
      'offline',
    ];
    return wanted.every((word) => h.includes(word)) ? h : false;
  }, 6000);
  check('health strip names phones with problems', Boolean(healthOk), healthOk || 'missing alerts');

  fHidden.destroy();
  fSync.destroy();
  fWeak.destroy();
  await sleep(400);
  await waitFor(() => page(dash, `!document.getElementById('prune-offline').hidden`), 4000);
  await page(dash, `document.getElementById('prune-offline').click()`);
  const pruned = await waitFor(async () => {
    const info = await page(dash, `({ tiles: document.querySelectorAll('.tile').length, hidden: document.getElementById('health').hidden })`);
    return info.tiles === 0 && info.hidden ? info : false;
  }, 5000);
  check('Remove offline phones clears the list', Boolean(pruned));

  // ---------- a second fresh phone runs Low ----------

  const phone2 = newWindow(`${HTTPS}/join`, { backgroundThrottling: false });
  const cam2 = await waitFor(async () => (await phoneState(phone2)).live, 10000);
  const live2 = await waitFor(async () => {
    const [w, h] = await lastVideo(dash);
    return w > 0 ? [w, h] : false;
  }, 12000);
  const low2 = [];
  if (live2) {
    for (let i = 0; i < 4; i += 1) {
      const [w, h] = await lastVideo(dash);
      low2.push(`${w}x${h}`);
      await sleep(450);
    }
  }
  check(
    'second fresh phone sends Low at 640x480 from the first frame',
    Boolean(cam2) && low2.length === 4 && low2.every((s) => s === '640x480'),
    low2.join(', '),
  );
  phone2.destroy();
  await api('/api/video', { video: 'off' });
  await sleep(500);
  await api('/api/prune', {});

  // ---------- a blocked camera tells the person what to do ----------

  const blocked = newWindow(`${HTTPS}/join?blockcam=1`, { backgroundThrottling: false });
  const blockedMsg = await waitFor(async () => {
    const info = await page(blocked, `({ hidden: document.getElementById('recover').hidden, text: document.getElementById('recover').textContent })`);
    return !info.hidden && info.text.includes('camera') ? info.text : false;
  }, 6000);
  check('blocked camera shows a clear message', blockedMsg === 'Allow the camera, then tap here', blockedMsg || 'no message');
  blocked.destroy();

  // ---------- setup page opens the show when the certificate is trusted ----------

  const setupWin = newWindow(`${HTTP}/install`, { backgroundThrottling: false });
  const setupGo = await waitFor(
    () => page(setupWin, `location.pathname === '/join' && document.title === 'Lifepoint Beam'`),
    10000,
  );
  const setupCam = await waitFor(async () => (await phoneState(setupWin)).live, 8000);
  check('setup page opens the show when the certificate is trusted', Boolean(setupGo) && Boolean(setupCam));
  setupWin.destroy();
  await sleep(400);
  await api('/api/prune', {});

  const setupNoCert = newWindow(`${HTTP}/install?sim=nocert`, { backgroundThrottling: false });
  const noCertMsg = await waitFor(async () => {
    const info = await page(setupNoCert, `({ hidden: document.getElementById('steps').hidden, status: document.getElementById('secure-status').textContent })`);
    return !info.hidden && info.status.includes('Not trusted yet') ? info.status : false;
  }, 10000);
  check('setup explains a certificate that is not trusted yet', Boolean(noCertMsg), noCertMsg || 'no message');
  setupNoCert.destroy();

  const setupOffline = newWindow(`${HTTP}/install?sim=offline`, { backgroundThrottling: false });
  const offlineMsg = await waitFor(async () => {
    const info = await page(setupOffline, `({ hidden: document.getElementById('steps').hidden, status: document.getElementById('secure-status').textContent })`);
    return !info.hidden && info.status.includes('cannot reach the laptop') ? info.status : false;
  }, 10000);
  check('setup explains when the laptop cannot be reached', Boolean(offlineMsg), offlineMsg || 'no message');
  setupOffline.destroy();

  // ---------- host PIN ----------

  const preLockWs = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${HTTP_PORT}/ndi`);
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* gone */ }
      resolve(null);
    }, 3000);
    ws.on('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
  await page(dash, `document.getElementById('host-lock').click()`);
  const lockDialog = await waitFor(() => page(dash, `document.getElementById('lock-dialog').open`), 2500);
  check('lock dialog opens', Boolean(lockDialog));
  await page(dash, `(() => {
    document.getElementById('set-pin').value = '2468';
    document.getElementById('set-pin-form').requestSubmit();
  })()`);
  const pinSet = await waitFor(async () => (await api('/api/info')).data.locked === true, 4000);
  const infoLocked = await api('/api/info');
  check(
    'host PIN is set and saved',
    Boolean(pinSet) && infoLocked.data.locked === true && infoLocked.data.host === false,
    JSON.stringify({ locked: infoLocked.data.locked, host: infoLocked.data.host }),
  );
  const pinFile = path.join(tempDir, 'host-pin.json');
  const pinSaved = await waitFor(() => JSON.parse(fs.readFileSync(pinFile, 'utf8')).hash.length === 64, 2000);
  check('host PIN is stored as a hash, not plain digits', Boolean(pinSaved));
  const preLockClosed = await new Promise((resolve) => {
    if (!preLockWs) return resolve(false);
    if (preLockWs.readyState === 3) return resolve(true);
    const timer = setTimeout(() => resolve(false), 3000);
    preLockWs.on('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  check('setting the PIN closes an open NDI socket', Boolean(preLockClosed));
  const unauthControl = await api('/api/video', { video: 'on' });
  check('controls need the PIN when locked', unauthControl.status === 401, `status ${unauthControl.status}`);
  const unauthFlash = await api('/api/flash', { onMs: 120 });
  const unauthClock = await api('/api/clock', { startAt: Date.now() + 500, beats: [0], beatOffset: 0 });
  check(
    'MIDI routes need the PIN when locked',
    unauthFlash.status === 401 && unauthClock.status === 401,
    `status ${unauthFlash.status}, ${unauthClock.status}`,
  );
  const unauthSse = await fetch(`${HTTP}/api/events?console=1`);
  await unauthSse.text();
  check('dashboard stream needs the PIN when locked', unauthSse.status === 401, `status ${unauthSse.status}`);
  const phoneReport = await api('/api/report', {
    id: 'lock-report-5555',
    caps: { video: 'off', torch: 'yes', synced: true, rtt: 4, hidden: false, at: Date.now() },
  });
  check('phone routes still work when locked', phoneReport.status === 200, `status ${phoneReport.status}`);
  const dashRelive = await waitFor(async () => (await page(dash, `document.getElementById('conn').textContent`)) === 'live', 6000);
  check('host dashboard reconnects after locking', Boolean(dashRelive));

  const lockWin = newWindow(`${HTTP}/console`, { partition: 'beam-lock-test', backgroundThrottling: false });
  const lockScreen = await waitFor(
    () => page(lockWin, `!document.getElementById('lock').hidden && document.getElementById('app').hidden`),
    8000,
  );
  check('another browser sees the lock screen', Boolean(lockScreen));
  await page(lockWin, `(() => {
    document.getElementById('lock-pin').value = '0000';
    document.getElementById('lock-form').requestSubmit();
  })()`);
  const wrongPin = await waitFor(async () => {
    const info = await page(lockWin, `({ hidden: document.getElementById('lock-error').hidden, text: document.getElementById('lock-error').textContent })`);
    return !info.hidden && info.text.includes('Wrong PIN') ? info : false;
  }, 4000);
  check('wrong PIN is refused', Boolean(wrongPin), wrongPin?.text || 'no message');
  await page(lockWin, `(() => {
    document.getElementById('lock-pin').value = '2468';
    document.getElementById('lock-form').requestSubmit();
  })()`);
  const unlocked = await waitFor(
    () => page(lockWin, `!document.getElementById('app').hidden && document.getElementById('lock').hidden && document.getElementById('conn').textContent === 'live'`),
    8000,
  );
  const hostInPage = await page(lockWin, `fetch('/api/info').then((r) => r.json()).then((i) => i.host)`);
  check('right PIN opens the dashboard', Boolean(unlocked) && hostInPage === true);
  lockWin.destroy();

  const unlockRes = await api('/api/unlock', { pin: '2468' });
  const cookie = (unlockRes.headers.getSetCookie?.()[0] || unlockRes.headers.get('set-cookie') || '').split(';')[0];
  const wsResult = (url, headers) =>
    new Promise((resolve) => {
      const ws = new WebSocket(url, { headers });
      const timer = setTimeout(() => {
        try { ws.terminate(); } catch { /* gone */ }
        resolve('timeout');
      }, 3000);
      ws.on('open', () => {
        clearTimeout(timer);
        ws.close();
        resolve('open');
      });
      ws.on('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        resolve(`refused ${res.statusCode}`);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        resolve('error ' + err.message);
      });
    });
  const wsNoPin = await wsResult(`ws://127.0.0.1:${HTTP_PORT}/ndi`);
  check('NDI socket needs the PIN when locked', wsNoPin === 'refused 401', wsNoPin);
  const wsWithPin = await wsResult(`ws://127.0.0.1:${HTTP_PORT}/ndi`, cookie ? { Cookie: cookie } : {});
  check('NDI socket opens with the host cookie', wsWithPin === 'open' && Boolean(cookie), wsWithPin);

  const burstStart = Date.now();
  const burst = await Promise.all([0, 1, 2].map(() => api('/api/unlock', { pin: '0000' })));
  const burstMs = Date.now() - burstStart;
  check(
    'parallel wrong PIN guesses are slowed down',
    burst.every((r) => r.status === 401) && burstMs >= 900,
    `${burstMs} ms for 3 guesses`,
  );

  await page(dash, `fetch('/api/lock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pin":""}' }).then((r) => r.status)`);
  const infoOpen = await api('/api/info');
  const openControl = await api('/api/pattern', { pattern: 'all' });
  check(
    'without a PIN the laptop itself has control',
    infoOpen.data.locked === false && openControl.status === 200,
    JSON.stringify({ locked: infoOpen.data.locked, status: openControl.status }),
  );
  check('removing the PIN deletes the PIN file', !fs.existsSync(pinFile));
  await api('/api/prune', {});

  // Only the hidden-window dashboard should be open for the NDI check.
  dash.destroy();
  await sleep(500);

  // ---------- NDI while the dashboard is hidden ----------

  const ndiStart = await api('/api/ndi/start', {});
  if (!ndiStart.data?.ok) {
    console.log('SKIP  NDI is not available here: ' + (ndiStart.data?.error || 'unknown error'));
  } else {
    const ndiWin = newWindow(`${HTTP}/console`, { backgroundThrottling: true });
    ndiWin.showInactive();
    const shown = await waitFor(async () => (await page(ndiWin, `document.visibilityState`)) === 'visible', 4000);
    const pumping = await waitFor(async () => {
      const s = (await api('/api/ndi')).data;
      return s?.on && s.frames > 0 ? s : false;
    }, 8000);
    check('NDI starts in an open dashboard', Boolean(pumping) && Boolean(shown), shown ? 'page visible' : 'page not visible');

    // Capture the canvas just before it becomes a JPEG. The test reads the
    // white card position and size from the real NDI frame.
    await page(ndiWin, `(() => {
      window.__wantNdiCapture = false;
      window.__ndiCapture = '';
      if (!window.__ndiHooked) {
        window.__ndiHooked = true;
        const orig = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (cb, ...args) {
          if (this.width === 1280 && this.height === 720 && window.__wantNdiCapture) {
            window.__wantNdiCapture = false;
            window.__ndiCapture = this.toDataURL('image/png');
          }
          return orig.call(this, cb, ...args);
        };
      }
      return true;
    })()`);
    const captureUntil = (want) => waitFor(async () => {
      const frame = await captureNdiFrame(ndiWin);
      return frame && want(frame) ? frame : false;
    }, 7000, 350);

    await page(ndiWin, `(() => {
      document.querySelector('#qr-mode button[data-qr="corner"]').click();
      const corner = document.getElementById('qr-corner');
      corner.value = 'bl';
      corner.dispatchEvent(new Event('change', { bubbles: true }));
      const size = document.getElementById('qr-size');
      size.value = 'small';
      size.dispatchEvent(new Event('change', { bubbles: true }));
      const cap = document.getElementById('qr-caption');
      cap.value = 'Scan to join';
      cap.dispatchEvent(new Event('input', { bubbles: true }));
      const url = document.getElementById('qr-url-toggle');
      url.checked = false;
      url.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    const ndiSmall = await captureUntil((c) =>
      c.count > 5000 && c.maxX < c.imgW / 2 && c.minY > c.imgH / 2 && c.minX < 90 && c.imgH - 1 - c.maxY < 90);
    check(
      'NDI corner QR draws a small card in the bottom-left corner',
      Boolean(ndiSmall),
      ndiSmall ? `${ndiSmall.width}x${ndiSmall.height} bright box, x ${ndiSmall.minX}-${ndiSmall.maxX}, y ${ndiSmall.minY}-${ndiSmall.maxY}` : 'no capture',
    );

    await page(ndiWin, `(() => {
      const corner = document.getElementById('qr-corner');
      corner.value = 'tr';
      corner.dispatchEvent(new Event('change', { bubbles: true }));
      const size = document.getElementById('qr-size');
      size.value = 'large';
      size.dispatchEvent(new Event('change', { bubbles: true }));
      const cap = document.getElementById('qr-caption');
      cap.value = 'Scan for lights';
      cap.dispatchEvent(new Event('input', { bubbles: true }));
      const url = document.getElementById('qr-url-toggle');
      url.checked = true;
      url.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    const ndiLarge = await captureUntil((c) =>
      c.minX > c.imgW / 2 && c.cy < c.imgH / 2 && c.minY < 90 && c.imgW - 1 - c.maxX < 90 &&
      Boolean(ndiSmall) && c.width > ndiSmall.width * 1.3 && c.height > ndiSmall.height * 1.3);
    check(
      'NDI corner QR follows corner, size, caption and address options',
      Boolean(ndiLarge),
      ndiLarge ? `${ndiLarge.width}x${ndiLarge.height} bright box, x ${ndiLarge.minX}-${ndiLarge.maxX}, y ${ndiLarge.minY}-${ndiLarge.maxY}` : 'no capture',
    );

    await sleep(300);
    const cornerA = (await api('/api/ndi')).data;
    await sleep(600);
    const cornerB = (await api('/api/ndi')).data;
    check(
      'NDI keeps sending pictures with the corner join QR',
      Boolean(cornerB?.on) && cornerB.frames > cornerA.frames + 3,
      `${cornerA?.frames} to ${cornerB?.frames} frames`,
    );

    await page(ndiWin, `document.querySelector('#qr-mode button[data-qr="full"]').click(); true`);
    await sleep(700);
    const fullA = (await api('/api/ndi')).data;
    await sleep(600);
    const fullB = (await api('/api/ndi')).data;
    check(
      'NDI keeps sending pictures with the full-screen join QR',
      Boolean(fullB?.on) && fullB.frames > fullA.frames + 3,
      `${fullA?.frames} to ${fullB?.frames} frames`,
    );
    await page(ndiWin, `document.querySelector('#qr-mode button[data-qr="off"]').click(); true`);

    // Hide the window the way a host does when another window is put in front.
    ndiWin.hide();
    const hidden = await waitFor(async () => (await page(ndiWin, `document.visibilityState`)) === 'hidden', 4000);
    await sleep(300);
    const a = (await api('/api/ndi')).data;
    await sleep(2500);
    const b = (await api('/api/ndi')).data;
    const fps = a && b ? (b.frames - a.frames) / 2.5 : 0;
    check(
      'NDI keeps sending pictures while the dashboard is hidden',
      Boolean(hidden) && Boolean(b?.on) && fps > 10,
      `${hidden ? 'page hidden' : 'page still visible'}, ${fps.toFixed(1)} fps, ${b?.width}x${b?.height}, ${b?.frames} frames`,
    );
    await sleep(4500);
    const c = (await api('/api/ndi')).data;
    check(
      'NDI stays on while the dashboard is hidden',
      Boolean(c?.on) && c.frames > b.frames + 10,
      `${c?.frames} frames, ${c?.width}x${c?.height}`,
    );
    await api('/api/ndi/stop', {});
    ndiWin.destroy();
  }

  await api('/api/quality', { quality: 'low' });
  await api('/api/video', { video: 'off' });
}

app.whenReady()
  .then(run)
  .catch((err) => {
    total += 1;
    failed += 1;
    console.error('FAIL  test run crashed: ' + (err?.stack || err));
    if (serverLog) console.error(serverLog);
  })
  .finally(() => {
    stopServer();
    console.log(`\n${total - failed}/${total} checks passed`);
    app.exit(failed ? 1 : 0);
  });
