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

test('a certificate that stopped working keeps its domain, so a new one can be uploaded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-old-'));
  fs.writeFileSync(path.join(dir, 'public-domain.txt'), 'show.example.com\n');
  fs.writeFileSync(path.join(dir, 'server.crt'), 'broken');
  const s = cert.status(dir);
  assert.deepStrictEqual([s.domain, !!s.error, cert.load(dir).cert], ['show.example.com', true, undefined]);
});

// An own authority stands in for a public one, through NODE_EXTRA_CA_CERTS.
test('with a certificate the dashboard opens encrypted and its cookie is Secure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-pub-'));
  const openssl = args => assert.strictEqual(require('child_process').spawnSync('openssl', args, { cwd: dir, stdio: 'ignore' }).status, 0, 'openssl ' + args[0]);
  fs.writeFileSync(path.join(dir, 'ext'), 'subjectAltName=DNS:show.example.com\n');
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Test CA', '-keyout', 'ca.key', '-out', 'ca.pem']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=show.example.com', '-keyout', 'server.key', '-out', 'csr']);
  openssl(['x509', '-req', '-in', 'csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'ext', '-out', 'server.crt']);
  fs.writeFileSync(path.join(dir, 'public-domain.txt'), 'show.example.com\n');
  const server = require('child_process').spawn('node', [path.join(__dirname, '../../beam/server.mjs')], {
    stdio: 'ignore', env: { ...process.env, BEAM_CERT_DIR: dir, BEAM_STATE_FILE: '', BEAM_QUIZ_RESULTS_FILE: '', PORT_HTTP: '19788', PORT_HTTPS: '19789', HOST_IP: '127.0.0.1', NODE_EXTRA_CA_CERTS: path.join(dir, 'ca.pem') },
  });
  const ask = (route, body) => new Promise((resolve, reject) => {
    const req = require('https').request({ host: '127.0.0.1', port: 19789, path: route, method: body ? 'POST' : 'GET', rejectUnauthorized: false, agent: false, headers: { Host: 'show.example.com', 'Content-Type': 'application/json' } }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', c => { text += c; }).on('end', () => resolve({ text, cookie: String(res.headers['set-cookie'] || '') }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  try {
    let page;
    for (let i = 0; i < 100 && !page; i++) page = await ask('/console').catch(() => new Promise(r => setTimeout(r, 100)));
    assert.ok(page?.text.includes('console.js'), 'no dashboard over HTTPS');
    assert.ok(!(await ask('/')).text.includes('console.js'), 'phones get the join page');
    await new Promise((resolve, reject) => { // the laptop sets the first PIN
      const req = require('http').request({ host: '127.0.0.1', port: 19788, path: '/api/lock', method: 'POST' }, res => res.resume().on('end', resolve));
      req.on('error', reject);
      req.end(JSON.stringify({ pin: '1357' }));
    });
    const unlocked = await ask('/api/unlock', { pin: '1357' });
    assert.ok(unlocked.cookie.includes('beam_host=') && unlocked.cookie.includes('Secure'), unlocked.cookie);
  } finally {
    server.kill();
  }
});
