'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { WebSocket } = require('ws');
const remote = require('../remote-server');

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// Send raw bytes, as a broken or hostile device on the Wi-Fi could, and wait for the server to drop it.
const rawUpgrade = (port, url, after) => new Promise(resolve => {
  const c = net.connect(port, '127.0.0.1', () => c.write(
    `GET ${url} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
  let got = Buffer.alloc(0);
  c.once('data', () => { if (after) c.write(after); });
  c.on('data', d => {
    got = Buffer.concat([got, d]);
    const end = got.indexOf('\r\n\r\n');
    if (end !== -1 && got[end + 4] === 0x88) c.destroy(); // the server's close frame
  });
  c.on('error', () => {});
  c.on('close', resolve);
});

const login = (port, pin) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  ws.on('open', () => ws.send(JSON.stringify({ t: 'login', pin })));
  ws.on('message', d => { resolve(JSON.parse(d)); ws.close(); });
  ws.on('error', reject);
});

test('a busy port gives an error, and the next start works', async () => {
  const busy = net.createServer();
  await new Promise(r => busy.listen(0, '0.0.0.0', r));
  const { port } = busy.address();
  assert.deepStrictEqual(await remote.start({ port, pin: '1234' }), { ok: false, error: `Port ${port} is in use` });
  await new Promise(r => busy.close(r));
  assert.strictEqual((await remote.start({ port, pin: '1234' })).ok, true);
  await remote.stop();
});

test('bad requests drop only that device', { timeout: 10000 }, async () => {
  const port = await freePort();
  assert.strictEqual((await remote.start({ port, pin: '1234' })).ok, true);
  await rawUpgrade(port, '/', Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await rawUpgrade(port, '//');
  assert.strictEqual((await login(port, '1234')).ok, true);
  await remote.stop();
});
