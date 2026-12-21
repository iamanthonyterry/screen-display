// Public-domain HTTPS settings.
// The domain comes from BEAM_PUBLIC_DOMAIN or from public-domain.txt in the
// certificate folder. In this mode the server uses a certificate that phones
// already trust and never makes or renews a local certificate.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const tls = require('node:tls');
const { domainToASCII } = require('node:url');
const { X509Certificate, createPrivateKey } = require('node:crypto');

const PUBLIC_DOMAIN_FILE = 'public-domain.txt';
const CERT_FILE = 'server.crt';
const KEY_FILE = 'server.key';
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function publicDomainFile(certDir) {
  return path.join(certDir, PUBLIC_DOMAIN_FILE);
}

function certFile(certDir) {
  return path.join(certDir, CERT_FILE);
}

function keyFile(certDir) {
  return path.join(certDir, KEY_FILE);
}

function normalizePublicDomain(value) {
  const text = String(value ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  if (!text) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || text.includes('/') || text.includes(':') || /\s/.test(text)) {
    throw new Error('Use only the domain name, with no https://, port, or path. Example: show.example.com');
  }
  const ascii = domainToASCII(text.replace(/\.$/, '').toLowerCase());
  if (!ascii) {
    throw new Error('Use a domain name from a public DNS zone. Example: show.example.com');
  }
  if (ascii === 'localhost' || ascii.endsWith('.localhost') || ascii.endsWith('.local')) {
    throw new Error('Use a public domain name, not localhost or a .local name.');
  }
  const labels = ascii.split('.');
  if (
    ascii.length > 253 || labels.length < 2 || labels.some((label) => !LABEL.test(label)) ||
    /^\d+$/.test(labels[labels.length - 1]) || labels.every((label) => /^\d+$/.test(label))
  ) {
    throw new Error('Use a domain name from a public DNS zone. Example: show.example.com');
  }
  return ascii;
}

// Returns { domain, source, error }. No setting means local certificate mode.
// A public-domain.txt that exists but is empty or unreadable is an error, so
// it can never fall back to local mode and overwrite a public certificate.
function readPublicDomain(certDir, env = process.env) {
  let raw = '';
  let source = '';
  const envRaw = String(env.BEAM_PUBLIC_DOMAIN ?? '');
  if (envRaw.trim()) {
    raw = envRaw;
    source = 'BEAM_PUBLIC_DOMAIN';
  } else if (certDir) {
    const file = publicDomainFile(certDir);
    let fileRaw;
    try {
      fileRaw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        return {
          domain: '',
          source: file,
          error: `${PUBLIC_DOMAIN_FILE} cannot be read (${err?.code || err?.message || 'unknown error'}). Fix the file or remove it to use a local certificate.`,
        };
      }
    }
    if (fileRaw !== undefined) {
      if (!fileRaw.trim()) {
        return {
          domain: '',
          source: file,
          error: `${PUBLIC_DOMAIN_FILE} is empty. Put only your domain in it, or remove it to use a local certificate.`,
        };
      }
      raw = fileRaw;
      source = file;
    }
  }
  if (!raw) return { domain: '', source: '', error: '' };
  try {
    return { domain: normalizePublicDomain(raw), source, error: '' };
  } catch (err) {
    return { domain: '', source, error: err.message };
  }
}

// Save the three public-domain files together. Keep the old files as backups
// until all three new files are in place, so a failed save does not leave a
// mixed set of certificate, key and domain.
async function writePublicSettings(certDir, { cert, key, domain }) {
  await fsp.mkdir(certDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const files = [
    { target: certFile(certDir), data: cert, mode: 0o644 },
    { target: keyFile(certDir), data: key, mode: 0o600 },
    { target: publicDomainFile(certDir), data: `${domain}\n`, mode: 0o644 },
  ];
  const temps = [];
  const backups = [];
  try {
    for (let i = 0; i < files.length; i += 1) {
      const tmp = `${files[i].target}.tmp-${stamp}-${i}`;
      await fsp.writeFile(tmp, files[i].data, { mode: files[i].mode });
      temps.push(tmp);
    }
    for (let i = 0; i < files.length; i += 1) {
      const target = files[i].target;
      const backup = `${target}.bak-${stamp}-${i}`;
      let had = false;
      try {
        await fsp.rename(target, backup);
        had = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      backups.push({ target, backup, had });
      await fsp.rename(temps[i], target);
      temps[i] = '';
    }
    for (const b of backups) {
      if (b.had) await fsp.unlink(b.backup).catch(() => {});
    }
  } catch (err) {
    for (const b of backups) {
      try {
        if (b.had) await fsp.rename(b.backup, b.target);
        else await fsp.unlink(b.target);
      } catch {
        /* best effort */
      }
    }
    for (const tmp of temps) {
      if (tmp) await fsp.unlink(tmp).catch(() => {});
    }
    throw err;
  }
}

// Check what phones need from a public certificate: the name, the dates, and a
// matching private key. This only reads values and never changes the files.
function verifyPublicCert({ cert, key, domain, now = Date.now() }) {
  let x509;
  try {
    x509 = new X509Certificate(cert);
  } catch (err) {
    return { ok: false, error: `The public certificate cannot be read: ${err.message}` };
  }
  const names = String(x509.subjectAltName || '').split(/,\s*/).filter((name) => name.startsWith('DNS:'));
  if (!names.length) {
    return { ok: false, error: `The public certificate has no DNS name entry for ${domain}.` };
  }
  let matched = '';
  try {
    matched = x509.checkHost(domain);
  } catch {
    matched = '';
  }
  if (!matched) {
    return { ok: false, error: `The public certificate does not cover ${domain}.` };
  }
  const from = new Date(x509.validFrom).getTime();
  const to = new Date(x509.validTo).getTime();
  if (Number.isFinite(from) && from > now) {
    return { ok: false, error: `The public certificate is not valid yet. It starts on ${x509.validFrom}.` };
  }
  if (!Number.isFinite(to) || to <= now) {
    return { ok: false, error: `The public certificate expired on ${x509.validTo}. Renew it before the show.` };
  }
  try {
    if (!x509.checkPrivateKey(createPrivateKey(key))) {
      return { ok: false, error: 'server.key does not match the public certificate in server.crt.' };
    }
  } catch (err) {
    return { ok: false, error: `server.key cannot be read: ${err.message}` };
  }
  return { ok: true, validFrom: from, validTo: to };
}

// Do a local TLS handshake with the public certificate. This checks that the
// chain is complete and ends at a trusted public root, and that the name on the
// certificate matches the domain. It does not use the public network.
function verifyPublicTrust({ cert, key, domain }) {
  return new Promise((resolve) => {
    let server = null;
    let socket = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket?.destroy(); } catch { /* already gone */ }
      let replied = false;
      const done = () => {
        if (replied) return;
        replied = true;
        resolve(result);
      };
      if (server && server.listening) {
        try { server.close(done); } catch { done(); }
        setTimeout(done, 1000).unref?.();
      } else {
        done();
      }
    };
    try {
      server = tls.createServer({ cert, key }, () => {});
    } catch (err) {
      finish({ ok: false, error: `The public certificate and key cannot start TLS: ${err.message}` });
      return;
    }
    server.once('error', (err) => finish({ ok: false, error: `The public certificate cannot be checked: ${err.message}` }));
    server.listen(0, '127.0.0.1', () => {
      if (settled) return;
      const { port } = server.address();
      socket = tls.connect({
        host: '127.0.0.1',
        port,
        servername: domain,
        rejectUnauthorized: true,
        checkServerIdentity: (_host, peer) => tls.checkServerIdentity(domain, peer),
      });
      socket.setTimeout(5000, () => finish({ ok: false, error: 'The public certificate check timed out.' }));
      socket.once('secureConnect', () => {
        if (socket.authorized) finish({ ok: true });
        else finish({ ok: false, error: 'The public certificate is not trusted by public certificate authorities.' });
      });
      socket.once('error', (err) => {
        const code = String(err?.code || '');
        let error = `The public certificate is not trusted by public certificate authorities (${code || err?.message || 'unknown error'}). Put the full public certificate chain in server.crt.`;
        if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') error = `The public certificate does not cover ${domain}.`;
        if (code === 'CERT_HAS_EXPIRED') error = 'The public certificate or its issuer has expired. Renew it before the show.';
        finish({ ok: false, error });
      });
    });
  });
}

module.exports = {
  PUBLIC_DOMAIN_FILE,
  CERT_FILE,
  KEY_FILE,
  publicDomainFile,
  certFile,
  keyFile,
  normalizePublicDomain,
  readPublicDomain,
  writePublicSettings,
  verifyPublicCert,
  verifyPublicTrust,
};
