'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { WebSocket } = require('ws');
const control = require('../control-server');
const P = require('../control-protocol');

const KEY = 'ABCD-EFGH-JKMN';

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// A client that keeps every message, and can wait for the next one of a kind.
function connect(port, opts = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${opts.path || '/control'}`, opts.headers ? { headers: opts.headers } : undefined);
  const got = [];
  const waiters = [];
  ws.on('message', d => {
    const m = JSON.parse(d);
    got.push(m);
    for (const w of [...waiters]) if (w.test(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const next = test => new Promise((resolve, reject) => {
    const found = got.find(test);
    if (found) { got.splice(got.indexOf(found), 1); return resolve(found); }
    const w = { test, resolve: m => { got.splice(got.indexOf(m), 1); resolve(m); } };
    waiters.push(w);
    ws.once('close', (code) => reject(new Error('closed ' + code)));
  });
  const closed = new Promise(resolve => ws.on('close', code => resolve(code)));
  ws.on('error', () => {});
  return { ws, got, next, closed, send: m => ws.send(JSON.stringify(m)) };
}

async function pair(port, key = KEY) {
  const c = connect(port);
  const hello = await c.next(m => m.t === 'hello');
  c.send({ t: 'auth', client: 'Canopy', name: 'Test Mac', proof: P.proof(key, hello.nonce) });
  const auth = await c.next(m => m.t === 'auth');
  return { c, hello, auth };
}

async function startServer(extra = {}) {
  const port = await freePort();
  const seen = [];
  const r = await control.start({
    port, key: KEY, info: { app: 'Lifepoint Screen Display', name: 'Test', version: '1.1.1' },
    getStatus: () => ({ canvas: { open: false } }),
    onCommand: async cmd => { seen.push(cmd); return cmd.c === 'ink.clear' ? { ok: true, already: true } : { ok: true }; },
    ...extra,
  });
  assert.strictEqual(r.ok, true);
  return { port, seen };
}

test('a bad key or port does not start', async () => {
  assert.strictEqual((await control.start({ port: 80, key: KEY })).ok, false);
  assert.strictEqual((await control.start({ port: 9000, key: 'short' })).ok, false);
});

test('the right key pairs, gets the status and runs commands', { timeout: 10000 }, async () => {
  const { port, seen } = await startServer();
  const { c, hello, auth } = await pair(port);
  assert.strictEqual(hello.protocol, P.PROTOCOL);
  assert.strictEqual(hello.app, 'Lifepoint Screen Display');
  assert.strictEqual(auth.ok, true);
  assert.deepStrictEqual((await c.next(m => m.t === 'status')).status, { canvas: { open: false } });
  assert.deepStrictEqual(control.clients().map(k => [k.app, k.name]), [['Canopy', 'Test Mac']]);

  c.send({ t: 'cmd', id: 'a', c: 'pen.set', pen: 2, junk: 'x' });
  assert.deepStrictEqual(await c.next(m => m.t === 'result' && m.id === 'a'), { t: 'result', id: 'a', ok: true });
  assert.deepStrictEqual(seen[0], { c: 'pen.set', pen: 2 });

  c.send({ t: 'cmd', id: 'b', c: 'ink.clear' });
  assert.deepStrictEqual(await c.next(m => m.id === 'b'), { t: 'result', id: 'b', ok: true, already: true });

  c.send({ t: 'cmd', id: 'c', c: 'rm.everything' });
  assert.deepStrictEqual(await c.next(m => m.id === 'c'), { t: 'result', id: 'c', ok: false, error: 'Unknown command' });

  control.sendEvent('ink.cleared');
  assert.strictEqual((await c.next(m => m.t === 'event')).name, 'ink.cleared');

  c.send({ t: 'ping' });
  await c.next(m => m.t === 'pong');
  c.ws.close();
  await control.stop();
});

test('a wrong key is refused and nothing runs', { timeout: 10000 }, async () => {
  const { port, seen } = await startServer();
  const c = connect(port);
  const hello = await c.next(m => m.t === 'hello');
  c.send({ t: 'cmd', id: 'x', c: 'ink.clear' }); // before pairing: ignored
  c.send({ t: 'auth', proof: P.proof('ABCD-EFGH-JKMP', hello.nonce) });
  assert.deepStrictEqual(await c.next(m => m.t === 'auth'), { t: 'auth', ok: false, error: 'Wrong pairing key' });
  assert.strictEqual(await c.closed, 4001);
  assert.deepStrictEqual(seen, []);
  assert.deepStrictEqual(control.clients(), []);
  await control.stop();
});

test('five wrong keys block that address for a minute', { timeout: 15000 }, async () => {
  const { port } = await startServer();
  for (let i = 0; i < 5; i++) {
    const { auth } = await pair(port, 'ABCD-EFGH-JKMP');
    assert.strictEqual(auth.ok, false);
  }
  const { auth } = await pair(port);
  assert.deepStrictEqual(auth, { t: 'auth', ok: false, error: 'Too many wrong keys. Wait a minute.' });
  await control.stop();
});

test('web pages and other paths are turned away', { timeout: 10000 }, async () => {
  const { port } = await startServer();
  assert.strictEqual(await connect(port, { headers: { Origin: 'http://evil.example' } }).closed, 4003);
  assert.strictEqual(await connect(port, { path: '/' }).closed, 4004);
  await control.stop();
});

test('preview frames go only to clients that asked, at their rate', { timeout: 10000 }, async () => {
  const { port } = await startServer();
  const a = (await pair(port)).c, b = (await pair(port)).c;
  assert.strictEqual(control.previewWanted(), null);
  a.send({ t: 'cmd', id: 'p', c: 'preview.start', fps: 1, width: 320 });
  await a.next(m => m.id === 'p');
  assert.deepStrictEqual(control.previewWanted(), { fps: 1, width: 320 });
  control.sendPreview(Buffer.from([0xff, 0xd8, 0xff]), 320, 180);
  control.sendPreview(Buffer.from([0xff, 0xd8, 0xff]), 320, 180); // too soon for 1 fps: dropped
  const f = await a.next(m => m.t === 'preview');
  assert.strictEqual(f.jpeg, Buffer.from([0xff, 0xd8, 0xff]).toString('base64'));
  assert.deepStrictEqual([f.w, f.h], [320, 180]);
  await new Promise(r => setTimeout(r, 200));
  b.send({ t: 'ping' });
  await b.next(m => m.t === 'pong');
  a.send({ t: 'ping' });
  await a.next(m => m.t === 'pong');
  assert.ok(!b.got.some(m => m.t === 'preview'), 'b did not ask for a preview');
  assert.ok(!a.got.some(m => m.t === 'preview'), 'the second frame came too soon for 1 fps');
  a.send({ t: 'cmd', id: 'q', c: 'preview.stop' });
  await a.next(m => m.id === 'q');
  assert.strictEqual(control.previewWanted(), null);
  await control.stop();
});
