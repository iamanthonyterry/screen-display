'use strict';

// Read and rewrite the LC_UUID load command of a 64-bit Mach-O file, thin or universal.
// macOS Local Network privacy identifies an app by its main executable's
// LC_UUID. Electron ships the same UUID in every app on one version, so a
// packaged app must get its own UUID before signing. See electron/electron#55101.

const crypto = require('node:crypto');
const fs = require('node:fs');

const MH_MAGIC_64 = 0xfeedfacf;
const LC_UUID = 0x1b;
const FAT_MAGIC = 0xcafebabe;
const CPU_NAMES = { 0x01000007: 'x64', 0x0100000c: 'arm64' };

function findUuidOffset(buf) {
  if (buf.length < 32 || buf.readUInt32LE(0) !== MH_MAGIC_64) {
    throw new Error('not a thin 64-bit little-endian Mach-O executable');
  }
  const ncmds = buf.readUInt32LE(16);
  const sizeofcmds = buf.readUInt32LE(20);
  const end = 32 + sizeofcmds;
  if (end > buf.length) throw new Error('Mach-O load commands run past the file');
  let off = 32;
  for (let i = 0; i < ncmds; i += 1) {
    if (off + 8 > end) throw new Error('truncated Mach-O load command');
    const cmd = buf.readUInt32LE(off);
    const cmdsize = buf.readUInt32LE(off + 4);
    if (cmdsize < 8 || off + cmdsize > end) throw new Error('bad Mach-O load command size');
    if (cmd === LC_UUID) {
      if (cmdsize !== 24) throw new Error('bad LC_UUID size');
      return off + 8;
    }
    off += cmdsize;
  }
  throw new Error('Mach-O executable has no LC_UUID');
}

function formatUuid(bytes) {
  const h = Buffer.from(bytes).toString('hex').toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function readUuid(buf) {
  const at = findUuidOffset(buf);
  return formatUuid(buf.subarray(at, at + 16));
}

// A stable name-based UUID (version 5 layout) for one app and CPU type.
// It stays the same across versions, so the permission survives app updates.
function appUuid(appId, arch) {
  const b = crypto.createHash('sha256').update(`lifepoint-beam-lc-uuid:${appId}:${arch}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  return formatUuid(b);
}

function setUuid(buf, uuid) {
  const bytes = Buffer.from(String(uuid).replace(/-/g, ''), 'hex');
  if (bytes.length !== 16) throw new Error(`bad UUID ${uuid}`);
  const at = findUuidOffset(buf);
  bytes.copy(buf, at);
  return buf;
}

// The thin executables in a file, as views on the same memory: one for a thin
// file, one for each CPU type in a universal file.
function thinSlices(buf) {
  if (buf.readUInt32BE(0) !== FAT_MAGIC) return [{ arch: CPU_NAMES[buf.readUInt32LE(4)], bytes: buf }];
  return Array.from({ length: buf.readUInt32BE(4) }, (_, i) => {
    const at = 8 + i * 20;
    const start = buf.readUInt32BE(at + 8);
    return { arch: CPU_NAMES[buf.readUInt32BE(at)], bytes: buf.subarray(start, start + buf.readUInt32BE(at + 12)) };
  });
}

function patchExecutable(file, appId) {
  const buf = fs.readFileSync(file);
  const changes = thinSlices(buf).map(({ arch, bytes }) => {
    if (!arch) throw new Error('unexpected CPU type in the executable');
    const before = readUuid(bytes);
    setUuid(bytes, appUuid(appId, arch));
    return { arch, before, after: readUuid(bytes) };
  });
  fs.writeFileSync(file, buf);
  return changes;
}

module.exports = { LC_UUID, findUuidOffset, readUuid, appUuid, setUuid, thinSlices, patchExecutable };
