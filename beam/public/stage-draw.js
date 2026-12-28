// The join code, team board and quiz screen drawn on a 1280x720 canvas: the dashboard's NDI
// picture and Screen Display's mixer both use these.
import { QR_CORNER_NDI, pickQrCorner, cleanQrCaption } from './qr-options.js';

export const NDI_W = 1280;
export const NDI_H = 720;
let ndiCtx = null;
let state = null;
let qrImage = null;

// What to draw on, and what to draw: { appMode, teams, quiz, qrSize, qrCorner, qrCaption, qrShowUrl, info }.
export function useStage(ctx, data, qr) {
  ndiCtx = ctx;
  state = data;
  qrImage = qr;
}

export function drawNdiQrFull() {
  const size = Math.round(NDI_H * 0.74);
  const x = (NDI_W - size) / 2;
  const y = Math.round(NDI_H * 0.05);
  ndiCtx.drawImage(qrImage, x, y, size, size);
  ndiCtx.fillStyle = '#fff';
  ndiCtx.font = '600 34px -apple-system, BlinkMacSystemFont, sans-serif';
  ndiCtx.textAlign = 'center';
  ndiCtx.textBaseline = 'alphabetic';
  ndiCtx.fillText('Scan to join the light show', NDI_W / 2, y + size + 46);
}

function drawNdiFittedText(text, cx, cy, maxWidth, weight, fontPx, family, color) {
  let px = fontPx;
  ndiCtx.font = `${weight} ${px}px ${family}`;
  while (px > 8 && ndiCtx.measureText(text).width > maxWidth) {
    px -= 1;
    ndiCtx.font = `${weight} ${px}px ${family}`;
  }
  let shown = text;
  if (ndiCtx.measureText(shown).width > maxWidth) {
    while (shown.length > 1 && ndiCtx.measureText(shown + '...').width > maxWidth) shown = shown.slice(0, -1);
    shown += '...';
  }
  ndiCtx.fillStyle = color;
  ndiCtx.textAlign = 'center';
  ndiCtx.textBaseline = 'middle';
  ndiCtx.fillText(shown, cx, cy);
  ndiCtx.textBaseline = 'alphabetic';
}

export function drawNdiQrCorner() {
  const preset = QR_CORNER_NDI[state.qrSize] || QR_CORNER_NDI.medium;
  const size = Math.round(NDI_H * preset.size);
  const pad = Math.round(NDI_H * preset.pad);
  const margin = Math.round(NDI_H * 0.045);
  const gap = Math.round(NDI_H * 0.008);
  const corner = pickQrCorner(state.qrCorner);
  const caption = cleanQrCaption(state.qrCaption);
  const urlText = state.qrShowUrl ? String(state.info?.setupUrl || '').replace(/^https?:\/\//, '') : '';
  const capFont = Math.round(NDI_H * preset.caption);
  const urlFont = Math.round(NDI_H * preset.url);
  const capH = caption ? Math.round(capFont * 1.2) : 0;
  const urlH = urlText ? Math.round(urlFont * 1.2) : 0;
  const textH = (caption ? gap + capH : 0) + (urlText ? gap + urlH : 0);
  const w = size + pad * 2;
  const h = size + pad * 2 + textH;
  let x = NDI_W - margin - w;
  let y = NDI_H - margin - h;
  if (corner === 'bl') {
    x = margin;
    y = NDI_H - margin - h;
  } else if (corner === 'tr') {
    x = NDI_W - margin - w;
    y = margin;
  } else if (corner === 'tl') {
    x = margin;
    y = margin;
  }

  ndiCtx.save();
  ndiCtx.shadowColor = 'rgba(0, 0, 0, 0.5)';
  ndiCtx.shadowBlur = 22;
  ndiCtx.shadowOffsetY = 4;
  ndiCtx.fillStyle = '#fff';
  ndiCtx.beginPath();
  ndiCtx.roundRect(x, y, w, h, Math.round(NDI_H * preset.radius));
  ndiCtx.fill();
  ndiCtx.restore();

  ndiCtx.drawImage(qrImage, x + pad, y + pad, size, size);
  let textTop = y + pad + size;
  if (caption) {
    textTop += gap;
    drawNdiFittedText(caption, x + w / 2, textTop + capH / 2, size, 600, capFont, '-apple-system, BlinkMacSystemFont, sans-serif', '#14181d');
    textTop += capH;
  }
  if (urlText) {
    textTop += gap;
    drawNdiFittedText(urlText, x + w / 2, textTop + urlH / 2, size, 500, urlFont, 'Menlo, monospace', '#4b5763');
  }
}

// ---------- stage on the main output (NDI and Syphon) ----------
// The output windows already draw the team board and quiz screen. Draw the same
// screen on the 1280x720 canvas that feeds NDI and Syphon.

const NDI_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
const NDI_LETTERS = ['A', 'B', 'C', 'D'];

function ndiPanel(x, y, w, h, r, fill, stroke = '', lineWidth = 3) {
  ndiCtx.beginPath();
  ndiCtx.roundRect(x, y, w, h, r);
  ndiCtx.fillStyle = fill;
  ndiCtx.fill();
  if (stroke) {
    ndiCtx.lineWidth = lineWidth;
    ndiCtx.strokeStyle = stroke;
    ndiCtx.stroke();
  }
}

// One line, scaled down to fit the width. Long text ends with an ellipsis.
function ndiText(text, x, y, maxWidth, fontPx, weight, color, align = 'left') {
  let px = fontPx;
  let shown = String(text ?? '');
  ndiCtx.font = `${weight} ${px}px ${NDI_FONT}`;
  while (px > 10 && ndiCtx.measureText(shown).width > maxWidth) {
    px -= 1;
    ndiCtx.font = `${weight} ${px}px ${NDI_FONT}`;
  }
  if (ndiCtx.measureText(shown).width > maxWidth) {
    while (shown.length > 1 && ndiCtx.measureText(shown + '…').width > maxWidth) shown = shown.slice(0, -1);
    shown += '…';
  }
  ndiCtx.fillStyle = color;
  ndiCtx.textAlign = align;
  ndiCtx.textBaseline = 'middle';
  ndiCtx.fillText(shown, x, y);
  ndiCtx.textBaseline = 'alphabetic';
}

// Word-wrapped text, up to maxLines lines. A line that is still too wide shrinks.
function ndiWrap(text, x, y, maxWidth, fontPx, weight, color, align, maxLines, lineHeight) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  ndiCtx.font = `${weight} ${fontPx}px ${NDI_FONT}`;
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (!line || ndiCtx.measureText(next).width <= maxWidth) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines && shown.length) {
    let last = shown[shown.length - 1];
    while (last.length > 1 && ndiCtx.measureText(last + '…').width > maxWidth) last = last.slice(0, -1);
    shown[shown.length - 1] = last + '…';
  }
  shown.forEach((row, i) => {
    let px = fontPx;
    ndiCtx.font = `${weight} ${px}px ${NDI_FONT}`;
    while (px > 10 && ndiCtx.measureText(row).width > maxWidth) {
      px -= 1;
      ndiCtx.font = `${weight} ${px}px ${NDI_FONT}`;
    }
    ndiCtx.fillStyle = color;
    ndiCtx.textAlign = align;
    ndiCtx.textBaseline = 'middle';
    ndiCtx.fillText(row, x, y + i * lineHeight);
  });
  ndiCtx.textBaseline = 'alphabetic';
  return shown.length;
}

function drawNdiTeams() {
  ndiText('Team picker', NDI_W / 2, 58, NDI_W - 120, 54, 800, '#fff', 'center');
  const teams = state.teams?.teams || [];
  if (!teams.length || !state.teams?.dealt) {
    ndiText('Waiting for the host to pick teams.', NDI_W / 2, NDI_H / 2, NDI_W - 160, 32, 400, '#9fb0c2', 'center');
    return;
  }
  const cols = Math.min(4, Math.ceil(Math.sqrt(teams.length)));
  const rows = Math.ceil(teams.length / cols);
  const gap = 20;
  const left = 60;
  const right = NDI_W - 60;
  const top = 116;
  const bottom = NDI_H - 48;
  const cardW = (right - left - gap * (cols - 1)) / cols;
  const cardH = (bottom - top - gap * (rows - 1)) / rows;
  const pad = 24;
  teams.forEach((team, i) => {
    const x = left + (i % cols) * (cardW + gap);
    const y = top + Math.floor(i / cols) * (cardH + gap);
    ndiPanel(x, y, cardW, cardH, 18, 'rgba(255,255,255,0.06)', 'rgba(255,255,255,0.14)', 2);
    ndiCtx.fillStyle = team.color || '#5aa9ff';
    ndiCtx.beginPath();
    ndiCtx.roundRect(x, y, 12, cardH, [18, 0, 0, 18]);
    ndiCtx.fill();
    const innerX = x + pad + 8;
    const innerW = cardW - pad * 2 - 8;
    ndiText(`#${team.number}`, innerX, y + 36, innerW, 34, 800, team.color || '#5aa9ff');
    ndiText(team.name, innerX, y + 76, innerW, 26, 700, '#fff');
    const members = (team.members || []).map((m) => m.name).join(', ');
    const lineH = 22;
    const maxLines = Math.max(1, Math.floor((cardH - 112) / lineH));
    ndiWrap(members || 'No phones yet', innerX, y + 108, innerW, 17, 400, '#b9c6d4', 'left', maxLines, lineH);
  });
}

function drawNdiQuiz() {
  const q = state.quiz;
  if (!q || !q.active || q.phase === 'idle') {
    ndiText('Quiz', NDI_W / 2, 300, NDI_W - 160, 56, 800, '#fff', 'center');
    ndiText('Get ready. The first question comes next.', NDI_W / 2, 368, NDI_W - 200, 30, 400, '#9fb0c2', 'center');
    return;
  }
  if (q.phase === 'scores') {
    ndiText('Scoreboard', NDI_W / 2, 58, NDI_W - 120, 52, 800, '#fff', 'center');
    const scores = q.scores || [];
    if (!scores.length) {
      ndiText('No scores yet.', NDI_W / 2, NDI_H / 2, NDI_W - 160, 32, 400, '#9fb0c2', 'center');
      return;
    }
    const boardX = 180;
    const boardW = NDI_W - boardX * 2;
    const top = 116;
    const bottom = NDI_H - 44;
    const gap = 10;
    const rowH = Math.max(20, Math.min(62, (bottom - top - gap * (scores.length - 1)) / scores.length));
    const show = Math.min(scores.length, Math.max(1, Math.floor((bottom - top + gap) / (rowH + gap))));
    for (let i = 0; i < show; i += 1) {
      const row = scores[i];
      const y = top + i * (rowH + gap);
      ndiPanel(boardX, y, boardW, rowH, 14, 'rgba(255,255,255,0.07)');
      const cy = y + rowH / 2;
      const rankColor = i < 3 ? '#f5c451' : '#8fa2b6';
      ndiText(String(i + 1), boardX + 42, cy, 40, Math.min(28, rowH * 0.48), 800, rankColor, 'center');
      ndiText(row.name, boardX + 88, cy, boardW - 230, Math.min(30, rowH * 0.5), 600, '#fff');
      ndiText(String(row.score), boardX + boardW - 32, cy, 80, Math.min(36, rowH * 0.58), 800, '#fff', 'right');
    }
    return;
  }
  const question = q.question;
  if (!question) return;
  ndiText(`Question ${q.index + 1} of ${q.total}`, NDI_W / 2, 48, NDI_W - 160, 28, 400, '#9fb0c2', 'center');
  ndiWrap(question.text, NDI_W / 2, 116, NDI_W - 200, 44, 800, '#fff', 'center', 3, 52);
  const revealed = q.phase === 'revealed';
  const options = question.options || [];
  const rows = Math.max(1, Math.ceil(options.length / 2));
  const gap = 20;
  const left = 100;
  const right = NDI_W - 100;
  const top = rows > 2 ? 330 : 340;
  const bottom = NDI_H - 56;
  const boxW = (right - left - gap) / 2;
  const boxH = (bottom - top - gap * (rows - 1)) / rows;
  options.forEach((text, i) => {
    const x = left + (i % 2) * (boxW + gap);
    const y = top + Math.floor(i / 2) * (boxH + gap);
    const correct = revealed && question.correct === i;
    ndiPanel(
      x, y, boxW, boxH, 16,
      correct ? 'rgba(56,211,159,0.2)' : 'rgba(255,255,255,0.07)',
      correct ? '#38d39f' : 'rgba(255,255,255,0.16)',
      4,
    );
    const cy = y + boxH / 2;
    const r = Math.min(26, boxH * 0.32);
    ndiCtx.beginPath();
    ndiCtx.arc(x + 34 + r, cy, r, 0, Math.PI * 2);
    ndiCtx.fillStyle = correct ? '#38d39f' : 'rgba(255,255,255,0.12)';
    ndiCtx.fill();
    ndiText(NDI_LETTERS[i] || String(i + 1), x + 34 + r, cy, r * 2, Math.max(14, r * 0.95), 800, correct ? '#04121f' : '#fff', 'center');
    const countW = revealed ? 150 : 0;
    const textX = x + 34 + r * 2 + 22;
    ndiText(text, textX, cy, boxW - (textX - x) - 20 - countW, Math.min(28, boxH * 0.34), 600, '#fff');
    if (revealed) ndiText(`${q.counts?.[i] || 0} answered`, x + boxW - 20, cy, 130, 19, 400, '#9fb0c2', 'right');
  });
}

export function drawNdiStage() {
  const g = ndiCtx.createRadialGradient(NDI_W / 2, 0, 0, NDI_W / 2, 0, NDI_H * 1.1);
  g.addColorStop(0, '#162230');
  g.addColorStop(0.75, '#05080b');
  ndiCtx.fillStyle = g;
  ndiCtx.fillRect(0, 0, NDI_W, NDI_H);
  if (state.appMode === 'teams') drawNdiTeams();
  else drawNdiQuiz();
}
