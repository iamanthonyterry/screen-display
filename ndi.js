'use strict';
// NDI publisher (grandi). The offscreen output mirror hands each painted frame here, and a
// 30 fps timer resends the newest frame so receivers keep getting video even when the
// picture does not change. Loaded lazily so a missing native library just reports unavailable.
let grandi = null, loading = null, sender = null, timer = null;
let latest = null, sending = false, error = '', name = 'Lifepoint Screen Display';
const FPS = 30;

async function load() {
  if (grandi) return grandi;
  if (loading) return loading;
  loading = (async () => {
    try {
      const mod = await import('grandi');
      const g = mod.default;
      if (!g.isSupportedCPU()) throw new Error('NDI is not supported on this computer');
      g.initialize();
      grandi = g;
      error = '';
      return g;
    } catch (e) {
      error = String(e && e.message || e);
      return null;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

async function available() {
  const g = await load();
  return g ? { ok: true } : { ok: false, error: error || 'NDI is not available' };
}

async function tick() {
  if (!sender || !latest || sending) return;
  sending = true;
  const { data, width, height } = latest;
  try {
    await sender.video({
      xres: width,
      yres: height,
      frameRateN: FPS,
      frameRateD: 1,
      pictureAspectRatio: width / height,
      fourCC: grandi.FourCC.BGRA,
      frameFormatType: grandi.FrameType.Progressive,
      lineStrideBytes: width * 4,
      data,
    });
  } catch (e) {
    error = String(e && e.message || e);
  } finally {
    sending = false;
  }
}

async function start() {
  const g = await load();
  if (!g) return { ok: false, error: error || 'NDI is not available' };
  if (sender) return { ok: true, name: sender.sourceName() };
  try {
    sender = await g.send({ name, clockVideo: false });
    latest = null;
    error = '';
    if (!timer) timer = setInterval(tick, Math.round(1000 / FPS));
    return { ok: true, name: sender.sourceName() };
  } catch (e) {
    sender = null;
    error = String(e && e.message || e);
    return { ok: false, error };
  }
}

// bgra: tightly packed BGRA, top row first (Electron's NativeImage.toBitmap layout)
function publish(bgra, width, height) {
  if (!sender || !width || !height) return;
  const data = Buffer.isBuffer(bgra) ? bgra : Buffer.from(bgra.buffer, bgra.byteOffset, width * height * 4);
  if (data.length < width * height * 4) return;
  latest = { data, width, height };
}

function status() {
  let clients = 0;
  try { clients = sender ? sender.connections() : 0; } catch {}
  return { ok: !!sender, name: sender ? sender.sourceName() : name, clients, error };
}

function stop() {
  clearInterval(timer);
  timer = null;
  const s = sender;
  sender = null;
  latest = null;
  if (s) { try { s.destroy(); } catch {} }
}

module.exports = { available, start, publish, status, stop };
