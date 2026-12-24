'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const BEAM = path.join(__dirname, '..', 'beam');
const skip = process.platform === 'win32' ? 'needs bash and openssl' : false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 12000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await fn();
    if (v) return v;
  }
  return false;
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

function setup(t, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('bash', [path.join(BEAM, 'make-cert.sh'), '10.1.1.1'], { env: { ...process.env, CERT_DIR: dir }, stdio: 'ignore' });
  const env = { ...process.env, PORT_HTTP: String(port), PORT_HTTPS: String(port + 1), BEAM_CERT_DIR: dir, BEAM_STATE_FILE: '' };
  delete env.HOST_IP;
  const info = () => fetch(`http://127.0.0.1:${port}/api/info`).then(r => r.json()).catch(() => null);
  return { dir, env, info };
}

test('the join code and certificate follow a Wi-Fi change', { skip }, async t => {
  const { dir, env, info } = setup(t, 19481);
  // Give the server a pretend network that this test can change.
  const net = path.join(dir, 'net.json');
  const fake = path.join(dir, 'fake-net.mjs');
  const use = (...ips) => {
    fs.writeFileSync(net + '.new', JSON.stringify(Object.fromEntries(ips.map((address, i) => ['en' + i, [{ family: 'IPv4', internal: false, address }]]))));
    fs.renameSync(net + '.new', net);
  };
  fs.writeFileSync(fake, `import os from 'node:os'; import fs from 'node:fs';
    os.networkInterfaces = () => JSON.parse(fs.readFileSync(${JSON.stringify(net)}, 'utf8'));`);
  use('10.1.1.1');
  const child = spawn(process.execPath, ['--import', fake, path.join(BEAM, 'server.mjs')], { env, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  assert.strictEqual((await until(info)).setupUrl, 'http://10.1.1.1:19481/join');

  const seen = [];
  const events = await fetch('http://127.0.0.1:19481/api/events?console=1');
  (async () => { for await (const part of events.body) seen.push(Buffer.from(part).toString()); })().catch(() => {});

  use('10.2.2.2', '10.1.1.1'); // a second network, while the first still works
  await sleep(3500);
  assert.strictEqual((await info()).lanIp, '10.1.1.1');
  use(); // offline for a moment
  await sleep(3500);
  assert.strictEqual((await info()).lanIp, '10.1.1.1');

  use('10.3.3.3');
  assert.ok(await until(async () => (await info()).setupUrl === 'http://10.3.3.3:19481/join'));
  assert.ok(await until(() => /event: network\ndata: .*10\.3\.3\.3/.test(seen.join(''))), 'dashboard is told');
  const cert = await new Promise((resolve, reject) => {
    const s = tls.connect(19482, '127.0.0.1', { rejectUnauthorized: false }, () => { resolve(s.getPeerX509Certificate()); s.end(); });
    s.on('error', reject);
  });
  assert.ok(cert.checkIP('10.3.3.3'), 'the running server uses the new certificate');
});

test('the server stops when the app is force-quit', { skip }, async t => {
  const { env, info } = setup(t, 19491);
  // Stand-in for the app: starts the server the way main.js does, then gets killed.
  const parent = spawn(process.execPath, ['-e', `
    const c = require('child_process').spawn(process.execPath, [${JSON.stringify(path.join(BEAM, 'server.mjs'))}], { stdio: ['pipe', 'pipe', 'pipe'] });
    c.stdout.resume(); c.stderr.resume(); console.log(c.pid);`], { env: { ...env, HOST_IP: '127.0.0.1', BEAM_STOP_WITH_PARENT: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const pid = Number(await new Promise(r => parent.stdout.once('data', r)));
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  assert.ok(await until(info));
  parent.kill('SIGKILL');
  assert.ok(await until(() => !alive(pid), 5000));
});
