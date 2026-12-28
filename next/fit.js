// Where a video lands inside a box, matching CSS object-fit and object-position.
const ALIGN = { left: [0, 0.5], right: [1, 0.5], top: [0.5, 0], bottom: [0.5, 1], center: [0.5, 0.5] };

function fitRect(vw, vh, w, h, fit, crop) {
  if (fit === 'fill') return { x: 0, y: 0, w, h };
  const k = fit === 'contain' ? Math.min(w / vw, h / vh) : Math.max(w / vw, h / vh);
  const [ax, ay] = fit === 'crop' ? ALIGN[crop] || ALIGN.center : ALIGN.center;
  return { x: (w - vw * k) * ax + 0, y: (h - vh * k) * ay + 0, w: vw * k, h: vh * k };
}

module.exports = { fitRect };
