'use strict';
// macOS-only Syphon publisher (node-syphon). Loaded lazily so other platforms, or a Mac where
// the native module / framework is missing (e.g. an Intel Mac: the pinned build is arm64-only),
// just report "unavailable" instead of failing.
let mod = null, loadError = null, server = null;

function load() {
  if (mod || loadError) return;
  if (process.platform !== 'darwin') { loadError = 'Syphon is only available on macOS'; return; }
  try {
    mod = require('node-syphon');
  } catch (e) {
    loadError = process.arch === 'x64'
      ? 'Syphon is not available in this build on Intel Macs'
      : 'Syphon could not be loaded (' + String(e && e.message || e).split('\n')[0] + ')';
  }
}

function available() {
  load();
  return mod ? { ok: true } : { ok: false, error: loadError };
}

function start(name) {
  const a = available();
  if (!a.ok) return a;
  stop();
  try {
    server = new mod.SyphonMetalServer(name);
    return { ok: true };
  } catch (e) {
    server = null;
    return { ok: false, error: 'Could not start Syphon server: ' + String(e && e.message || e) };
  }
}

// bgra: tightly packed BGRA, top row first (Electron's NativeImage.toBitmap layout)
function publish(bgra, width, height) {
  if (!server || !width || !height) return false;
  try {
    const data = new Uint8ClampedArray(bgra.buffer, bgra.byteOffset, width * height * 4);
    server.publishImageData(data, { x: 0, y: 0, width, height }, { width, height }, true);
    return true;
  } catch {
    return false;
  }
}

function hasClients() {
  try { return !!(server && server.hasClients); } catch { return false; }
}

function stop() {
  const s = server;
  server = null;
  if (s) { try { s.dispose(); } catch {} }
}

module.exports = { available, start, publish, stop, hasClients };
