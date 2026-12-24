// Output window. The host dashboard puts the chosen video here.
// This page only says "I am ready" and shows what it is given.

import {
  QR_MODES, QR_CORNERS, QR_SIZES, QR_DEFAULTS, cleanQrCaption,
} from '/qr-options.js';

const n = Number(new URLSearchParams(location.search).get('n') || 1);
const tag = document.getElementById('tag');
const hint = document.getElementById('hint');
const empty = document.getElementById('empty');
const video = document.getElementById('out');

document.title = `Lifepoint Beam - Output ${n}`;

function ready() {
  window.opener?.postMessage({ type: 'out-ready', n }, '*');
}

ready();
// A reload of this window asks for the feed again.
addEventListener('pageshow', ready);

// The join code, ready to show on the screen.
const qrBox = document.getElementById('qr');
const qrImg = document.getElementById('qr-img');
const qrText = document.getElementById('qr-text');
const qrUrl = document.getElementById('qr-url');
const CORNER_SIZE_CLASSES = QR_SIZES.map((size) => 'qr-' + size);
const CORNER_POS_CLASSES = QR_CORNERS.map((corner) => 'pos-' + corner);
const qrState = { mode: 'off', ...QR_DEFAULTS };

function applyQr() {
  const next = qrState.mode;
  const isCorner = next === 'corner';
  qrBox.hidden = next === 'off';
  qrBox.classList.toggle('corner', isCorner);
  qrBox.classList.remove(...CORNER_SIZE_CLASSES, ...CORNER_POS_CLASSES);
  if (isCorner) {
    qrBox.classList.add('qr-' + qrState.size, 'pos-' + qrState.corner);
    qrText.textContent = qrState.caption;
    qrText.hidden = !qrState.caption;
    qrUrl.hidden = !qrState.showUrl;
  } else {
    qrText.textContent = 'Scan to join the light show';
    qrText.hidden = false;
    qrUrl.hidden = false;
  }
  hint.hidden = isCorner;
  empty.style.display = next === 'full' || video.srcObject ? 'none' : 'flex';
}

function setQrMode(mode, options = {}) {
  qrState.mode = QR_MODES.includes(mode) ? mode : 'off';
  if (QR_CORNERS.includes(options.corner)) qrState.corner = options.corner;
  if (QR_SIZES.includes(options.size)) qrState.size = options.size;
  if (typeof options.caption === 'string') qrState.caption = cleanQrCaption(options.caption);
  if (typeof options.showUrl === 'boolean') qrState.showUrl = options.showUrl;
  applyQr();
}

function showJoinCode(setupUrl) {
  qrImg.src = `/qr?data=${encodeURIComponent(setupUrl)}&format=png&size=900`;
  qrUrl.textContent = setupUrl.replace(/^https?:\/\//, '');
}

fetch('/api/info')
  .then((r) => r.json())
  .then((info) => showJoinCode(info.setupUrl))
  .catch(() => {});

// ---------- stage: team board and quiz screen ----------

const stageEl = document.getElementById('stage');
const stage = { mode: 'show', teams: null, quiz: null, scores: [] };
const LETTERS = ['A', 'B', 'C', 'D'];

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderStage() {
  stageEl.replaceChildren();
  if (stage.mode === 'show') {
    stageEl.hidden = true;
    return;
  }
  stageEl.hidden = false;

  if (stage.mode === 'teams') {
    const teams = stage.teams?.teams || [];
    stageEl.append(el('div', 'stage-title', 'Team picker'));
    if (!teams.length || !stage.teams?.dealt) {
      stageEl.append(el('div', 'stage-sub', 'Waiting for the host to pick teams.'));
      return;
    }
    const grid = el('div', 'stage-teams');
    for (const team of teams) {
      const card = el('div', 'stage-team');
      card.style.setProperty('--team', team.color || '#5aa9ff');
      card.append(el('div', 'stage-team-num', `#${team.number}`));
      card.append(el('div', 'stage-team-name', team.name));
      const members = team.members || [];
      const names = members.map((m) => m.name).join(', ');
      card.append(el('div', 'stage-team-members', members.length ? names : 'No phones yet'));
      grid.append(card);
    }
    stageEl.append(grid);
    return;
  }

  const q = stage.quiz;
  if (!q || !q.active || q.phase === 'idle') {
    stageEl.append(el('div', 'stage-title', 'Quiz'));
    stageEl.append(el('div', 'stage-sub', 'Get ready. The first question comes next.'));
    return;
  }
  if (q.phase === 'scores') {
    stageEl.append(el('div', 'stage-title', 'Scoreboard'));
    const board = el('div', 'stage-board');
    if (!stage.scores.length) board.append(el('div', 'stage-sub', 'No scores yet.'));
    stage.scores.forEach((row, i) => {
      const line = el('div', 'stage-board-row' + (i < 3 ? ' top' : ''));
      line.append(el('span', 'rank', String(i + 1)));
      line.append(el('span', 'sname', row.name));
      line.append(el('span', 'score', String(row.score)));
      board.append(line);
    });
    stageEl.append(board);
    return;
  }
  const question = q.question;
  if (!question) return;
  stageEl.append(el('div', 'stage-sub', `Question ${q.index + 1} of ${q.total}`));
  stageEl.append(el('div', 'stage-question', question.text));
  const options = el('div', 'stage-options');
  const revealed = q.phase === 'revealed';
  question.options.forEach((text, i) => {
    const row = el('div', 'stage-option');
    if (revealed && question.correct === i) row.classList.add('correct');
    row.append(el('span', 'letter', LETTERS[i] || String(i + 1)));
    row.append(el('span', 'opt-text', text));
    if (revealed) row.append(el('span', 'count', `${q.counts?.[i] || 0} answered`));
    options.append(row);
  });
  stageEl.append(options);
}

addEventListener('message', (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === 'qr') setQrMode(data.mode, data);
  if (data.type === 'join-url') showJoinCode(String(data.setupUrl));
  if (data.type === 'stage') {
    stage.mode = ['show', 'teams', 'quiz'].includes(data.mode) ? data.mode : 'show';
    stage.teams = data.teams || null;
    stage.quiz = data.quiz || null;
    stage.scores = Array.isArray(data.scores) ? data.scores : [];
    renderStage();
  }
});

// Click anywhere for fullscreen, which is what you want on a projector.
document.body.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
});

// Tell the dashboard whether this window is really showing a picture.
setInterval(() => {
  window.opener?.postMessage({ type: 'out-status', n, live: video.videoWidth > 0, qrMode: qrState.mode }, '*');
}, 1000);

// Keep the corner text off the screen after a few seconds.
let fadeTimer = 0;
function fade() {
  clearTimeout(fadeTimer);
  tag.style.opacity = '0.85';
  hint.style.opacity = '0.85';
  fadeTimer = setTimeout(() => {
    tag.style.opacity = '0';
    hint.style.opacity = '0';
  }, 4000);
}
addEventListener('mousemove', fade);
fade();
