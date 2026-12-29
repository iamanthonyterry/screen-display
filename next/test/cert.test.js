const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cert = require('../cert');
const pins = require('../pin');
const store = require('../store');

test('a certificate that phones would not trust is refused and nothing is written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-cert-'));
  assert.deepStrictEqual(cert.status(dir), { domain: '', expires: 0, error: '' });
  assert.strictEqual((await cert.save(dir, 'show.example.com', 'junk', 'junk')).ok, false);
  assert.strictEqual((await cert.save(dir, 'laptop.local', 'junk', 'junk')).ok, false);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('a PIN is stored only as a hash, also one carried over in plain text', () => {
  const { remotePin } = store.cleanCanvas({ remotePin: '246810' });
  assert.ok(pins.isHash(remotePin) && !JSON.stringify(remotePin).includes('246810'));
  assert.ok(pins.matches('246810', remotePin));
  assert.ok(!pins.matches('246811', remotePin));
  assert.deepStrictEqual(store.cleanCanvas({ remotePin }).remotePin, remotePin); // saving again keeps it
  assert.strictEqual(store.cleanCanvas({ remotePin: 'abc' }).remotePin, undefined);
});

test('with a certificate the drawing remote is encrypted only, and a new PIN signs viewers out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-tls-'));
  const made = require('child_process').spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=show.example.com',
    '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c')], { stdio: 'ignore' });
  assert.strictEqual(made.status, 0, 'openssl is needed for this test');
  const WebSocket = require('ws');
  const remote = require('../../remote-server');
  const secure = { cert: fs.readFileSync(path.join(dir, 'c')), key: fs.readFileSync(path.join(dir, 'k')), domain: 'show.example.com' };
  secure.cert = String(secure.cert);
  const port = 19787;
  const r = await remote.start({ port, pin: pins.hashPin('1357') }, '<p>page</p>', secure);
  try {
    assert.deepStrictEqual([r.ok, r.urls], [true, [`https://show.example.com:${port}`]]);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`)); // plain HTTP is not answered
    const ws = new WebSocket(`wss://127.0.0.1:${port}/`, { rejectUnauthorized: false });
    const next = event => new Promise(res => ws.once(event, res));
    await next('open');
    ws.send(JSON.stringify({ t: 'login', pin: '1357' }));
    assert.strictEqual(JSON.parse(await next('message')).ok, true);
    const closed = next('close');
    await remote.start({ port, pin: pins.hashPin('2468') }, undefined, secure);
    assert.strictEqual(await closed, 4004);
    const host = new WebSocket(`ws://127.0.0.1:${r.hostPort}/?role=host&token=${r.token}`);
    await new Promise((res, rej) => { host.once('open', res); host.once('error', rej); });
    host.close();
  } finally {
    await remote.stop();
  }
});
