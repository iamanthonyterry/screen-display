// Runs the Beam server (beam/server.mjs) for the one window: certificate, process, events, controls.
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const unpacked = p => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
const BEAM_DIR = path.join(__dirname, '..', 'beam');

// The only server routes the window may call.
const ROUTES = new Set(['info', 'start', 'stop', 'clock', 'flash', 'calibrate', 'video', 'quality', 'pattern', 'color',
  'lightmode', 'command', 'device', 'prune', 'mode', 'teams/config', 'teams/shuffle', 'quiz', 'lock', 'domain']);

const portBusy = port => new Promise(resolve => {
  const s = net.createServer().once('error', () => resolve(true));
  s.listen(port, '0.0.0.0', () => s.close(() => resolve(false))); // the address the server uses: "::" would miss it on a Mac
});

function createBeam({ userData, brand, onEvent }) {
  const certDir = path.join(userData, 'beam-certs');
  const httpPort = Number(process.env.PORT_HTTP) || 8080;
  const httpsPort = Number(process.env.PORT_HTTPS) || 8443;
  const token = crypto.randomBytes(24).toString('hex');
  let child = null, stream = null, retry = null, starting = null, running = false, log = '';

  function call(method, route, body) {
    const data = method === 'POST' ? JSON.stringify(body || {}) : '';
    return new Promise(resolve => {
      const req = http.request({
        host: '127.0.0.1', port: httpPort, path: '/api/' + route, method,
        headers: { Cookie: `beam_host=${token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
      }, res => {
        let text = '';
        res.setEncoding('utf8').on('data', c => { text += c; }).on('end', () => {
          try { resolve(JSON.parse(text || '{}')); } catch { resolve({ ok: false, error: 'Bad reply from Beam' }); }
        });
      });
      req.on('error', () => resolve({ ok: false, error: 'Beam is not running' }));
      req.setTimeout(5000, () => { req.destroy(); resolve({ ok: false, error: 'Beam did not answer' }); });
      req.end(data);
    });
  }

  // The dashboard's event stream. Asking with video=1 makes this app the one that takes phone video.
  function listen() {
    clearTimeout(retry);
    const req = stream = http.get({ host: '127.0.0.1', port: httpPort, path: '/api/events?console=1&video=1', headers: { Cookie: `beam_host=${token}` } }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', c => {
        text += c;
        let end;
        while ((end = text.indexOf('\n\n')) >= 0) {
          const block = text.slice(0, end); text = text.slice(end + 2);
          const name = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
          if (name && data) try { onEvent(name, JSON.parse(data)); } catch (e) { console.error('beam event', e.message); }
        }
      });
      res.on('end', again);
    });
    const again = () => { if (stream === req && running) retry = setTimeout(listen, 1000); };
    req.on('error', again);
  }

  function ensureCert() {
    const domainFile = path.join(certDir, 'public-domain.txt');
    if (fs.existsSync(domainFile) || process.env.BEAM_PUBLIC_DOMAIN) return;
    // An existing certificate is never remade: phones have already installed its authority.
    if (fs.existsSync(path.join(certDir, 'server.crt')) && fs.existsSync(path.join(certDir, 'server.key'))) return;
    if (process.platform === 'win32') throw new Error('Beam on Windows needs your own domain and certificate. Put them in the beam-certs folder.');
    fs.mkdirSync(certDir, { recursive: true });
    const made = spawnSync('bash', [unpacked(path.join(BEAM_DIR, 'make-cert.sh'))], { cwd: userData, stdio: 'ignore', env: { ...process.env, CERT_DIR: certDir } });
    if (made.status !== 0) throw new Error('The Beam certificate could not be made.');
  }

  async function boot() {
    for (const port of [httpPort, httpsPort]) {
      // Never join a server this app did not start: it may be a show running in another copy.
      if (await portBusy(port)) throw new Error(`Another program uses port ${port}. Close the other Beam, then try again.`);
    }
    fs.mkdirSync(userData, { recursive: true });
    ensureCert();
    log = '';
    const proc = child = spawn(process.execPath, [path.join(BEAM_DIR, 'server.mjs')], {
      cwd: userData,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BEAM_CERT_DIR: certDir, BEAM_STOP_WITH_PARENT: '1', BEAM_APP_TOKEN: token, BEAM_BRAND: brand() },
      stdio: ['pipe', 'pipe', 'pipe'], // stdin closes if this app dies, and the server then stops
    });
    proc.stdout.on('data', () => {});
    proc.stderr.on('data', d => { log = (log + d).slice(-600); process.stderr.write(`[beam] ${d}`); });
    proc.on('exit', () => {
      if (child !== proc) return;
      child = null;
      const was = running;
      running = false;
      stream?.destroy();
      onEvent('down', {});
      if (was) retry = setTimeout(() => api.start().catch(e => onEvent('down', { error: e.message })), 1000);
    });
    for (let i = 0; i < 100 && child === proc; i++) {
      const info = await call('GET', 'info');
      if (info.setupUrl && child === proc) { running = true; listen(); onEvent('up', info); return info; }
      await new Promise(r => setTimeout(r, 200));
    }
    api.stop();
    throw new Error(log.trim() || 'The Beam server did not start.');
  }

  const api = {
    start() {
      if (running) return call('GET', 'info');
      starting ||= boot().finally(() => { starting = null; });
      return starting;
    },
    async stop() {
      const proc = child;
      clearTimeout(retry);
      running = false; child = null;
      stream?.destroy(); stream = null;
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        await new Promise(resolve => { proc.once('exit', resolve); proc.kill(); setTimeout(resolve, 2000).unref(); });
      }
      onEvent('down', {});
    },
    async restart() { await api.stop(); return api.start(); },
    // For the window: a POST with a body, or a GET without.
    request(route, body) {
      if (!ROUTES.has(route)) throw new Error('Not allowed');
      return call(body === undefined ? 'GET' : 'POST', route, body);
    },
    post: (route, body) => call('POST', route, body),
    httpPort, certDir,
  };
  return api;
}

module.exports = { createBeam };
