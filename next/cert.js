// The organization's own certificate, in the folder Beam reads. Phones and tablets then connect
// encrypted without installing anything. The private key never goes to the window.
const fs = require('fs');
const path = require('path');
const { X509Certificate } = require('crypto');
const pd = require('../beam/electron/public-domain.cjs');

const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

// { domain, expires (ms), error, cert, key }. cert and key are there only when phones would accept them;
// the domain stays through an expired or broken certificate, so a new one can be uploaded for it.
function load(dir) {
  const none = (error, domain = '') => ({ domain, expires: 0, error });
  const set = pd.readPublicDomain(dir, {});
  if (!set.domain) return none(set.error);
  const cert = read(pd.certFile(dir)), key = read(pd.keyFile(dir));
  const checked = pd.verifyPublicCert({ cert, key, domain: set.domain });
  if (!checked.ok) return none(checked.error, set.domain);
  return { domain: set.domain, expires: Date.parse(new X509Certificate(cert).validTo), error: '', cert, key };
}

// What the window may see.
const status = dir => { const { domain, expires, error } = load(dir); return { domain, expires, error }; };

async function save(dir, name, cert, key) {
  let domain;
  try { domain = pd.normalizePublicDomain(name); } catch (e) { return { ok: false, error: e.message }; }
  if (!domain) return { ok: false, error: 'Enter the domain name first, for example show.example.com.' };
  for (const checked of [pd.verifyPublicCert({ cert, key, domain }), await pd.verifyPublicTrust({ cert, key, domain })]) {
    if (!checked.ok) return checked;
  }
  await pd.writePublicSettings(dir, { cert, key, domain });
  return { ok: true };
}

function remove(dir) {
  for (const file of [pd.publicDomainFile(dir), pd.certFile(dir), pd.keyFile(dir)]) fs.rmSync(file, { force: true });
  return { ok: true };
}

module.exports = { load, status, save, remove, dirOf: userData => path.join(userData, 'beam-certs') };
