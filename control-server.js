'use strict';
// The Canopy control connection: a WebSocket on the local network where a show controller that knows the
// pairing key reads Screen Display's status, gets events and a preview picture, and sends commands.
// What a command does is up to main.js (onCommand); this file only carries messages. Protocol:
// control-protocol.js and docs/canopy-control.md.

const http = require('http');
const { WebSocketServer } = require('ws');
const P = require('./control-protocol');

const MAX_MSG = 64 * 1024;
const MAX_FAILS = 5;
const BLOCK_MS = 60 * 1000;
const AUTH_MS = 10 * 1000;
const MAX_CLIENTS = 8;

let srv = null;

const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

function clientList(s) {
  return [...s.clients.values()].filter(c => c.authed).map(c => ({ id: c.id, name: c.name, app: c.app, ip: c.ip, since: c.since }));
}

function start(opts) {
  const { port, key, info = {}, onCommand, getStatus, onClients } = opts || {};
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return Promise.resolve({ ok: false, error: 'Invalid port' });
  if (!P.isKey(key)) return Promise.resolve({ ok: false, error: 'Invalid pairing key' });

  return stop().then(() => new Promise(resolve => {
    const s = {
      port, key: P.normalizeKey(key), info, onCommand, getStatus, onClients: onClients || (() => {}),
      clients: new Map(), fails: new Map(), seq: 0,
    };
    s.server = http.createServer((req, res) => {
      if (req.method === 'GET' && (req.url === '/' || req.url === '/info')) {
        // Enough to show in a list of found computers; nothing about the show.
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ app: info.app || '', name: info.name || '', version: info.version || '', protocol: P.PROTOCOL }));
      } else {
        res.writeHead(404); res.end();
      }
    });
    s.wss = new WebSocketServer({ server: s.server, maxPayload: MAX_MSG });
    s.wss.on('error', () => {});
    s.wss.on('connection', (ws, req) => onConnection(s, ws, req));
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
      srv = s;
      resolve({ ok: true, port });
    });
  }));
}

function onConnection(s, ws, req) {
  ws.on('error', () => {});
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  // A web page can open WebSockets to any address. Show controllers send no Origin; browsers always do.
  if (req.headers.origin) return ws.close(4003, 'browsers are not allowed');
  let url; try { url = new URL(req.url, 'http://x'); } catch { return ws.close(); }
  if (url.pathname !== '/control') return ws.close(4004, 'unknown path');
  if (s.clients.size >= MAX_CLIENTS) return ws.close(4005, 'too many connections');

  const ip = req.socket.remoteAddress;
  const c = { id: 'k' + (++s.seq), ws, ip, authed: false, nonce: P.newNonce(), name: '', app: '', since: 0, preview: null };
  s.clients.set(c.id, c);
  const timer = setTimeout(() => { if (!c.authed) ws.close(4001, 'no pairing key'); }, AUTH_MS);
  send(ws, { t: 'hello', app: s.info.app || '', name: s.info.name || '', version: s.info.version || '', protocol: P.PROTOCOL, nonce: c.nonce });

  ws.on('message', (data, isBinary) => {
    if (isBinary || data.length > MAX_MSG) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (!c.authed) return onAuth(s, c, m, timer);
    onMessage(s, c, m);
  });
  ws.on('close', () => {
    clearTimeout(timer);
    s.clients.delete(c.id);
    if (c.authed) s.onClients(clientList(s));
  });
}

function onAuth(s, c, m, timer) {
  if (m.t !== 'auth') return;
  const f = s.fails.get(c.ip) || { n: 0, until: 0 };
  if (Date.now() < f.until) {
    send(c.ws, { t: 'auth', ok: false, error: 'Too many wrong keys. Wait a minute.' });
    return c.ws.close(4002, 'wait');
  }
  if (!P.proofMatches(s.key, c.nonce, m.proof)) {
    f.n++;
    if (f.n >= MAX_FAILS) { f.n = 0; f.until = Date.now() + BLOCK_MS; }
    s.fails.set(c.ip, f);
    send(c.ws, { t: 'auth', ok: false, error: 'Wrong pairing key' });
    return c.ws.close(4001, 'wrong key');
  }
  s.fails.delete(c.ip);
  clearTimeout(timer);
  c.authed = true;
  c.since = Date.now();
  c.name = typeof m.name === 'string' ? m.name.slice(0, 80) : '';
  c.app = typeof m.client === 'string' ? m.client.slice(0, 40) : '';
  send(c.ws, { t: 'auth', ok: true });
  Promise.resolve(s.getStatus ? s.getStatus() : null).then(st => { if (st) send(c.ws, { t: 'status', status: st }); });
  s.onClients(clientList(s));
}

async function onMessage(s, c, m) {
  if (m.t === 'ping') return send(c.ws, { t: 'pong' });
  if (m.t !== 'cmd') return;
  const id = typeof m.id === 'string' || typeof m.id === 'number' ? String(m.id).slice(0, 64) : '';
  const reply = r => send(c.ws, { t: 'result', id, ...r });
  const n = P.normalizeCommand(m);
  if (!n.ok) return reply({ ok: false, error: n.error });
  const cmd = n.cmd;
  if (n.to === 'client') {
    if (cmd.c === 'status.get') {
      const st = s.getStatus ? await s.getStatus() : null;
      if (st) send(c.ws, { t: 'status', status: st });
      return reply({ ok: true });
    }
    if (cmd.c === 'preview.start') {
      const already = Boolean(c.preview && c.preview.fps === cmd.fps && c.preview.width === cmd.width);
      c.preview = { fps: cmd.fps, width: cmd.width, last: 0 };
      s.onClients(clientList(s));
      return reply(already ? { ok: true, already: true } : { ok: true });
    }
    if (cmd.c === 'preview.stop') {
      const already = !c.preview;
      c.preview = null;
      s.onClients(clientList(s));
      return reply(already ? { ok: true, already: true } : { ok: true });
    }
  }
  let r;
  try { r = await s.onCommand(cmd, { id: c.id, name: c.name }); } catch (e) { r = { ok: false, error: (e && e.message) || 'Failed' }; }
  reply(r && typeof r === 'object' ? { ok: Boolean(r.ok), ...(r.error ? { error: String(r.error) } : {}), ...(r.already ? { already: true } : {}) } : { ok: false, error: 'No answer' });
}

function broadcast(m) {
  if (!srv) return;
  for (const c of srv.clients.values()) if (c.authed) send(c.ws, m);
}

function sendStatus(status) { broadcast({ t: 'status', status }); }
function sendEvent(name, detail) { broadcast({ t: 'event', name, ...(detail ? { detail } : {}), at: Date.now() }); }

// What the clients that want a preview want: the most frames and the widest picture any one asked for.
function previewWanted() {
  if (!srv) return null;
  let want = null;
  for (const c of srv.clients.values()) {
    if (!c.authed || !c.preview) continue;
    want = want ? { fps: Math.max(want.fps, c.preview.fps), width: Math.max(want.width, c.preview.width) } : { fps: c.preview.fps, width: c.preview.width };
  }
  return want;
}

// A JPEG frame. Each client gets it at no more than the frame rate it asked for, and only when its socket
// has room, so a slow Wi-Fi drops frames instead of building up a queue.
function sendPreview(jpeg, w, h) {
  if (!srv) return;
  const now = Date.now();
  let msg = null;
  for (const c of srv.clients.values()) {
    if (!c.authed || !c.preview || c.ws.readyState !== 1) continue;
    if (now - c.preview.last < 1000 / c.preview.fps - 20) continue;
    if (c.ws.bufferedAmount > 512 * 1024) continue;
    c.preview.last = now;
    msg = msg || JSON.stringify({ t: 'preview', jpeg: jpeg.toString('base64'), w, h, at: now });
    c.ws.send(msg);
  }
}

function clients() { return srv ? clientList(srv) : []; }
function running() { return srv ? { port: srv.port } : null; }

function stop() {
  const s = srv;
  srv = null;
  if (!s) return Promise.resolve();
  clearInterval(s.ping);
  for (const ws of s.wss.clients) ws.terminate();
  s.onClients([]);
  return new Promise(r => { s.wss.close(); s.server.close(() => r()); s.server.closeAllConnections(); });
}

module.exports = { start, stop, sendStatus, sendEvent, sendPreview, previewWanted, clients, running };
