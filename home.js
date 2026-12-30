'use strict';

const $ = id => document.getElementById(id);
let state = { canvas: false, beam: false };
let displays = [];
let avail = { syphon: false, syphonHide: false, syphonError: '', ndi: false, ndiError: '' };
let canvasTarget = '';
let targetSig = '';
let beamError = '';
let beamErrorAt = 0;
let polling = false;

function renderState() {
  const available = state.beamAvailable !== false;
  $('canvasState').textContent = state.canvas ? 'Open' : 'Closed';
  $('canvasState').classList.toggle('ok', state.canvas);
  $('canvasOpen').textContent = state.canvas ? 'Show Canvas' : 'Open Canvas';
  $('canvasClose').hidden = !state.canvas;
  $('beamState').textContent = !available ? 'Not available' : state.beam ? 'Open' : 'Closed';
  $('beamState').classList.toggle('ok', available && state.beam);
  $('beamOpen').textContent = state.beam ? 'Show Beam' : 'Open Beam';
  $('beamOpen').disabled = !available;
  $('beamClose').hidden = !state.beam || !available;
  const hint = $('beamHint');
  hint.hidden = available;
  hint.textContent = available ? '' : (state.beamReason || 'Beam is not available on this computer.');
}

function renderCanvasTargets() {
  const sel = $('canvasTarget');
  const sig = JSON.stringify([displays, avail, canvasTarget]);
  if (sig === targetSig) return;
  targetSig = sig;
  sel.replaceChildren(new Option('Off', ''));
  for (const d of displays) sel.append(new Option(d.label, d.id));
  sel.append(new Option('Window (preview)', 'window'));
  if (avail.ndi) sel.append(new Option('NDI', 'ndi'));
  else if (avail.ndiError) { const o = new Option('NDI (not available)', 'ndi'); o.disabled = true; sel.append(o); }
  if (!avail.syphonHide) {
    if (avail.syphon) sel.append(new Option('Syphon', 'syphon'));
    else if (avail.syphonError) { const o = new Option('Syphon (not available)', 'syphon'); o.disabled = true; sel.append(o); }
  }
  sel.value = [...sel.options].some(o => o.value === canvasTarget && !o.disabled) ? canvasTarget : '';
}

async function refreshStatus() {
  let s;
  try { s = await window.launcher.status(); } catch { return; }
  if (!s) return;
  const c = s.canvas, b = s.beam;

  // Canvas
  avail = c.avail;
  const canvasFocused = document.activeElement === $('canvasTarget');
  if (!canvasFocused) {
    const next = c.open ? c.target : '';
    if (next !== canvasTarget) { canvasTarget = next; }
    renderCanvasTargets();
    $('canvasTarget').value = [...$('canvasTarget').options].some(o => o.value === canvasTarget && !o.disabled) ? canvasTarget : '';
  }
  $('ndiSize').value = s.ndiSize || '1080';
  const cs = $('canvasStatus');
  if (!c.open) cs.textContent = 'Open Canvas to use its output.';
  else if (c.error) cs.textContent = c.error;
  else if (!c.target) cs.textContent = '';
  else cs.textContent = c.note || 'Output on';

  // Beam
  const ndi = b.ndi, sy = b.syphon;
  $('beamNdi').disabled = !b.open || !!(ndi && ndi.available === false);
  $('beamSyphon').disabled = !b.open || !!(sy && sy.available === false);
  if (!b.open) {
    $('beamNdi').checked = false;
    $('beamSyphon').checked = false;
    $('beamStatus').textContent = 'Open Beam to use its outputs.';
    return;
  }
  $('beamNdi').checked = !!(ndi && ndi.on);
  $('beamSyphon').checked = !!(sy && sy.on);
  if (beamError && Date.now() - beamErrorAt < 4000) {
    $('beamStatus').textContent = beamError;
    return;
  }
  beamError = '';
  const parts = [];
  if (ndi && ndi.on) parts.push(`NDI: ${ndi.name || 'Lifepoint Beam'}${ndi.width ? ` (${ndi.width}×${ndi.height})` : ''}`);
  else if (ndi && ndi.available === false) parts.push('NDI is not available');
  if (sy && sy.on) parts.push(`Syphon: ${sy.name || 'Lifepoint Beam'}`);
  else if (sy && sy.available === false) parts.push('Syphon is not available');
  $('beamStatus').textContent = parts.join(' · ');
}

async function poll() {
  if (polling) return;
  polling = true;
  try { await refreshStatus(); } finally { polling = false; }
}

// ---------- apps ----------
$('canvasOpen').onclick = async () => { state = await window.launcher.openCanvas(); renderState(); poll(); };
$('canvasClose').onclick = async () => { state = await window.launcher.closeCanvas(); renderState(); poll(); };
$('beamOpen').onclick = async () => {
  $('beamOpen').disabled = true;
  try {
    const r = await window.launcher.openBeam();
    if (r) {
      const keep = { beamAvailable: state.beamAvailable, beamReason: state.beamReason };
      state = { canvas: r.canvas, beam: r.beam, ...keep };
      if (r.ok === false && r.error) { beamError = r.error; beamErrorAt = Date.now(); }
    }
  } finally {
    $('beamOpen').disabled = false;
    renderState();
    poll();
  }
};
$('beamClose').onclick = async () => { state = await window.launcher.closeBeam(); renderState(); poll(); };

// ---------- outputs ----------
$('ndiSize').onchange = async e => {
  const r = await window.launcher.setNdiSize(e.target.value);
  if (r && !r.ok) $('canvasStatus').textContent = r.error || 'Could not change NDI size';
  poll();
};

$('canvasTarget').onchange = async e => {
  canvasTarget = e.target.value;
  const r = await window.launcher.setCanvasOutput(canvasTarget);
  if (!r.ok) {
    $('canvasStatus').textContent = r.error || 'Could not start the output';
    canvasTarget = '';
  }
  targetSig = '';
  poll();
};

$('beamNdi').onchange = async e => {
  const on = e.target.checked;
  $('beamNdi').disabled = true;
  const r = await window.launcher.setBeamOutput('ndi', on);
  if (!r.ok) {
    e.target.checked = !on;
    beamError = r.error || 'Could not change NDI';
    beamErrorAt = Date.now();
  }
  $('beamNdi').disabled = false;
  poll();
};

$('beamSyphon').onchange = async e => {
  const on = e.target.checked;
  $('beamSyphon').disabled = true;
  const r = await window.launcher.setBeamOutput('syphon', on);
  if (!r.ok) {
    e.target.checked = !on;
    beamError = r.error || 'Could not change Syphon';
    beamErrorAt = Date.now();
  }
  $('beamSyphon').disabled = false;
  poll();
};

// ---------- updates ----------
(function () {
  if (!window.updater) return;
  let version = '';
  let ready = false;
  const status = $('version'), btn = $('updateBtn');
  const label = s => {
    switch (s.state) {
      case 'checking': return 'Checking for updates…';
      case 'downloading': return 'Downloading update' + (s.percent != null ? ' ' + s.percent + '%' : '…');
      case 'ready': return 'Update ' + s.version + ' ready';
      case 'current': return 'Up to date';
      case 'dev': return 'Updates only work in the installed app';
      case 'error': return 'Update check failed';
    }
    return '';
  };
  window.updater.version().then(v => { version = v; status.textContent = 'Version ' + v; });
  window.updater.onStatus(s => {
    ready = s.state === 'ready';
    status.textContent = 'Version ' + version + ' — ' + label(s);
    btn.textContent = ready ? 'Restart to update' : 'Check for updates';
  });
  btn.onclick = () => ready ? window.updater.install() : window.updater.check();

  // "2.0 is available": shown only when turned on in the repo's update-notice.json
  const showNotice = n => {
    $('notice').hidden = !n;
    if (!n) return;
    $('noticeTitle').textContent = n.title;
    $('noticeText').textContent = n.message;
  };
  if (window.updater.notice) {
    window.updater.notice().then(showNotice);
    window.updater.onNotice(showNotice);
    $('noticeBtn').onclick = () => window.updater.openNotice();
  }
})();

// ---------- Canopy control ----------
(function () {
  if (!window.controlSettings) return;
  const render = c => {
    if (!c) return;
    $('controlOn').checked = c.on;
    $('controlInfo').hidden = !c.on;
    $('controlKey').textContent = c.key || '—';
    if (document.activeElement !== $('controlPort')) $('controlPort').value = c.port;
    const addrs = c.addresses || [];
    $('controlAddress').textContent = addrs.length ? addrs.join(', ') : 'Not on a network';
    const st = $('controlStatus');
    if (!c.on) st.textContent = '';
    else if (c.error) st.textContent = c.error;
    else if (!c.running) st.textContent = 'Starting…';
    else if (!c.clients.length) st.textContent = `Waiting for Canopy. This computer is ${c.computer}${addrs.length ? ` (${addrs[0]})` : ''}, port ${c.port}.`;
    else st.textContent = 'Connected: ' + c.clients.map(k => [k.app, k.name].filter(Boolean).join(' on ')).join(', ');
  };
  $('controlOn').onchange = async e => render(await window.controlSettings.set({ on: e.target.checked }));
  $('controlPort').onchange = async e => {
    const r = await window.controlSettings.set({ port: +e.target.value });
    render(r);
    if (r && r.error) $('controlStatus').textContent = r.error;
  };
  $('controlNewKey').onclick = async () => render(await window.controlSettings.newKey());
  window.controlSettings.onState(render);
  window.controlSettings.get().then(render);
})();

window.launcher.onState(s => { state = s; renderState(); poll(); });
window.launcher.onDisplays(list => { displays = list; targetSig = ''; renderCanvasTargets(); });

(async function init() {
  state = await window.launcher.state();
  renderState();
  displays = await window.launcher.displays();
  renderCanvasTargets();
  await poll();
  setInterval(poll, 1500);
})();
