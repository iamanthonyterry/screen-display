'use strict';

const $ = id => document.getElementById(id);
let state = { canvas: false, beam: false, dashboard: true };
let status = null;
let displays = [];

const NDI_LABELS = {
  '720': '1280 × 720',
  '1080': '1920 × 1080 (Full HD)',
  '4k': '3840 × 2160 (4K)',
};

function outputLabel(target) {
  if (!target) return 'Off';
  if (target === 'window') return 'Window (preview)';
  if (target === 'ndi') return 'NDI';
  if (target === 'syphon') return 'Syphon';
  const d = displays.find(d => d.id === target);
  return d ? d.label : `Display ${target}`;
}

function render() {
  const c = status && status.canvas;
  const b = status && status.beam;

  // Canvas
  const cOpen = !!(c && c.open);
  $('canvasBadge').textContent = cOpen ? 'Open' : 'Closed';
  $('canvasBadge').classList.toggle('ok', cOpen);
  if (!cOpen) {
    $('canvasOutput').textContent = 'Canvas is closed. Open Canvas on the home page.';
    $('canvasNote').textContent = '';
  } else if (c.error) {
    $('canvasOutput').textContent = `Output: ${outputLabel(c.target)} — ${c.error}`;
    $('canvasNote').textContent = '';
  } else if (!c.target) {
    $('canvasOutput').textContent = 'Output: Off';
    $('canvasNote').textContent = 'Choose an output on the home page.';
  } else {
    $('canvasOutput').textContent = `Output: ${outputLabel(c.target)}`;
    $('canvasNote').textContent = c.note || 'Output on';
  }

  // Beam
  const available = state.beamAvailable !== false;
  const bOpen = !!(b && b.open);
  $('beamBadge').textContent = !available ? 'Not available' : bOpen ? 'Open' : 'Closed';
  $('beamBadge').classList.toggle('ok', available && bOpen);
  if (!available) {
    $('beamOutput').textContent = 'Beam is not available on this computer.';
    $('beamNote').textContent = state.beamReason || '';
  } else if (!bOpen) {
    $('beamOutput').textContent = 'Beam is closed. Open Beam on the home page.';
    $('beamNote').textContent = '';
  } else {
    const ndi = b.ndi, sy = b.syphon;
    const parts = [];
    if (ndi && ndi.available === false) parts.push('NDI: not available');
    else if (ndi && ndi.on) parts.push(`NDI: ${ndi.name || 'Lifepoint Beam'}${ndi.width ? ` (${ndi.width}×${ndi.height})` : ''}`);
    else parts.push('NDI: off');
    if (sy && sy.available === false) parts.push('Syphon: not available');
    else if (sy && sy.on) parts.push(`Syphon: ${sy.name || 'Lifepoint Beam'}`);
    else parts.push('Syphon: off');
    $('beamOutput').textContent = 'Beam is open.';
    $('beamNote').textContent = parts.join(' · ');
  }

  // Settings
  $('ndiSize').textContent = NDI_LABELS[status && status.ndiSize] || '—';
  $('displayCount').textContent = displays.length ? String(displays.length) : '—';
  $('displayList').textContent = displays.map(d => d.label).join(' · ');
  $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

async function poll() {
  try {
    const [s, st] = await Promise.all([window.launcher.status(), window.launcher.state()]);
    if (st) state = st;
    if (s) status = s;
  } catch { /* keep the last values */ }
  render();
}

window.launcher.onState(s => { state = s; poll(); });
window.launcher.onDisplays(list => { displays = list || []; render(); });
if (window.updater) {
  window.updater.version().then(v => { $('version').textContent = 'Version ' + v; }).catch(() => {});
}

(async function init() {
  try { displays = await window.launcher.displays(); } catch { displays = []; }
  await poll();
  setInterval(poll, 1500);
})();
