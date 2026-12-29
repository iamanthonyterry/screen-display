'use strict';
// LAN hub: serves the viewer page over HTTP and relays WebSocket messages between
// the host window (the Electron renderer) and PIN-authenticated browser viewers.
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const MAX_VIEWER_MSG = 64 * 1024;
const MAX_FAILS = 5;
const BLOCK_MS = 60 * 1000;

let srv = null;

// 2.0 keeps only a hash of the PIN; 1.x passes the PIN itself.
const pinOk = (pin, saved) => typeof saved === 'string' ? safeEq(pin, saved)
  : /^\d{4,8}$/.test(pin) && safeEq(crypto.scryptSync(pin, saved.salt, 32).toString('hex'), saved.hash);

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function lanUrls(port, secure) {
  if (secure) return [`https://${secure.domain}:${port}`];
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${port}`);
  }
  return out;
}

const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

// html: the viewer page to serve in place of remote.html.
// secure: { cert, key, domain } serves viewers over HTTPS; the host then uses its own port on this computer only.
function start({ port, pin }, html, secure) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return Promise.resolve({ ok: false, error: 'Invalid port' });
  const hashed = typeof pin?.hash === 'string' && typeof pin?.salt === 'string';
  if (!hashed && (typeof pin !== 'string' || !/^\d{4,8}$/.test(pin))) return Promise.resolve({ ok: false, error: 'PIN must be 4–8 digits' });
  const reply = s => ({ ok: true, port, token: s.token, urls: lanUrls(port, secure), hostPort: s.local ? s.local.address().port : port });

  if (srv && srv.port === port && srv.cert === (secure?.cert || '')) {
    // a new PIN signs out everyone who knew the old one
    if (JSON.stringify(srv.pin) !== JSON.stringify(pin)) for (const v of srv.viewers.values()) v.ws.close(4004, 'PIN changed');
    srv.pin = pin;
    if (html) srv.page = html;
    return Promise.resolve(reply(srv));
  }

  return stop().then(() => new Promise(resolve => {
    const s = { port, pin, cert: secure?.cert || '', page: html || fs.readFileSync(path.join(__dirname, 'remote.html')), token: crypto.randomBytes(24).toString('hex'), host: null, viewers: new Map(), fails: new Map(), seq: 0 };

    const serve = (req, res) => {
      if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(s.page);
      } else {
        res.writeHead(404); res.end();
      }
    };
    s.server = secure ? https.createServer({ cert: secure.cert, key: secure.key }, serve) : http.createServer(serve);
    if (secure) s.local = http.createServer();
    s.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    for (const server of [s.server, s.local]) server?.on('upgrade', (req, socket, head) => s.wss.handleUpgrade(req, socket, head, ws => s.wss.emit('connection', ws, req)));

    s.wss.on('connection', (ws, req) => {
      ws.on('error', () => {}); // a bad frame closes this socket only
      req.socket.setNoDelay(true);
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      let url; try { url = new URL(req.url, 'http://x'); } catch { return ws.close(); }
      if (url.searchParams.get('role') === 'host') return onHost(s, ws, url.searchParams.get('token') || '');
      onViewer(s, ws, req);
    });

    s.ping = setInterval(() => {
      for (const ws of s.wss.clients) {
        if (!ws.alive) { ws.terminate(); continue; }
        ws.alive = false; ws.ping();
      }
    }, 15000);

    s.server.once('error', e => {
      clearInterval(s.ping);
      resolve({ ok: false, error: e.code === 'EADDRINUSE' ? `Port ${port} is in use` : e.message });
    });
    s.server.listen(port, '0.0.0.0', () => {
      s.server.on('error', () => {});
      const done = () => { srv = s; resolve(reply(s)); };
      if (s.local) s.local.listen(0, '127.0.0.1', done); else done();
    });
  }));
}

function onHost(s, ws, token) {
  if (!safeEq(token, s.token)) return ws.close(4001, 'bad token');
  if (s.host) s.host.close(4002, 'replaced');
  s.host = ws;
  for (const v of s.viewers.values()) if (v.authed) send(v.ws, { t: 'host', online: true });
  for (const [id, v] of s.viewers) if (v.authed) send(ws, { t: 'join', id });

  ws.on('message', data => {
    let m; try { m = JSON.parse(data); } catch { return; }
    const { to, except, ...rest } = m;
    const out = JSON.stringify(rest);
    if (to) {
      const v = s.viewers.get(to);
      if (v && v.authed && v.ws.readyState === 1) v.ws.send(out);
    } else {
      for (const [id, v] of s.viewers) if (v.authed && id !== except && v.ws.readyState === 1) v.ws.send(out);
    }
  });
  ws.on('close', () => {
    if (s.host !== ws) return;
    s.host = null;
    for (const v of s.viewers.values()) if (v.authed) send(v.ws, { t: 'host', online: false });
  });
}

function onViewer(s, ws, req) {
  const origin = req.headers.origin;
  if (origin) {
    let h = null; try { h = new URL(origin).host; } catch {}
    if (h !== req.headers.host) return ws.close(4003, 'bad origin'); // blocks other websites from connecting
  }
  const ip = req.socket.remoteAddress;
  const v = { ws, authed: false, id: null };
  const timer = setTimeout(() => { if (!v.authed) ws.close(); }, 10000);

  ws.on('message', (data, isBinary) => {
    if (isBinary || data.length > MAX_VIEWER_MSG) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;

    if (!v.authed) {
      if (m.t !== 'login') return;
      const f = s.fails.get(ip) || { n: 0, until: 0 };
      if (Date.now() < f.until) return send(ws, { t: 'auth', ok: false, error: 'Too many attempts — wait a minute' });
      if (typeof m.pin === 'string' && pinOk(m.pin, s.pin)) {
        s.fails.delete(ip);
        v.authed = true; v.id = 'c' + (++s.seq);
        clearTimeout(timer);
        s.viewers.set(v.id, v);
        send(ws, { t: 'auth', ok: true, id: v.id, host: !!s.host });
        send(s.host, { t: 'join', id: v.id });
      } else {
        f.n++;
        if (f.n >= MAX_FAILS) { f.n = 0; f.until = Date.now() + BLOCK_MS; }
        s.fails.set(ip, f);
        send(ws, { t: 'auth', ok: false, error: 'Wrong PIN' });
      }
      return;
    }
    if (m.t === 'login') return;
    delete m.to; delete m.except;
    m.from = v.id;
    send(s.host, m);
  });
  ws.on('close', () => {
    clearTimeout(timer);
    if (v.authed) { s.viewers.delete(v.id); send(s.host, { t: 'leave', id: v.id }); }
  });
}

function stop() {
  const s = srv;
  srv = null;
  if (!s) return Promise.resolve();
  clearInterval(s.ping);
  for (const ws of s.wss.clients) ws.terminate();
  return new Promise(r => { s.wss.close(); s.local?.close(); s.local?.closeAllConnections(); s.server.close(() => r()); s.server.closeAllConnections(); });
}

module.exports = { start, stop };
