import './style.css';
import { snapQuad } from './analyze.ts';
import { dist, quadBounds, quadPoint, rectQuad, type Point, type Quad } from './geometry.ts';
import {
  analyzeGrid,
  copyToClipboard,
  guessSize,
  standardNumbering,
  textNumberMap,
  type Analysis,
  type OutCell,
} from './grid.ts';
import type { NumberReading } from './ocr.ts';
import { loadImage, loadPdf, type Doc, type PageSource } from './source.ts';

// ---------------------------------------------------------------------------
// DOM

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const viewport = $<HTMLDivElement>('viewport');
const view = $<HTMLCanvasElement>('view');
const loupe = $<HTMLCanvasElement>('loupe');
const empty = $<HTMLDivElement>('empty');
const pagesEl = $<HTMLDivElement>('pages');
const viewTools = $<HTMLDivElement>('view-tools');
const viewHint = $<HTMLDivElement>('view-hint');
const dropOverlay = $<HTMLDivElement>('drop-overlay');
const docName = $<HTMLSpanElement>('doc-name');
const rowsIn = $<HTMLInputElement>('rows');
const colsIn = $<HTMLInputElement>('cols');
const detectBtn = $<HTMLButtonElement>('detect');
const snapChk = $<HTMLInputElement>('snap');
const snapBtn = $<HTMLButtonElement>('snap-now');
const blackChk = $<HTMLInputElement>('detect-black');
const barsChk = $<HTMLInputElement>('detect-bars');
const numMode = $<HTMLSelectElement>('num-mode');
const preview = $<HTMLDivElement>('preview');
const blackText = $<HTMLInputElement>('black-text');
const copyBtn = $<HTMLButtonElement>('copy');
const shadeCircles = $<HTMLInputElement>('shade-circles');
const statusEl = $<HTMLDivElement>('status');
const toast = $<HTMLDivElement>('toast');
const cornerCanvases = Array.from(document.querySelectorAll<HTMLCanvasElement>('canvas.corner'));

// ---------------------------------------------------------------------------
// State

type NumMode = 'auto' | 'ocr' | 'text' | 'standard' | 'none';

interface Result {
  analysis: Analysis;
  quad: Quad;
  /** Numbers from the PDF text layer, keyed "r,c". */
  text: Map<string, string>;
  /** OCR'd numbers keyed "r,c"; null until OCR has run. */
  ocr: Map<string, string> | null;
  /** Raw OCR readings (before glyph consensus), for debugging. */
  ocrRaw?: Map<string, NumberReading>;
  ocrRunning: boolean;
  ocrFailed?: boolean;
}

interface Edit {
  black?: boolean;
  number?: string;
  circled?: boolean;
  /** Bar on this cell's right / bottom edge. */
  barRight?: boolean;
  barBottom?: boolean;
}

const state = {
  doc: null as Doc | null,
  page: 1,
  src: null as PageSource | null,
  quad: null as Quad | null,
  rows: 15,
  cols: 15,
  result: null as Result | null,
  edits: new Map<string, Edit>(),
  /** Bumped on every new analysis; stale async work checks it and bails. */
  gen: 0,
  activeCorner: 0,
  selected: null as { r: number; c: number } | null,
  /** Which thing arrow keys act on. */
  keyTarget: 'corner' as 'corner' | 'cell',
};

/** View transform: screen = work * s + (tx, ty), in CSS pixels. */
const vt = { s: 1, tx: 0, ty: 0 };

// Restore small preferences.
try {
  const saved = JSON.parse(localStorage.getItem('griddy-prefs') ?? '{}');
  if (typeof saved.snap === 'boolean') snapChk.checked = saved.snap;
  if (typeof saved.black === 'boolean') blackChk.checked = saved.black;
  if (typeof saved.bars === 'boolean') barsChk.checked = saved.bars;
  if (typeof saved.mode === 'string') numMode.value = saved.mode;
  if (typeof saved.blackText === 'string') blackText.value = saved.blackText;
  if (typeof saved.circles === 'boolean') shadeCircles.checked = saved.circles;
} catch {
  // Ignore unavailable storage.
}
function savePrefs() {
  try {
    localStorage.setItem(
      'griddy-prefs',
      JSON.stringify({
        snap: snapChk.checked,
        black: blackChk.checked,
        bars: barsChk.checked,
        mode: numMode.value,
        blackText: blackText.value,
        circles: shadeCircles.checked,
      }),
    );
  } catch {
    // Ignore.
  }
}

// ---------------------------------------------------------------------------
// Status / toast

function setStatus(msg: string, error = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', error);
}

let toastTimer = 0;
function showToast(msg: string) {
  toast.textContent = msg;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.hidden = true), 2200);
}

// ---------------------------------------------------------------------------
// Loading files

async function openFile(file: File | Blob, name = (file as File).name ?? 'pasted') {
  try {
    setStatus(`Opening ${name}…`);
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(name);
    const isImage = file.type.startsWith('image/');
    if (!isPdf && !isImage) {
      setStatus('That does not look like a PDF or an image.', true);
      return;
    }
    const doc = isPdf ? await loadPdf(name, await file.arrayBuffer()) : await loadImage(name, file);
    state.doc = doc;
    docName.textContent = name;
    empty.hidden = true;
    viewTools.hidden = false;
    renderThumbnails(doc);
    await selectPage(1);
  } catch (e) {
    console.error(e);
    setStatus(`Could not open file: ${(e as Error).message}`, true);
  }
}

async function renderThumbnails(doc: Doc) {
  pagesEl.innerHTML = '';
  pagesEl.hidden = doc.numPages < 2;
  if (doc.numPages < 2) return;
  const n = Math.min(doc.numPages, 100);
  const buttons: HTMLButtonElement[] = [];
  for (let i = 1; i <= n; i++) {
    const b = document.createElement('button');
    b.className = 'page-thumb';
    b.dataset.page = String(i);
    b.title = `Page ${i}`;
    b.innerHTML = `<span>${i}</span>`;
    b.addEventListener('click', () => selectPage(i));
    pagesEl.append(b);
    buttons.push(b);
  }
  markActivePage();
  for (let i = 1; i <= n; i++) {
    if (state.doc !== doc) return;
    const c = await doc.thumbnail(i, 128);
    buttons[i - 1].prepend(c);
  }
}

function markActivePage() {
  for (const el of pagesEl.querySelectorAll<HTMLElement>('.page-thumb')) {
    el.classList.toggle('active', Number(el.dataset.page) === state.page);
  }
}

async function selectPage(n: number) {
  if (!state.doc) return;
  state.page = n;
  markActivePage();
  setStatus(`Rendering page ${n}…`);
  const doc = state.doc;
  const src = await doc.loadPage(n);
  if (state.doc !== doc || state.page !== n) return;
  state.src = src;
  resetSelection();
  fitPage();
  setStatus(doc.numPages > 1 ? `Page ${n} of ${doc.numPages}. Drag a rectangle around the grid.` : 'Drag a rectangle around the grid.');
}

function resetSelection() {
  state.quad = null;
  state.result = null;
  state.edits.clear();
  state.selected = null;
  state.gen++;
  updateControls();
  renderPreview();
  draw();
}

// File input / drop / paste.
for (const id of ['file-input', 'file-input-2']) {
  $<HTMLInputElement>(id).addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    if (f) openFile(f);
    input.value = '';
  });
}

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  dropOverlay.hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropOverlay.hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  const f = e.dataTransfer?.files?.[0];
  if (f) openFile(f);
});
window.addEventListener('paste', (e) => {
  const target = e.target as HTMLElement;
  if (target instanceof HTMLInputElement && target.type === 'text') return;
  const items = Array.from(e.clipboardData?.items ?? []);
  const fileItem = items.find((i) => i.kind === 'file');
  const f = fileItem?.getAsFile();
  if (f) {
    e.preventDefault();
    openFile(f, f.name && f.name !== 'image.png' ? f.name : `pasted ${f.type.split('/')[1] ?? 'file'}`);
  }
});

// ---------------------------------------------------------------------------
// View transform

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  view.width = Math.round(w * dpr);
  view.height = Math.round(h * dpr);
  draw();
}
let lastViewportSize = '';
new ResizeObserver(() => {
  const size = `${viewport.clientWidth}x${viewport.clientHeight}`;
  const changed = lastViewportSize !== '' && size !== lastViewportSize;
  lastViewportSize = size;
  resizeCanvas();
  // Keep the interesting part in view when the window changes size.
  if (changed && state.src) {
    if (state.quad) zoomToGrid();
    else fitPage();
  }
}).observe(viewport);

function fitRect(x0: number, y0: number, x1: number, y1: number, margin = 0.04) {
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  const bw = (x1 - x0) * (1 + 2 * margin);
  const bh = (y1 - y0) * (1 + 2 * margin);
  vt.s = Math.min(w / bw, h / bh);
  vt.tx = w / 2 - ((x0 + x1) / 2) * vt.s;
  vt.ty = h / 2 - ((y0 + y1) / 2) * vt.s;
  draw();
}

function fitPage() {
  if (!state.src) return;
  fitRect(0, 0, state.src.canvas.width, state.src.canvas.height, 0.02);
}

function zoomToGrid() {
  if (!state.quad) return fitPage();
  const b = quadBounds(state.quad);
  fitRect(b.x0, b.y0, b.x1, b.y1, 0.12);
}

function zoomAt(factor: number, sx: number, sy: number) {
  const ns = Math.min(Math.max(vt.s * factor, 0.02), 20);
  const f = ns / vt.s;
  vt.tx = sx - (sx - vt.tx) * f;
  vt.ty = sy - (sy - vt.ty) * f;
  vt.s = ns;
  draw();
}

const toScreen = (p: Point): Point => ({ x: p.x * vt.s + vt.tx, y: p.y * vt.s + vt.ty });
const toWork = (p: Point): Point => ({ x: (p.x - vt.tx) / vt.s, y: (p.y - vt.ty) / vt.s });

$('zoom-in').addEventListener('click', () => zoomAt(1.4, viewport.clientWidth / 2, viewport.clientHeight / 2));
$('zoom-out').addEventListener('click', () => zoomAt(1 / 1.4, viewport.clientWidth / 2, viewport.clientHeight / 2));
$('zoom-fit').addEventListener('click', fitPage);
$('zoom-grid').addEventListener('click', zoomToGrid);

viewport.addEventListener(
  'wheel',
  (e) => {
    if (!state.src) return;
    e.preventDefault();
    const r = view.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) {
      zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    } else {
      vt.tx -= e.deltaX;
      vt.ty -= e.deltaY;
      draw();
    }
  },
  { passive: false },
);

// ---------------------------------------------------------------------------
// Drawing

function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function quadPath(ctx: CanvasRenderingContext2D, q: Quad, map: (p: Point) => Point) {
  const s = q.map(map);
  ctx.moveTo(s[0].x, s[0].y);
  for (let i = 1; i < 4; i++) ctx.lineTo(s[i].x, s[i].y);
  ctx.closePath();
}

/** Grid overlay: cell lines, black-cell tint and number markers. */
function drawGridOverlay(ctx: CanvasRenderingContext2D, q: Quad, map: (p: Point) => Point, lineWidth: number) {
  const res = state.result;
  const accent = cssVar('--accent');
  if (res && res.quad === q) {
    const a = res.analysis;
    const W = a.image.gray.width;
    const H = a.image.gray.height;
    const us = a.lines.xs.map((x) => x / W);
    const vs = a.lines.ys.map((y) => y / H);
    const cells = effectiveCells();
    const pt = (u: number, v: number) => map(quadPoint(q, u, v));
    // Black cells.
    ctx.fillStyle = 'rgba(47, 111, 222, 0.38)';
    for (let r = 0; r < a.rows; r++) {
      for (let c = 0; c < a.cols; c++) {
        const cell = cells[r][c];
        if (!cell.black) continue;
        const p = [pt(us[c], vs[r]), pt(us[c + 1], vs[r]), pt(us[c + 1], vs[r + 1]), pt(us[c], vs[r + 1])];
        ctx.beginPath();
        ctx.moveTo(p[0].x, p[0].y);
        for (const k of p.slice(1)) ctx.lineTo(k.x, k.y);
        ctx.fill();
      }
    }
    // Numbered cells: a small triangle in the corner.
    ctx.fillStyle = 'rgba(230, 80, 40, 0.85)';
    for (let r = 0; r < a.rows; r++) {
      for (let c = 0; c < a.cols; c++) {
        if (!cells[r][c].number) continue;
        const p0 = pt(us[c], vs[r]);
        const du = (us[c + 1] - us[c]) * 0.22;
        const dv = (vs[r + 1] - vs[r]) * 0.22;
        const p1 = pt(us[c] + du, vs[r]);
        const p2 = pt(us[c], vs[r] + dv);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.fill();
      }
    }
    // Lines.
    ctx.strokeStyle = accent;
    ctx.globalAlpha = 0.75;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    for (const u of us.slice(1, -1)) {
      const a0 = pt(u, 0);
      const a1 = pt(u, 1);
      ctx.moveTo(a0.x, a0.y);
      ctx.lineTo(a1.x, a1.y);
    }
    for (const v of vs.slice(1, -1)) {
      const a0 = pt(0, v);
      const a1 = pt(1, v);
      ctx.moveTo(a0.x, a0.y);
      ctx.lineTo(a1.x, a1.y);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
    // Bars.
    ctx.strokeStyle = 'rgba(230, 80, 40, 0.9)';
    ctx.lineWidth = lineWidth * 3;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let r = 0; r < a.rows; r++) {
      for (let c = 0; c < a.cols; c++) {
        const cell = cells[r][c];
        if (cell.barRight) {
          const a0 = pt(us[c + 1], vs[r]);
          const a1 = pt(us[c + 1], vs[r + 1]);
          ctx.moveTo(a0.x, a0.y);
          ctx.lineTo(a1.x, a1.y);
        }
        if (cell.barBottom) {
          const a0 = pt(us[c], vs[r + 1]);
          const a1 = pt(us[c + 1], vs[r + 1]);
          ctx.moveTo(a0.x, a0.y);
          ctx.lineTo(a1.x, a1.y);
        }
      }
    }
    ctx.stroke();
    ctx.lineCap = 'butt';
  }
  ctx.strokeStyle = accent;
  ctx.lineWidth = lineWidth * 2;
  ctx.beginPath();
  quadPath(ctx, q, map);
  ctx.stroke();
}

let drawQueued = false;
function draw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    drawNow();
  });
}

function drawNow() {
  const ctx = view.getContext('2d')!;
  const dpr = view.width / Math.max(1, viewport.clientWidth);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, view.width, view.height);
  const src = state.src;
  viewHint.hidden = !src || !!state.quad || !!drag;
  if (!src) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.save();
  ctx.translate(vt.tx, vt.ty);
  ctx.scale(vt.s, vt.s);
  ctx.shadowColor = 'rgba(0,0,0,0.25)';
  ctx.shadowBlur = 12;
  ctx.drawImage(src.canvas, 0, 0);
  ctx.restore();

  const q = drag?.kind === 'rect' ? drag.preview : state.quad;
  if (q) {
    // Dim everything outside the selection.
    ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
    ctx.beginPath();
    ctx.rect(0, 0, viewport.clientWidth, viewport.clientHeight);
    quadPath(ctx, q, toScreen);
    ctx.fill('evenodd');
    drawGridOverlay(ctx, q, toScreen, 1);
    if (drag?.kind !== 'rect') {
      q.forEach((p, i) => drawHandle(ctx, toScreen(p), i === state.activeCorner));
    }
  }
  drawCornerZooms();
}

function drawHandle(ctx: CanvasRenderingContext2D, p: Point, active: boolean) {
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#fff';
  ctx.fillStyle = active ? cssVar('--accent') : 'rgba(47, 111, 222, 0.55)';
  ctx.beginPath();
  ctx.arc(p.x, p.y, HANDLE_R, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(p.x - 3, p.y);
  ctx.lineTo(p.x + 3, p.y);
  ctx.moveTo(p.x, p.y - 3);
  ctx.lineTo(p.x, p.y + 3);
  ctx.stroke();
  ctx.restore();
}

/** Draws a magnified view of the page around `center` (work px). */
function drawZoom(canvas: HTMLCanvasElement, center: Point, scale: number, corner: number | null) {
  const src = state.src;
  const ctx = canvas.getContext('2d')!;
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || canvas.width;
  const cssH = canvas.clientHeight || canvas.height;
  if (canvas.width !== Math.round(cssW * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = cssVar('--stage') || '#ccc';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!src) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const map = (p: Point) => ({ x: (p.x - center.x) * scale + cssW / 2, y: (p.y - center.y) * scale + cssH / 2 });
  ctx.save();
  ctx.imageSmoothingEnabled = scale < 3;
  ctx.translate(cssW / 2 - center.x * scale, cssH / 2 - center.y * scale);
  ctx.scale(scale, scale);
  ctx.drawImage(src.canvas, 0, 0);
  ctx.restore();
  const q = state.quad;
  if (q) drawGridOverlay(ctx, q, map, 1);
  if (corner !== null) {
    // Crosshair on the corner itself.
    ctx.strokeStyle = 'rgba(230, 60, 30, 0.95)';
    ctx.lineWidth = 1;
    const c = map(center);
    ctx.beginPath();
    ctx.moveTo(c.x - 10, c.y);
    ctx.lineTo(c.x - 3, c.y);
    ctx.moveTo(c.x + 3, c.y);
    ctx.lineTo(c.x + 10, c.y);
    ctx.moveTo(c.x, c.y - 10);
    ctx.lineTo(c.x, c.y - 3);
    ctx.moveTo(c.x, c.y + 3);
    ctx.lineTo(c.x, c.y + 10);
    ctx.stroke();
  }
}

/** Zoom factor (CSS px per work px) for the corner panels: ~1.5 cells across. */
function cornerZoomScale(canvas: HTMLCanvasElement): number {
  const q = state.quad!;
  const b = quadBounds(q);
  const cell = Math.max((b.x1 - b.x0) / state.cols, 4);
  const css = canvas.clientWidth || 72;
  return Math.min(css / (cell * 1.6), 12);
}

function drawCornerZooms() {
  for (const c of cornerCanvases) {
    const i = Number(c.dataset.corner);
    c.classList.toggle('active', !!state.quad && i === state.activeCorner);
    if (!state.quad) {
      const ctx = c.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      continue;
    }
    drawZoom(c, state.quad[i], cornerZoomScale(c), i);
  }
}

// ---------------------------------------------------------------------------
// Pointer interaction on the page

const HANDLE_R = 8;
type Drag =
  | { kind: 'rect'; start: Point; preview: Quad }
  | { kind: 'corner'; index: number; offset: Point }
  | { kind: 'move'; last: Point }
  | { kind: 'pan'; last: Point };
let drag: Drag | null = null;
let spaceDown = false;

function pointerPos(e: PointerEvent): Point {
  const r = view.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function pointInQuad(p: Point, q: Quad): boolean {
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const a = q[i];
    const b = q[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

view.addEventListener('pointerdown', (e) => {
  if (!state.src) return;
  view.setPointerCapture(e.pointerId);
  const sp = pointerPos(e);
  if (e.button === 1 || e.button === 2 || spaceDown) {
    drag = { kind: 'pan', last: sp };
    return;
  }
  if (e.button !== 0) return;
  state.keyTarget = 'corner';
  if (state.quad) {
    const hit = state.quad.map((p, i) => ({ i, d: dist(toScreen(p), sp) })).sort((a, b) => a.d - b.d)[0];
    if (hit.d <= HANDLE_R + 6) {
      const cp = toScreen(state.quad[hit.i]);
      state.activeCorner = hit.i;
      drag = { kind: 'corner', index: hit.i, offset: { x: cp.x - sp.x, y: cp.y - sp.y } };
      showLoupe(sp, hit.i);
      draw();
      return;
    }
    if (pointInQuad(toWork(sp), state.quad)) {
      drag = { kind: 'move', last: sp };
      return;
    }
  }
  const w = toWork(sp);
  drag = { kind: 'rect', start: w, preview: rectQuad(w.x, w.y, w.x, w.y) };
});

view.addEventListener('pointermove', (e) => {
  const sp = pointerPos(e);
  if (!drag) {
    // Cursor feedback.
    let cursor = state.src ? 'crosshair' : 'default';
    if (spaceDown) cursor = 'grab';
    else if (state.quad) {
      if (state.quad.some((p) => dist(toScreen(p), sp) <= HANDLE_R + 6)) cursor = 'move';
      else if (pointInQuad(toWork(sp), state.quad)) cursor = 'grab';
    }
    view.style.cursor = cursor;
    return;
  }
  if (drag.kind === 'pan') {
    vt.tx += sp.x - drag.last.x;
    vt.ty += sp.y - drag.last.y;
    drag.last = sp;
    draw();
  } else if (drag.kind === 'rect') {
    const w = toWork(sp);
    drag.preview = rectQuad(drag.start.x, drag.start.y, w.x, w.y);
    draw();
  } else if (drag.kind === 'corner' && state.quad) {
    const target = toWork({ x: sp.x + drag.offset.x, y: sp.y + drag.offset.y });
    setCorner(drag.index, target, false);
    showLoupe(sp, drag.index);
  } else if (drag.kind === 'move' && state.quad) {
    const dx = (sp.x - drag.last.x) / vt.s;
    const dy = (sp.y - drag.last.y) / vt.s;
    drag.last = sp;
    state.quad = state.quad.map((p) => ({ x: p.x + dx, y: p.y + dy })) as Quad;
    state.result = null;
    draw();
  }
});

function endDrag() {
  const d = drag;
  drag = null;
  loupe.hidden = true;
  if (!d) return;
  if (d.kind === 'rect') {
    const b = quadBounds(d.preview);
    if ((b.x1 - b.x0) * vt.s < 12 || (b.y1 - b.y0) * vt.s < 12) {
      draw();
      return;
    }
    newSelection(d.preview);
  } else if (d.kind === 'corner' || d.kind === 'move') {
    scheduleAnalysis(0);
  }
  draw();
}
view.addEventListener('pointerup', endDrag);
view.addEventListener('pointercancel', endDrag);
view.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLSelectElement)) {
    if (state.keyTarget === 'corner' || !state.selected) {
      spaceDown = true;
      if (!drag) view.style.cursor = 'grab';
    }
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') spaceDown = false;
});

function showLoupe(sp: Point, corner: number) {
  if (!state.quad) return;
  loupe.hidden = false;
  const size = 200;
  const vw = viewport.clientWidth;
  // Keep the loupe away from the finger/cursor, flipping near edges.
  let x = sp.x - size - 30;
  let y = sp.y - size - 30;
  if (x < 4) x = sp.x + 30;
  if (y < 4) y = sp.y + 30;
  x = Math.min(x, vw - size - 4);
  loupe.style.left = `${x}px`;
  loupe.style.top = `${y}px`;
  const scale = Math.min(Math.max(vt.s * 4, 2), 16);
  drawZoom(loupe, state.quad[corner], scale, corner);
}

function setCorner(i: number, p: Point, analyze = true) {
  if (!state.quad) return;
  const q = state.quad.slice() as Quad;
  q[i] = p;
  state.quad = q;
  state.result = null;
  draw();
  if (analyze) scheduleAnalysis(250);
}

// Corner zoom panels: drag inside to fine-tune.
for (const c of cornerCanvases) {
  let last: Point | null = null;
  c.addEventListener('pointerdown', (e) => {
    if (!state.quad) return;
    c.setPointerCapture(e.pointerId);
    last = { x: e.clientX, y: e.clientY };
    state.activeCorner = Number(c.dataset.corner);
    state.keyTarget = 'corner';
    draw();
  });
  c.addEventListener('pointermove', (e) => {
    if (!last || !state.quad) return;
    const i = Number(c.dataset.corner);
    const s = cornerZoomScale(c);
    const p = state.quad[i];
    setCorner(i, { x: p.x + (e.clientX - last.x) / s, y: p.y + (e.clientY - last.y) / s }, false);
    last = { x: e.clientX, y: e.clientY };
  });
  const up = () => {
    if (last) scheduleAnalysis(0);
    last = null;
  };
  c.addEventListener('pointerup', up);
  c.addEventListener('pointercancel', up);
}

// ---------------------------------------------------------------------------
// Analysis

function newSelection(q: Quad) {
  if (!state.src) return;
  let quad = q;
  if (snapChk.checked) quad = snapQuad(state.src.gray, q);
  state.quad = quad;
  state.edits.clear();
  state.selected = null;
  state.activeCorner = 0;
  detectSize();
  zoomToGrid();
}

function detectSize() {
  if (!state.src || !state.quad) return;
  const { rows, cols } = guessSize(state.src, state.quad);
  setSize(rows, cols);
  setStatus(`Detected ${rows} × ${cols}.`);
  scheduleAnalysis(0);
}

function setSize(rows: number, cols: number) {
  if (rows !== state.rows || cols !== state.cols) state.edits.clear();
  state.rows = rows;
  state.cols = cols;
  rowsIn.value = String(rows);
  colsIn.value = String(cols);
}

let analysisTimer = 0;
/** True from scheduling an analysis until it has finished (or failed). */
let analysisPending = false;
function scheduleAnalysis(delay: number) {
  clearTimeout(analysisTimer);
  analysisPending = true;
  state.gen++;
  analysisTimer = window.setTimeout(runAnalysis, delay);
}

async function runAnalysis() {
  const src = state.src;
  const quad = state.quad;
  if (!src || !quad) {
    analysisPending = false;
    return;
  }
  const gen = ++state.gen;
  updateControls();
  setStatus('Analyzing grid…');
  try {
    const analysis = await analyzeGrid(src, quad, state.rows, state.cols);
    if (gen !== state.gen) return;
    const nums = await src.textNumbers();
    if (gen !== state.gen) return;
    state.result = { analysis, quad, text: textNumberMap(analysis, quad, nums), ocr: null, ocrRunning: false };
    if (state.selected && (state.selected.r >= state.rows || state.selected.c >= state.cols)) state.selected = null;
    updateControls();
    renderPreview();
    draw();
    const blacks = analysis.cells.flat().filter((c) => c.black).length;
    const bars = analysis.cells.flat().reduce((n, c) => n + +c.barRight + +c.barBottom, 0);
    setStatus(`${state.rows} × ${state.cols} grid, ${blacks} black squares${bars ? `, ${bars} bars` : ''}.`);
    maybeRunOcr();
  } catch (e) {
    console.error(e);
    if (gen === state.gen) setStatus(`Analysis failed: ${(e as Error).message}`, true);
  } finally {
    if (gen === state.gen) analysisPending = false;
  }
}

/** Which number source the current mode resolves to. */
function numberSource(): 'text' | 'ocr' | 'standard' | 'none' {
  const mode = numMode.value as NumMode;
  if (mode === 'auto') return state.result && state.result.text.size > 0 ? 'text' : 'ocr';
  return mode;
}

async function maybeRunOcr() {
  const res = state.result;
  if (!res || res.ocr || res.ocrRunning || numberSource() !== 'ocr') return;
  const gen = state.gen;
  const a = res.analysis;
  const keys: string[] = [];
  const targets = [];
  for (let r = 0; r < a.rows; r++) {
    for (let c = 0; c < a.cols; c++) {
      const cell = a.cells[r][c];
      if (cell.numberBox && !cell.black) {
        keys.push(`${r},${c}`);
        targets.push({ box: cell.numberBox, glyphs: cell.glyphs });
      }
    }
  }
  res.ocrRunning = true;
  renderPreview();
  try {
    setStatus(targets.length ? 'Loading OCR engine…' : 'No numbers found.');
    // The OCR engine is only loaded when it is needed.
    const { readNumbers } = await import('./ocr-engine.ts');
    const out = await readNumbers(
      a.image.gray,
      targets,
      (done, total) => {
        if (gen === state.gen) setStatus(`Reading numbers… ${done}/${total}`);
      },
      () => gen !== state.gen,
    );
    if (!out || gen !== state.gen) return;
    res.ocr = new Map(keys.map((k, i) => [k, out.text[i]]));
    res.ocrRaw = new Map(keys.map((k, i) => [k, out.raw[i]]));
    const unread = out.text.filter((t) => !t).length;
    setStatus(
      `${a.rows} × ${a.cols} grid, ${targets.length} numbers read` +
        (unread ? ` (${unread} unreadable: click those cells to type them)` : '') +
        '.',
    );
  } catch (e) {
    console.error(e);
    res.ocrFailed = true;
    if (gen === state.gen) setStatus(`OCR failed: ${(e as Error).message}`, true);
  } finally {
    res.ocrRunning = false;
    if (gen === state.gen) {
      renderPreview();
      draw();
    }
  }
}

/** Final cell values: detection + chosen number source + manual edits. */
function effectiveCells(): (OutCell & { pending: boolean; edited: boolean })[][] {
  const res = state.result;
  if (!res) return [];
  const a = res.analysis;
  const useBlack = blackChk.checked;
  const black = a.cells.map((row, r) =>
    row.map((cell, c) => state.edits.get(`${r},${c}`)?.black ?? (useBlack && cell.black)),
  );
  const useBars = barsChk.checked;
  const rows = a.rows;
  const cols = a.cols;
  // A bar is only meaningful between two open cells.
  const bars = {
    right: a.cells.map((row, r) =>
      row.map(
        (cell, c) =>
          c + 1 < cols &&
          !black[r][c] &&
          !black[r][c + 1] &&
          (state.edits.get(`${r},${c}`)?.barRight ?? (useBars && cell.barRight)),
      ),
    ),
    bottom: a.cells.map((row, r) =>
      row.map(
        (cell, c) =>
          r + 1 < rows &&
          !black[r][c] &&
          !black[r + 1][c] &&
          (state.edits.get(`${r},${c}`)?.barBottom ?? (useBars && cell.barBottom)),
      ),
    ),
  };
  const src = numberSource();
  const std = src === 'standard' ? standardNumbering(black, bars) : null;
  return a.cells.map((row, r) =>
    row.map((cell, c) => {
      const key = `${r},${c}`;
      const edit = state.edits.get(key);
      let number = '';
      let pending = false;
      if (!black[r][c]) {
        if (src === 'text') number = res.text.get(key) ?? '';
        else if (src === 'ocr') {
          if (res.ocr) number = res.ocr.get(key) ?? '';
          else pending = !!cell.numberBox;
        } else if (std) number = std[r][c];
      }
      if (edit?.number !== undefined) {
        number = edit.number;
        pending = false;
      }
      if (black[r][c]) number = '';
      const circled = !black[r][c] && (edit?.circled ?? cell.circled);
      return {
        black: black[r][c],
        number,
        circled,
        barRight: bars.right[r][c],
        barBottom: bars.bottom[r][c],
        pending,
        edited: edit?.number !== undefined,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// Preview grid

let previewDims = '';
function renderPreview() {
  const res = state.result;
  if (!res) {
    preview.innerHTML = '';
    previewDims = '';
    return;
  }
  const cells = effectiveCells();
  const { rows, cols } = res.analysis;
  // Rebuild the DOM only when the size changes; otherwise update in place so
  // clicks and double-clicks keep hitting the same elements.
  if (previewDims !== `${rows}x${cols}`) {
    previewDims = `${rows}x${cols}`;
    preview.innerHTML = '';
    const avail = (preview.parentElement?.clientWidth || 300) - 4;
    const cellPx = Math.max(12, Math.min(28, Math.floor((avail - (cols - 1)) / cols)));
    preview.style.gridTemplateColumns = `repeat(${cols}, ${cellPx}px)`;
    preview.style.setProperty('--num-size', `${Math.max(7, Math.round(cellPx * 0.38))}px`);
    preview.tabIndex = 0;
    const frag = document.createDocumentFragment();
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const d = document.createElement('div');
        d.className = 'pcell';
        d.dataset.r = String(r);
        d.dataset.c = String(c);
        const n = document.createElement('span');
        n.className = 'num';
        d.append(n);
        frag.append(d);
      }
    }
    preview.append(frag);
  }
  const els = preview.children;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cell = cells[r][c];
      const d = els[r * cols + c] as HTMLElement;
      d.classList.toggle('black', cell.black);
      d.classList.toggle('pending', cell.pending && !cell.black);
      d.classList.toggle('edited', cell.edited);
      d.classList.toggle('circled', cell.circled);
      d.classList.toggle('sel', state.selected?.r === r && state.selected?.c === c);
      // Bars: thick inset edges on both cells next to the bar.
      const shadows: string[] = [];
      if (cell.barRight) shadows.push('inset -2px 0 0 var(--bar)');
      if (c > 0 && cells[r][c - 1].barRight) shadows.push('inset 2px 0 0 var(--bar)');
      if (cell.barBottom) shadows.push('inset 0 -2px 0 var(--bar)');
      if (r > 0 && cells[r - 1][c].barBottom) shadows.push('inset 0 2px 0 var(--bar)');
      d.style.boxShadow = shadows.join(', ');
      d.firstElementChild!.textContent = cell.number;
    }
  }
}

function cellFromEvent(e: Event): { r: number; c: number } | null {
  const el = (e.target as HTMLElement).closest<HTMLElement>('.pcell');
  if (!el) return null;
  return { r: Number(el.dataset.r), c: Number(el.dataset.c) };
}

preview.addEventListener('click', (e) => {
  const rc = cellFromEvent(e);
  if (!rc) return;
  if (e.shiftKey) {
    // Shift+click toggles the bar on the nearest edge of the cell.
    const el = (e.target as HTMLElement).closest<HTMLElement>('.pcell')!;
    const b = el.getBoundingClientRect();
    const fx = (e.clientX - b.left) / b.width;
    const fy = (e.clientY - b.top) / b.height;
    const side = [
      { d: fx, dr: 0, dc: -1 },
      { d: 1 - fx, dr: 0, dc: 1 },
      { d: fy, dr: -1, dc: 0 },
      { d: 1 - fy, dr: 1, dc: 0 },
    ].sort((p, q) => p.d - q.d)[0];
    toggleBar(rc.r, rc.c, side.dr, side.dc);
  }
  state.selected = rc;
  state.keyTarget = 'cell';
  preview.focus();
  renderPreview();
});

preview.addEventListener('dblclick', (e) => {
  if (e.shiftKey) return;
  const rc = cellFromEvent(e);
  if (rc) toggleBlack(rc.r, rc.c);
});

function editCell(r: number, c: number, change: Edit) {
  const key = `${r},${c}`;
  state.edits.set(key, { ...state.edits.get(key), ...change });
  renderPreview();
  draw();
}

function toggleBlack(r: number, c: number) {
  const cur = effectiveCells()[r][c];
  editCell(r, c, { black: !cur.black });
}

/** Toggles the bar between (r, c) and its neighbour (r + dr, c + dc). */
function toggleBar(r: number, c: number, dr: number, dc: number) {
  // Bars are stored on the cell to the left of / above the edge.
  const r0 = Math.min(r, r + dr);
  const c0 = Math.min(c, c + dc);
  const a = state.result?.analysis;
  if (!a || r0 < 0 || c0 < 0 || r0 + Math.abs(dr) >= a.rows || c0 + Math.abs(dc) >= a.cols) return;
  const cur = effectiveCells()[r0][c0];
  if (dc) editCell(r0, c0, { barRight: !cur.barRight });
  else editCell(r0, c0, { barBottom: !cur.barBottom });
}

preview.addEventListener('keydown', (e) => {
  const sel = state.selected;
  if (!sel || !state.result) return;
  const { rows, cols } = state.result.analysis;
  const cur = effectiveCells()[sel.r][sel.c];
  const move = (dr: number, dc: number) => {
    state.selected = { r: Math.min(rows - 1, Math.max(0, sel.r + dr)), c: Math.min(cols - 1, Math.max(0, sel.c + dc)) };
    renderPreview();
  };
  if (/^[0-9]$/.test(e.key)) {
    editCell(sel.r, sel.c, { number: (cur.number + e.key).slice(-4), black: false });
  } else if (e.key === 'Backspace') {
    editCell(sel.r, sel.c, { number: cur.number.slice(0, -1) });
  } else if (e.key === 'Delete') {
    editCell(sel.r, sel.c, { number: '' });
  } else if (e.key === ' ' || e.key === '.' || e.key === '#') {
    toggleBlack(sel.r, sel.c);
  } else if (e.key === 'o' || e.key === 'O') {
    editCell(sel.r, sel.c, { circled: !cur.circled });
  } else if (e.shiftKey && e.key.startsWith('Arrow')) {
    const [dr, dc] = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key] ?? [0, 0];
    toggleBar(sel.r, sel.c, dr, dc);
  } else if (e.key === 'ArrowLeft') move(0, -1);
  else if (e.key === 'ArrowRight') move(0, 1);
  else if (e.key === 'ArrowUp') move(-1, 0);
  else if (e.key === 'ArrowDown') move(1, 0);
  else if (e.key === 'Escape') {
    state.selected = null;
    renderPreview();
  } else return;
  e.preventDefault();
  e.stopPropagation();
});

// Arrow keys nudge the active corner when the page has focus.
window.addEventListener('keydown', (e) => {
  if (!state.quad || state.keyTarget !== 'corner') return;
  const t = e.target as HTMLElement;
  if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t === preview) return;
  const step = (e.shiftKey ? 10 : 1) / Math.max(vt.s, 0.25);
  const d: Record<string, Point> = {
    ArrowLeft: { x: -step, y: 0 },
    ArrowRight: { x: step, y: 0 },
    ArrowUp: { x: 0, y: -step },
    ArrowDown: { x: 0, y: step },
  };
  const v = d[e.key];
  if (!v) return;
  e.preventDefault();
  const p = state.quad[state.activeCorner];
  setCorner(state.activeCorner, { x: p.x + v.x, y: p.y + v.y });
});

// ---------------------------------------------------------------------------
// Controls

function updateControls() {
  const hasQuad = !!state.quad;
  detectBtn.disabled = !hasQuad;
  snapBtn.disabled = !hasQuad;
  copyBtn.disabled = !state.result;
}

function onSizeInput() {
  const r = Math.round(Number(rowsIn.value));
  const c = Math.round(Number(colsIn.value));
  if (!(r >= 1 && r <= 99 && c >= 1 && c <= 99)) return;
  if (r === state.rows && c === state.cols) return;
  setSize(r, c);
  if (state.quad) scheduleAnalysis(300);
}
rowsIn.addEventListener('input', onSizeInput);
colsIn.addEventListener('input', onSizeInput);
detectBtn.addEventListener('click', detectSize);
snapBtn.addEventListener('click', () => {
  if (!state.src || !state.quad) return;
  state.quad = snapQuad(state.src.gray, state.quad);
  state.result = null;
  draw();
  scheduleAnalysis(0);
});
snapChk.addEventListener('change', savePrefs);
for (const chk of [blackChk, barsChk]) {
  chk.addEventListener('change', () => {
    savePrefs();
    renderPreview();
    draw();
  });
}
numMode.addEventListener('change', () => {
  savePrefs();
  // Number edits made under another mode are kept (they are explicit fixes).
  renderPreview();
  draw();
  maybeRunOcr();
});
blackText.addEventListener('input', savePrefs);
shadeCircles.addEventListener('change', savePrefs);

copyBtn.addEventListener('click', async () => {
  if (!state.result) return;
  const cells = effectiveCells();
  try {
    await copyToClipboard(cells, {
      blackText: blackText.value,
      includeNumbers: true,
      circleFill: shadeCircles.checked ? '#fde9a9' : '',
    });
    const pending = cells.flat().some((c) => c.pending);
    showToast(pending ? 'Copied (some numbers were still being read)' : `Copied ${state.rows} × ${state.cols} grid`);
  } catch (e) {
    setStatus(`Copy failed: ${(e as Error).message}`, true);
  }
});

// ---------------------------------------------------------------------------
// Test / debugging hooks

/** True once the current selection is fully analysed (numbers included). */
function isSettled(): boolean {
  if (!state.quad || analysisPending) return false;
  const res = state.result;
  if (!res) return true; // Analysis failed; the status line says why.
  if (res.quad !== state.quad || res.analysis.rows !== state.rows || res.analysis.cols !== state.cols) return false;
  if (res.ocrRunning) return false;
  return numberSource() !== 'ocr' || !!res.ocr || !!res.ocrFailed;
}

const pageToWork = (p: Point): Point => ({ x: p.x * state.src!.workScale, y: p.y * state.src!.workScale });
const workToPage = (p: Point): Point => ({ x: p.x / state.src!.workScale, y: p.y / state.src!.workScale });

/** Uses exact corners (page units, TL/TR/BR/BL) without snapping. */
function setCorners(corners: Point[], detect: boolean) {
  if (!state.src) return;
  state.quad = corners.map(pageToWork) as Quad;
  state.edits.clear();
  state.selected = null;
  if (detect) detectSize();
  else scheduleAnalysis(0);
  zoomToGrid();
}

/** The current setup as a golden-test config (see test/golden/README.md). */
function exportCase(): string {
  if (!state.src || !state.quad || !state.doc) return '# Open a file and select a grid first.';
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const names = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
  const corners = state.quad.map(workToPage).map((p, i) => `  - [${r2(p.x)}, ${r2(p.y)}]  # ${names[i]}`);
  const lines = [
    '# Griddy golden test case. Coordinates are PDF points (image pixels for',
    '# images) from the top-left of the page.',
    `file: ${JSON.stringify(state.doc.name)}`,
    `page: ${state.page}`,
    'corners:',
    ...corners,
    `rows: ${state.rows}`,
    `cols: ${state.cols}`,
    `numbers: ${numMode.value}`,
    `detect_black: ${blackChk.checked}`,
    `detect_bars: ${barsChk.checked}`,
    `black_text: ${JSON.stringify(blackText.value || '#')}`,
    `shade_circles: ${shadeCircles.checked}`,
  ];
  if (state.edits.size) lines.push('# Note: manual edits in the preview are not part of the test case.');
  return lines.join('\n') + '\n';
}

(window as unknown as { griddy: unknown }).griddy = {
  state,
  newSelection: (q: Quad) => newSelection(q),
  setCorners,
  effectiveCells,
  isSettled,
  exportCase,
  workToScreen: toScreen,
  pageToScreen: (p: Point) => toScreen(pageToWork(p)),
};

// With ?debug in the URL, offer the current setup as a test-case config.
if (new URLSearchParams(location.search).has('debug')) {
  const b = document.createElement('button');
  b.className = 'btn small';
  b.textContent = 'Copy test case YAML';
  b.addEventListener('click', async () => {
    await navigator.clipboard.writeText(exportCase());
    showToast('Test case YAML copied');
  });
  copyBtn.after(b);
}

updateControls();
drawCornerZooms();
