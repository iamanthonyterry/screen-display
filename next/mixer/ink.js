// The drawing as a picture, built from the same messages the phones get (see canvas/engine.js).
// shortcut: repeats output.html's stroke drawing, which 2.0 no longer loads; drop when 1.x goes.
function createInk() {
  const committed = document.createElement('canvas'), live = document.createElement('canvas');
  const cctx = committed.getContext('2d'), lctx = live.getContext('2d');
  let strokes = [], active = new Map(), hidden = false, shown = 1, dirty = true, spot = null;

  function size(w, h) {
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    if (committed.width === w && committed.height === h) return;
    for (const c of [committed, live]) { c.width = w; c.height = h; }
    redraw();
  }
  function stroke(ctx, s, preview) {
    const W = ctx.canvas.width, H = ctx.canvas.height, p = s.p, n = p.length / 2;
    if (!n || (s.e && preview)) return;
    ctx.save();
    ctx.lineCap = s.cap; ctx.lineJoin = 'round';
    ctx.strokeStyle = ctx.fillStyle = s.c;
    ctx.globalAlpha = s.a; ctx.lineWidth = s.w * W;
    if (s.e) ctx.globalCompositeOperation = 'destination-out';
    if (s.g) { ctx.shadowColor = s.c; ctx.shadowBlur = s.g * W; }
    const X = i => p[2 * i] * W, Y = i => p[2 * i + 1] * H;
    ctx.beginPath();
    if (n === 1) { ctx.arc(X(0), Y(0), s.w * W / 2, 0, Math.PI * 2); ctx.fill(); }
    else {
      ctx.moveTo(X(0), Y(0));
      for (let i = 1; i < n - 1; i++) ctx.quadraticCurveTo(X(i), Y(i), (X(i) + X(i + 1)) / 2, (Y(i) + Y(i + 1)) / 2);
      ctx.lineTo(X(n - 1), Y(n - 1));
      ctx.stroke();
    }
    ctx.restore();
  }
  function erase(s, a, b) {
    const W = committed.width, H = committed.height;
    cctx.save();
    cctx.globalCompositeOperation = 'destination-out';
    cctx.lineCap = cctx.lineJoin = 'round';
    cctx.lineWidth = s.w * W; cctx.fillStyle = cctx.strokeStyle = '#000';
    cctx.beginPath();
    if (b) { cctx.moveTo(a[0] * W, a[1] * H); cctx.lineTo(b[0] * W, b[1] * H); cctx.stroke(); }
    else { cctx.arc(a[0] * W, a[1] * H, s.w * W / 2, 0, Math.PI * 2); cctx.fill(); }
    cctx.restore();
  }
  function redraw() {
    cctx.clearRect(0, 0, committed.width, committed.height);
    for (const s of strokes) stroke(cctx, s);
    dirty = true;
  }

  function message(m) {
    switch (m.t) {
      case 'state':
        strokes = []; active = new Map(); hidden = m.hidden; spot = m.spot;
        for (const s of m.strokes) { const o = { ...s, p: [...s.p] }; if (s.open) active.set(s.id, o); else strokes.push(o); }
        redraw();
        break;
      case 'hidden': hidden = m.v; break;
      case 'spot': spot = m.v; break;
      case 'ss': {
        const s = { ...m, p: [...m.p] };
        active.set(s.id, s);
        if (s.e) erase(s, [s.p[0], s.p[1]]);
        break;
      }
      case 'sp': {
        const s = active.get(m.id);
        if (!s) break;
        for (let i = 0; i < m.p.length; i += 2) {
          if (s.e) erase(s, [s.p[s.p.length - 2], s.p[s.p.length - 1]], [m.p[i], m.p[i + 1]]);
          s.p.push(m.p[i], m.p[i + 1]);
        }
        break;
      }
      case 'se': {
        const s = active.get(m.id);
        if (!s) break;
        active.delete(m.id);
        strokes.push(s);
        if (!s.e) stroke(cctx, s);
        break;
      }
      case 'clear': strokes = []; active.clear(); redraw(); break;
      case 'undo': { const i = strokes.findIndex(s => s.id === m.id); if (i >= 0) { strokes.splice(i, 1); redraw(); } break; }
      default: return;
    }
    dirty = true;
  }

  // Draws onto ctx at x, y. Hiding fades over a quarter second, as 1.x did.
  function paint(ctx, x, y, w, h, step) {
    size(w, h);
    if (spot) { // everything but a circle is dimmed
      ctx.save();
      ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
      ctx.fillStyle = 'rgba(0,0,0,.6)';
      ctx.beginPath(); ctx.rect(x, y, w, h); ctx.arc(x + spot[0] * w, y + spot[1] * h, h * 0.16, 0, Math.PI * 2); ctx.fill('evenodd');
      ctx.restore();
    }
    shown = Math.min(1, Math.max(0, shown + (hidden ? -step : step) / 250));
    if (!shown) return;
    if (dirty) {
      lctx.clearRect(0, 0, live.width, live.height);
      for (const s of active.values()) stroke(lctx, s, true);
      dirty = false;
    }
    ctx.globalAlpha = shown;
    ctx.drawImage(committed, x, y);
    ctx.drawImage(live, x, y);
    ctx.globalAlpha = 1;
  }

  return { message, paint };
}

module.exports = { createInk };
