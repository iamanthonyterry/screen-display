// Sources, scenes and routing: the checks on saved values and the arithmetic the mixer uses.
const LAYOUTS = ['full', 'pip', 'side', 'lower'];
const SOURCE_TYPES = ['camera', 'ndi', 'screen', 'image', 'color', 'video', 'text', 'timer'];
const SIZES = ['small', 'medium', 'large'];
const TIMERS = ['clock', 'countdown', 'until'];
const FITS = ['contain', 'cover', 'crop', 'fill'];
const CROPS = ['left', 'right', 'top', 'bottom', 'center'];

const str = (v, max = 200) => typeof v === 'string' && v.length <= max ? v : '';
const id = v => typeof v === 'string' && /^[a-z0-9]{1,16}$/i.test(v) ? v : '';
const newId = () => Math.random().toString(36).slice(2, 10);
const hex = (v, fallback) => /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;

function cleanSource(s) {
  if (!s || !id(s.id) || !SOURCE_TYPES.includes(s.type)) return null;
  const out = {
    id: s.id, type: s.type, name: str(s.name, 60) || s.type,
    fit: FITS.includes(s.fit) ? s.fit : 'contain', crop: CROPS.includes(s.crop) ? s.crop : 'center',
  };
  if (s.type === 'camera') out.device = str(s.device);
  if (s.type === 'ndi') out.ndi = str(s.ndi);
  if (s.type === 'screen') out.screen = str(s.screen, 40);
  // a file in the settings folder, never a path
  if (s.type === 'image') out.file = /^[a-z0-9]{1,16}\.(png|jpg)$/i.test(s.file) ? s.file : '';
  if (s.type === 'color') out.color = hex(s.color, '#000000');
  if (s.type === 'video') Object.assign(out, { file: /^[a-z0-9]{1,16}\.(mp4|m4v|mov|webm)$/i.test(s.file) ? s.file : '', loop: s.loop === true, sound: s.sound !== false });
  if (s.type === 'text') Object.assign(out, { text: str(s.text, 300), color: hex(s.color, '#ffffff'), bg: hex(s.bg, ''), size: SIZES.includes(s.size) ? s.size : 'medium' });
  if (s.type === 'timer') Object.assign(out, {
    mode: TIMERS.includes(s.mode) ? s.mode : 'clock', color: hex(s.color, '#ffffff'), bg: hex(s.bg, ''),
    seconds: Number.isInteger(s.seconds) && s.seconds >= 1 && s.seconds <= 36000 ? s.seconds : 300,
    at: /^([01]\d|2[0-3]):[0-5]\d$/.test(s.at) ? s.at : '10:00',
  });
  return out;
}

// Beam's pictures need no saved source: a phone's camera ("phone:<id>") and the team and quiz screen ("beam").
// A phone that is away draws black and comes back by itself.
const isBeam = v => v === 'beam' || (typeof v === 'string' && /^phone:[a-z0-9.-]{1,64}$/i.test(v));
// What Preview, Program and each output can point at: a scene, or one source on its own.
const isTarget = (ref, sources, scenes) => typeof ref === 'string' && (isBeam(ref) ||
  (ref.startsWith('source:') ? sources.some(s => 'source:' + s.id === ref) : scenes.some(s => s.id === ref)));

const ROUTES = ['program', 'clean', 'preview', 'multiview'];

function cleanShow(input, canvas = {}) {
  const sources = (Array.isArray(input?.sources) ? input.sources : []).slice(0, 32).map(cleanSource).filter(Boolean);
  const known = new Set(sources.map(s => s.id));
  const scenes = (Array.isArray(input?.scenes) ? input.scenes : []).slice(0, 32)
    .filter(s => s && id(s.id)).map(s => ({
      id: s.id, name: str(s.name, 60) || 'Scene', layout: LAYOUTS.includes(s.layout) ? s.layout : 'full',
      a: known.has(s.a) || isBeam(s.a) ? s.a : '', b: known.has(s.b) || isBeam(s.b) ? s.b : '',
    }));
  // The first start of the switcher shows what Canvas showed.
  if (!scenes.length) {
    const first = canvas.bgMode === 'blank'
      ? { type: 'color', name: 'Blank color', color: canvas.bgColor }
      : canvas.cam ? { type: 'camera', name: 'Camera', device: canvas.cam, fit: canvas.fit, crop: canvas.crop } : { type: 'color', name: 'Black' };
    const source = cleanSource({ ...first, id: newId() });
    sources.push(source);
    scenes.push({ id: newId(), name: source.name, layout: 'full', a: source.id, b: '' });
  }
  // A cue keeps what it pointed at even when that is gone, so the list shows what is missing.
  const cues = (Array.isArray(input?.cues) ? input.cues : []).slice(0, 200).filter(c => c && id(c.id)).map(c => ({
    id: c.id, name: str(c.name, 60) || 'Cue', ref: str(c.ref, 80), take: c.take === 'fade' ? 'fade' : 'cut',
    ms: Number.isInteger(c.ms) && c.ms >= 100 && c.ms <= 5000 ? c.ms : 500,
  }));
  const target = (ref, fallback) => isTarget(ref, sources, scenes) ? ref : fallback;
  const program = target(input?.program, scenes[0].id);
  const route = r => ROUTES.includes(r) || (typeof r === 'string' && (r.startsWith('source:') || isBeam(r)) && isTarget(r, sources, scenes)) ? r : 'program';
  return {
    name: str(input?.name, 60) || 'Untitled show', cues, cue: cues.some(c => c.id === input?.cue) ? input.cue : '',
    sources, scenes, program, preview: target(input?.preview, program),
    fadeMs: Number.isInteger(input?.fadeMs) && input.fadeMs >= 100 && input.fadeMs <= 5000 ? input.fadeMs : 500,
    routes: { display: route(input?.routes?.display), ndi: route(input?.routes?.ndi), syphon: route(input?.routes?.syphon) },
  };
}

// The layers of a scene inside a w×h picture, back to front.
function layers(scene, w, h) {
  const full = { x: 0, y: 0, w, h };
  const { layout, a, b } = scene;
  if (layout === 'side') return [{ source: a, x: 0, y: 0, w: w / 2, h }, { source: b, x: w / 2, y: 0, w: w / 2, h }];
  if (layout === 'pip') return [{ source: a, ...full }, { source: b, x: w * 0.66, y: h * 0.66, w: w * 0.31, h: h * 0.31 }];
  // a lower third is a picture with see-through parts, laid over the bottom third
  if (layout === 'lower') return [{ source: a, ...full }, { source: b, x: 0, y: h * 2 / 3, w, h: h / 3, fit: 'contain' }];
  return [{ source: a, ...full }];
}

const sceneFor = (ref, scenes) => ref.startsWith('source:') || isBeam(ref)
  ? { id: ref, layout: 'full', a: isBeam(ref) ? ref : ref.slice(7), b: '' }
  : scenes.find(s => s.id === ref) || { id: '', layout: 'full', a: '', b: '' };

// The source ids a target puts in the picture.
const sourcesIn = (ref, scenes) => { const s = sceneFor(ref, scenes); return [s.a, s.layout === 'full' ? '' : s.b].filter(Boolean); };
// Which phones to tell they are on air or next. During a fade both sides are on air.
// routed: what an output that is on shows besides Program.
function tally(show, from = show.program, routed = []) {
  const phones = refs => [...new Set(refs.flatMap(r => sourcesIn(r, show.scenes)).filter(id => id.startsWith('phone:')).map(id => id.slice(6)))];
  const program = phones([show.program, from, ...routed.filter(r => !ROUTES.includes(r))]);
  return { program, preview: phones([show.preview]).filter(id => !program.includes(id)) };
}

// A transition from one target to another, timed by the clock so a slow frame cannot stretch it.
function createFade(start) {
  let from = start, to = start, at = 0, ms = 0;
  return {
    go(next, duration, now) {
      if (next === to) { if (!duration) { from = to; ms = 0; } return; } // Cut finishes a running fade
      from = to; to = next; at = now; ms = duration;
    },
    at(now) {
      const mix = ms ? Math.min(1, (now - at) / ms) : 1;
      return mix >= 1 ? { from: to, to, mix: 1 } : { from, to, mix };
    },
  };
}

// A cue has something to show: its target is there, and at least one of its pictures.
function cueOk(cue, { sources, scenes }) {
  return isTarget(cue.ref, sources, scenes) && sourcesIn(cue.ref, scenes).some(id => isBeam(id) || sources.some(s => s.id === id));
}

// Go, Back, or a press on a cue: the show with that cue on Program and the one after it on Preview.
// Cues whose picture is gone are stepped over. null when there is nowhere to go.
function cueStep(show, a) {
  const { cues = [], sources, scenes } = show;
  const ok = c => cueOk(c, show);
  const at = cues.findIndex(c => c.id === show.cue);
  const cue = a.t === 'go' ? cues.slice(at + 1).find(ok)
    : a.t === 'back' ? cues.slice(0, Math.max(0, at)).reverse().find(ok)
      : cues.find(c => c.id === a.id && ok(c));
  if (!cue) return null;
  const next = cues.slice(cues.indexOf(cue) + 1).find(ok);
  return { show: { ...show, cue: cue.id, program: cue.ref, preview: next ? next.ref : show.program }, ms: cue.take === 'fade' ? cue.ms : 0 };
}

// Every source that is being seen: Program, the outgoing side of a fade, and what an output that is on shows.
const onAir = (show, from = show.program, routed = []) =>
  new Set([show.program, from, ...routed.filter(r => !ROUTES.includes(r))].flatMap(r => sourcesIn(r, show.scenes)));

// One operator action on the saved show. The caller runs the result through cleanShow, which
// drops whatever now points at something deleted.
function act(show, a = {}) {
  const { sources, scenes, program, preview } = show;
  const has = ref => isTarget(ref, sources, scenes);
  const change = (list, patch) => list.map(x => x.id === patch.id ? { ...x, ...patch } : x);
  switch (a.t) {
    case 'preview': return has(a.ref) ? { ...show, preview: a.ref } : show;
    // cut and fade swap Preview and Program, as a hardware switcher does
    case 'cut': case 'fade': return { ...show, program: preview, preview: program };
    case 'addSource': {
      const source = { ...a.source, id: newId() };
      return { ...show, sources: [...sources, source], scenes: [...scenes, { id: newId(), name: source.name, layout: 'full', a: source.id, b: '' }] };
    }
    case 'source': return { ...show, sources: change(sources, a.source || {}) };
    case 'removeSource': return { ...show, sources: sources.filter(s => s.id !== a.id) };
    case 'addScene': {
      const scene = { id: newId(), name: `Scene ${scenes.length + 1}`, layout: 'full', a: sources[0]?.id || '', b: '' };
      return { ...show, scenes: [...scenes, scene], preview: scene.id };
    }
    case 'scene': return { ...show, scenes: change(scenes, a.scene || {}) };
    case 'removeScene': return scenes.length > 1 ? { ...show, scenes: scenes.filter(s => s.id !== a.id) } : show;
    case 'route': return { ...show, routes: { ...show.routes, [a.output]: a.ref } };
    case 'fadeMs': return { ...show, fadeMs: a.ms };
    case 'name': return { ...show, name: a.name };
    case 'addCue': {
      const ref = a.ref || preview;
      const name = scenes.find(s => s.id === ref)?.name || sources.find(s => 'source:' + s.id === ref)?.name || (ref === 'beam' ? 'Beam screen' : 'Phone');
      return has(ref) ? { ...show, cues: [...show.cues, { id: newId(), name, ref, take: 'cut', ms: show.fadeMs }] } : show;
    }
    case 'cue': return { ...show, cues: change(show.cues, a.cue || {}) };
    // removing the cue on air leaves the list at the one before it, so Go carries on from there
    case 'removeCue': {
      const i = show.cues.findIndex(c => c.id === a.id);
      return { ...show, cues: show.cues.filter(c => c.id !== a.id), cue: a.id === show.cue ? show.cues[i - 1]?.id || '' : show.cue };
    }
    case 'moveCue': {
      const cues = [...show.cues], i = cues.findIndex(c => c.id === a.id), j = i + (a.by < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= cues.length) return show;
      [cues[i], cues[j]] = [cues[j], cues[i]];
      return { ...show, cues };
    }
    default: return show;
  }
}

// The contact sheet of phone pictures: as near square as it can be.
const sheet = n => { const cols = Math.max(1, Math.ceil(Math.sqrt(n))); return { cols, rows: Math.max(1, Math.ceil(n / cols)) }; };

module.exports = { cueOk, cueStep, onAir, sheet, act, isBeam, sourcesIn, tally, LAYOUTS, FITS, CROPS, ROUTES, newId, cleanShow, layers, sceneFor, createFade };
