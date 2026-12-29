// PINs are kept only as a salted scrypt hash.
const crypto = require('crypto');

const VALID = /^\d{4,8}$/;
const hashPin = (pin, salt = crypto.randomBytes(16).toString('hex')) => ({ salt, hash: crypto.scryptSync(String(pin), salt, 32).toString('hex') });
const isHash = v => typeof v?.salt === 'string' && /^[0-9a-f]{64}$/.test(v?.hash);
const matches = (pin, saved) => isHash(saved) && VALID.test(pin) && crypto.timingSafeEqual(Buffer.from(hashPin(pin, saved.salt).hash, 'hex'), Buffer.from(saved.hash, 'hex'));

module.exports = { VALID, hashPin, isHash, matches };
