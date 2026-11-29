import type { Quad } from './geometry.ts';
import { subQuad } from './geometry.ts';
import { binarize, inkThreshold, otsu, warpQuad, type Gray } from './raster.ts';

export interface CellBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface GridLines {
  /** N+1 x-positions (in warped image pixels) of the column boundaries. */
  xs: number[];
  /** M+1 y-positions of the row boundaries. */
  ys: number[];
}

// ---------------------------------------------------------------------------
// Snapping a rough selection to the outer border of the grid.

/**
 * Refines a rough quad so its edges sit on the outer border of the grid.
 * Works in a rectified copy of the (slightly expanded) region: the outer border
 * is the outermost row/column that is dark along most of its length.
 */
export function snapQuad(img: Gray, q: Quad, margin = 0.06): Quad {
  let cur = q;
  for (let iter = 0; iter < 2; iter++) {
    const ex = subQuad(cur, -margin, -margin, 1 + margin, 1 + margin);
    const approxW = Math.hypot(cur[1].x - cur[0].x, cur[1].y - cur[0].y) * (1 + 2 * margin);
    const approxH = Math.hypot(cur[3].x - cur[0].x, cur[3].y - cur[0].y) * (1 + 2 * margin);
    // Sample at (at least) source resolution so thin lines survive.
    const scale = Math.min(1, 2500 / Math.max(approxW, approxH));
    const W = Math.max(20, Math.round(approxW * Math.max(scale, 1)));
    const H = Math.max(20, Math.round(approxH * Math.max(scale, 1)));
    const w = warpQuad(img, ex, Math.min(W, 4000), Math.min(H, 4000));
    const bin = binarize(w, inkThreshold(w));
    // Longest (nearly) unbroken dark run in every row and column: the outer
    // border is a long straight line, unlike text or other page furniture.
    const colRun = new Float32Array(w.width);
    const rowRun = new Float32Array(w.height);
    const gap = 2;
    const curCol = new Int32Array(w.width);
    const missCol = new Int32Array(w.width);
    for (let y = 0; y < w.height; y++) {
      let run = 0;
      let miss = 0;
      let best = 0;
      for (let x = 0; x < w.width; x++) {
        const d = bin[y * w.width + x];
        if (d) {
          run += 1 + miss;
          miss = 0;
        } else if (run > 0 && miss < gap) {
          miss++;
        } else {
          run = 0;
          miss = 0;
        }
        if (run > best) best = run;
        if (d) {
          curCol[x] += 1 + missCol[x];
          missCol[x] = 0;
        } else if (curCol[x] > 0 && missCol[x] < gap) {
          missCol[x]++;
        } else {
          curCol[x] = 0;
          missCol[x] = 0;
        }
        if (curCol[x] > colRun[x]) colRun[x] = curCol[x];
      }
      rowRun[y] = best;
    }
    for (let x = 0; x < w.width; x++) colRun[x] /= w.height;
    for (let y = 0; y < w.height; y++) rowRun[y] /= w.width;
    const colFrac = colRun;
    const rowFrac = rowRun;
    const edges = (prof: Float32Array) => {
      const max = Math.max(...prof);
      if (max < 0.3) return null;
      const t = max * 0.6;
      let a = 0;
      while (a < prof.length && prof[a] < t) a++;
      let b = prof.length - 1;
      while (b >= 0 && prof[b] < t) b--;
      if (b - a < prof.length * 0.3) return null;
      return [a / prof.length, (b + 1) / prof.length];
    };
    const ce = edges(colFrac);
    const re = edges(rowFrac);
    if (!ce || !re) return cur;
    // Convert from expanded-normalized coordinates back to cur-normalized.
    const toCur = (t: number) => t * (1 + 2 * margin) - margin;
    cur = subQuad(cur, toCur(ce[0]), toCur(re[0]), toCur(ce[1]), toCur(re[1]));
    margin = 0.02;
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Grid size detection.

/** Transition profiles: how often a pixel differs from its neighbour along each axis. */
function transitionProfiles(bin: Uint8Array, W: number, H: number) {
  const px = new Float32Array(W);
  const py = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W - 1; x++) {
      if (bin[row + x] !== bin[row + x + 1]) {
        px[x] += 0.5;
        px[x + 1] += 0.5;
      }
    }
  }
  for (let y = 0; y < H - 1; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      if (bin[row + x] !== bin[row + W + x]) {
        py[y] += 0.5;
        py[y + 1] += 0.5;
      }
    }
  }
  for (let x = 0; x < W; x++) px[x] /= H;
  for (let y = 0; y < H; y++) py[y] /= W;
  return { px, py };
}

function windowMax(p: Float32Array, center: number, half: number): number {
  const a = Math.max(0, Math.floor(center - half));
  const b = Math.min(p.length - 1, Math.ceil(center + half));
  let m = 0;
  for (let i = a; i <= b; i++) if (p[i] > m) m = p[i];
  return m;
}

/** Scores how well N evenly spaced cells explain the transition profile. */
function scoreCount(p: Float32Array, n: number): number {
  const L = p.length;
  const s = L / n;
  const half = Math.max(1, s * 0.07);
  let lines = 0;
  for (let k = 1; k < n; k++) lines += windowMax(p, k * s, half);
  let mids = 0;
  for (let k = 0; k < n; k++) mids += windowMax(p, (k + 0.5) * s, half);
  return lines / (n - 1) - mids / n;
}

export function detectCount(p: Float32Array, min = 3, max = 60): { n: number; scores: number[] } {
  const scores: number[] = [];
  const upper = Math.min(max, Math.floor(p.length / 6));
  let best = -Infinity;
  for (let n = min; n <= upper; n++) {
    scores[n] = scoreCount(p, n);
    best = Math.max(best, scores[n]);
  }
  // Sub-multiples (N/3, N/5, ...) can score as well as N itself, while
  // multiples score clearly worse, so take the largest N close to the best.
  let n = min;
  for (let k = min; k <= upper; k++) if (scores[k] >= best * 0.85) n = k;
  return { n, scores };
}

/**
 * Line evidence along one axis: dark pixels that are not deep inside a large
 * dark area (thin lines and the edges of black cells both count).
 */
function lineEvidence(bin: Uint8Array, W: number, H: number, vertical: boolean, d: number): Float32Array {
  const L = vertical ? W : H;
  const M = vertical ? H : W;
  const ev = new Float32Array(L);
  const at = (i: number, j: number) => (vertical ? bin[j * W + i] : bin[i * W + j]);
  for (let i = 0; i < L; i++) {
    let n = 0;
    for (let j = 0; j < M; j++) {
      if (!at(i, j)) continue;
      const before = i - d >= 0 ? at(i - d, j) : 0;
      const after = i + d < L ? at(i + d, j) : 0;
      if (!before || !after) n++;
    }
    ev[i] = n / M;
  }
  // Light smoothing.
  const out = new Float32Array(L);
  for (let i = 0; i < L; i++) out[i] = (ev[Math.max(0, i - 1)] + 2 * ev[i] + ev[Math.min(L - 1, i + 1)]) / 4;
  return out;
}

function sample(p: Float32Array, x: number): number {
  if (x < 0 || x > p.length - 1) return 0;
  const i = Math.floor(x);
  const f = x - i;
  return p[i] * (1 - f) + (p[Math.min(i + 1, p.length - 1)] ?? 0) * f;
}

/**
 * Fits evenly spaced boundaries (offset + spacing) to the line evidence and
 * returns the N+1 line centres, clamped to the image.
 */
export function fitLattice(ev: Float32Array, n: number): number[] {
  const L = ev.length;
  const s0 = L / n;
  let best = { score: -1, a: 0, s: s0 };
  for (let s = s0 * 0.96; s <= s0 * 1.005; s += Math.max(0.02, s0 * 0.0006)) {
    const span = s * n;
    // Offsets that keep the lattice roughly inside the image.
    const aMin = Math.min(-0.02 * s0, L - span - 0.02 * s0);
    const aMax = Math.max(0.12 * s0, L - span + 0.02 * s0);
    for (let a = aMin; a <= aMax; a += 0.25) {
      let score = 0;
      for (let k = 0; k <= n; k++) score += sample(ev, a + k * s);
      if (score > best.score) best = { score, a, s };
    }
  }
  const out: number[] = [];
  for (let k = 0; k <= n; k++) out.push(Math.min(L, Math.max(0, best.a + k * best.s)));
  out[0] = Math.min(out[0], out[1] - 1);
  return out;
}

export interface GridImage {
  gray: Gray;
  /** Lenient binarization (catches faint grid lines); 1 = dark. */
  bin: Uint8Array;
  /** Strict threshold separating black fill from white/shaded cells. */
  blackThreshold: number;
}

export function prepare(gray: Gray): GridImage {
  return { gray, bin: binarize(gray, inkThreshold(gray)), blackThreshold: otsu(gray) };
}

export function detectSize(g: GridImage): { rows: number; cols: number } {
  const { px, py } = transitionProfiles(g.bin, g.gray.width, g.gray.height);
  return { cols: detectCount(px).n, rows: detectCount(py).n };
}

export function findLines(g: GridImage, rows: number, cols: number): GridLines {
  const W = g.gray.width;
  const H = g.gray.height;
  const dx = Math.max(2, Math.round((W / cols) * 0.12));
  const dy = Math.max(2, Math.round((H / rows) * 0.12));
  return {
    xs: fitLattice(lineEvidence(g.bin, W, H, true, dx), cols),
    ys: fitLattice(lineEvidence(g.bin, W, H, false, dy), rows),
  };
}

// ---------------------------------------------------------------------------
// Cell analysis.

export interface CellInfo {
  /** Fraction of dark pixels in the cell interior. */
  darkness: number;
  black: boolean;
  /** Bounding box (in warped grid pixels) of a probable clue number, if any. */
  numberBox: CellBox | null;
  /** Individual glyph boxes of the number, left to right. */
  glyphs: CellBox[];
  /** A circle drawn in the cell, if any. */
  circled: boolean;
}

export function cellBox(lines: GridLines, r: number, c: number): CellBox {
  return { x0: lines.xs[c], y0: lines.ys[r], x1: lines.xs[c + 1], y1: lines.ys[r + 1] };
}

function darkFraction(g: GridImage, b: CellBox, inset: number): number {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  const x0 = Math.round(b.x0 + w * inset);
  const x1 = Math.round(b.x1 - w * inset);
  const y0 = Math.round(b.y0 + h * inset);
  const y1 = Math.round(b.y1 - h * inset);
  let dark = 0;
  let total = 0;
  const W = g.gray.width;
  const d = g.gray.data;
  const t = g.blackThreshold;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (d[y * W + x] < t) dark++;
      total++;
    }
  }
  return total ? dark / total : 0;
}

interface Component {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  area: number;
  /** Touches the right or bottom edge of the search area (cut-off shapes). */
  touchesFar: boolean;
}

/** 4-connected components of dark pixels inside the given rectangle. */
function components(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  isDark: (x: number, y: number) => boolean,
): Component[] {
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return [];
  const seen = new Uint8Array(w * h);
  const out: Component[] = [];
  const stack: number[] = [];
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const idx = j * w + i;
      if (seen[idx] || !isDark(x0 + i, y0 + j)) continue;
      const c: Component = { x0: i, y0: j, x1: i, y1: j, area: 0, touchesFar: false };
      seen[idx] = 1;
      stack.push(idx);
      while (stack.length) {
        const k = stack.pop()!;
        const ci = k % w;
        const cj = (k - ci) / w;
        c.area++;
        if (ci < c.x0) c.x0 = ci;
        if (ci > c.x1) c.x1 = ci;
        if (cj < c.y0) c.y0 = cj;
        if (cj > c.y1) c.y1 = cj;
        if (ci === w - 1 || cj === h - 1) c.touchesFar = true;
        const nb = [
          ci > 0 ? k - 1 : -1,
          ci < w - 1 ? k + 1 : -1,
          cj > 0 ? k - w : -1,
          cj < h - 1 ? k + w : -1,
        ];
        for (const n of nb) {
          if (n < 0 || seen[n]) continue;
          const ni = n % w;
          const nj = (n - ni) / w;
          if (!isDark(x0 + ni, y0 + nj)) continue;
          seen[n] = 1;
          stack.push(n);
        }
      }
      c.x0 += x0;
      c.x1 += x0;
      c.y0 += y0;
      c.y1 += y0;
      out.push(c);
    }
  }
  return out;
}

/**
 * Threshold halfway between the local background (cell paper, possibly
 * shaded) and the darkest ink. Null if there is no meaningful ink.
 */
function localInkThreshold(g: GridImage, x0: number, y0: number, x1: number, y1: number): number | null {
  const hist = new Array<number>(256).fill(0);
  const W = g.gray.width;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      hist[g.gray.data[y * W + x]]++;
      n++;
    }
  }
  if (!n) return null;
  const pct = (p: number) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= n * p) return v;
    }
    return 255;
  };
  const bg = pct(0.5);
  let darkest = 0;
  while (darkest < 256 && hist[darkest] === 0) darkest++;
  if (bg - darkest < 50) return null;
  return bg - (bg - darkest) * 0.3;
}

export interface Ring {
  cx: number;
  cy: number;
  r: number;
  /** Half-width of the band (px) around radius r that belongs to the ring. */
  band: number;
}

/**
 * Detects a circle drawn inside the cell (as in themed puzzles): a radius at
 * which most directions around the centre hit dark pixels.
 */
function findRing(g: GridImage, b: CellBox): Ring | null {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const R = Math.min(w, h) / 2;
  const thr = localInkThreshold(g, Math.round(b.x0), Math.round(b.y0), Math.round(b.x1), Math.round(b.y1));
  if (thr === null) return null;
  const W = g.gray.width;
  const H = g.gray.height;
  const dark = (x: number, y: number) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    return xi >= 0 && yi >= 0 && xi < W && yi < H && g.gray.data[yi * W + xi] < thr;
  };
  const ANG = 96;
  let best = { f: 0, r: 0 };
  for (let r = R * 0.3; r <= R * 0.97; r += 0.75) {
    let hits = 0;
    for (let k = 0; k < ANG; k++) {
      const a = (k / ANG) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      // Allow a pixel of slack radially.
      if (dark(cx + ca * r, cy + sa * r) || dark(cx + ca * (r + 1), cy + sa * (r + 1)) || dark(cx + ca * (r - 1), cy + sa * (r - 1))) hits++;
    }
    const f = hits / ANG;
    if (f > best.f) best = { f, r };
  }
  if (best.f < 0.7) return null;
  // Measure thickness: radii around the best one that are still mostly dark.
  let band = 1.5;
  for (let dr = 1; dr < R * 0.15; dr += 0.75) {
    let hits = 0;
    for (let k = 0; k < ANG; k++) {
      const a = (k / ANG) * Math.PI * 2;
      if (dark(cx + Math.cos(a) * (best.r + dr), cy + Math.sin(a) * (best.r + dr))) hits++;
      if (dark(cx + Math.cos(a) * (best.r - dr), cy + Math.sin(a) * (best.r - dr))) hits++;
    }
    if (hits / (2 * ANG) < 0.25) break;
    band = dr + 1.5;
  }
  return { cx, cy, r: best.r, band: band + 1.5 };
}

/**
 * Finds small glyph-like blobs in the upper part of a cell (where clue
 * numbers live), ignoring grid lines, circles and neighbouring black cells.
 */
function findNumber(g: GridImage, b: CellBox, ring: Ring | null): { box: CellBox; glyphs: CellBox[] } | null {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  // Search area: the cell minus a thin inset (so grid lines touch the border
  // and get discarded), limited to the top ~60%.
  const inset = Math.max(1, Math.round(Math.min(w, h) * 0.03));
  const x0 = Math.round(b.x0) + inset;
  const y0 = Math.round(b.y0) + inset;
  const x1 = Math.round(b.x1) - inset;
  const y1 = Math.round(b.y0 + h * 0.62);
  const thr = localInkThreshold(g, x0, y0, x1, y1);
  if (thr === null) return null;
  const W = g.gray.width;
  const d = g.gray.data;
  let isDark = (x: number, y: number) => d[y * W + x] < thr;
  if (ring) {
    // Ignore the circle's own pixels.
    const { cx, cy, r, band } = ring;
    isDark = (x, y) => d[y * W + x] < thr && Math.abs(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - r) > band;
  }
  const comps = components(x0, y0, x1, y1, isDark);
  const minArea = Math.max(3, w * h * 0.0015);
  const blobs = comps.filter((c) => {
    const cw = c.x1 - c.x0 + 1;
    const ch = c.y1 - c.y0 + 1;
    // Numbers sit top-left; anything running into the right or bottom edge of
    // the search area is a grid line, circle or neighbouring fill.
    if (c.touchesFar) return false;
    if (c.area < minArea) return false;
    if (ch > h * 0.5 || cw > w * 0.45) return false; // Circles, letters, etc.
    if (ch < h * 0.06) return false; // Specks / dashes.
    if (c.area < cw * ch * 0.1) return false; // Thin arcs (circles), not glyphs.
    if (c.y0 > b.y0 + h * 0.5) return false;
    return true;
  });
  if (!blobs.length) return null;
  // Cluster around the top-most-left glyph: numbers are a horizontal run.
  blobs.sort((a, c) => a.x0 - c.x0);
  const seed = blobs.reduce((a, c) => (c.y0 + c.x0 * 0.2 < a.y0 + a.x0 * 0.2 ? c : a));
  const midY = (seed.y0 + seed.y1) / 2;
  const sh = seed.y1 - seed.y0 + 1;
  const run = blobs.filter((c) => {
    const cm = (c.y0 + c.y1) / 2;
    return Math.abs(cm - midY) < sh * 0.9 + h * 0.05;
  });
  const box: CellBox = {
    x0: Math.min(...run.map((c) => c.x0)),
    y0: Math.min(...run.map((c) => c.y0)),
    x1: Math.max(...run.map((c) => c.x1)) + 1,
    y1: Math.max(...run.map((c) => c.y1)) + 1,
  };
  // Merge pieces that overlap horizontally (broken strokes) into one glyph.
  const glyphs: CellBox[] = [];
  for (const c of run) {
    const gb = { x0: c.x0, y0: c.y0, x1: c.x1 + 1, y1: c.y1 + 1 };
    const last = glyphs[glyphs.length - 1];
    if (last) {
      const overlap = Math.min(last.x1, gb.x1) - Math.max(last.x0, gb.x0);
      if (overlap > 0.5 * Math.min(last.x1 - last.x0, gb.x1 - gb.x0)) {
        last.x0 = Math.min(last.x0, gb.x0);
        last.y0 = Math.min(last.y0, gb.y0);
        last.x1 = Math.max(last.x1, gb.x1);
        last.y1 = Math.max(last.y1, gb.y1);
        continue;
      }
    }
    glyphs.push(gb);
  }
  return { box, glyphs };
}

export function analyzeCells(
  g: GridImage,
  lines: GridLines,
  opts: { blackThreshold?: number } = {},
): CellInfo[][] {
  const rows = lines.ys.length - 1;
  const cols = lines.xs.length - 1;
  const thr = opts.blackThreshold ?? 0.5;
  const out: CellInfo[][] = [];
  for (let r = 0; r < rows; r++) {
    const row: CellInfo[] = [];
    for (let c = 0; c < cols; c++) {
      const b = cellBox(lines, r, c);
      const darkness = darkFraction(g, b, 0.2);
      const black = darkness > thr;
      const ring = black ? null : findRing(g, b);
      const num = black ? null : findNumber(g, b, ring);
      row.push({ darkness, black, numberBox: num?.box ?? null, glyphs: num?.glyphs ?? [], circled: !!ring });
    }
    out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Barred grids: thick lines between some cells.

export interface Bars {
  /** right[r][c]: thick bar between cells (r, c) and (r, c + 1). Last column is always false. */
  right: boolean[][];
  /** bottom[r][c]: thick bar between cells (r, c) and (r + 1, c). Last row is always false. */
  bottom: boolean[][];
  /** Measured line thickness (px) of each interior edge; NaN where not measured. */
  rightPx: number[][];
  bottomPx: number[][];
}

/** Paper and ink grey levels of the grid image. */
function paperInk(g: Gray): { paper: number; ink: number } {
  const hist = new Array<number>(256).fill(0);
  for (const v of g.data) hist[v]++;
  const pct = (p: number) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= g.data.length * p) return v;
    }
    return 255;
  };
  return { paper: pct(0.6), ink: pct(0.005) };
}

/**
 * Thickness (px) of the grid line crossing a cell edge. `at(i, j)` reads the
 * darkness (0..1) at position i across the line and j along it. The ink run
 * nearest the expected position is measured at several points along the
 * middle of the edge; a low percentile ignores digits and circles that touch
 * the line in places.
 */
function edgeThickness(at: (i: number, j: number) => number, center: number, j0: number, j1: number, reach: number): number {
  const out: number[] = [];
  const steps = 12;
  for (let k = 0; k < steps; k++) {
    const j = Math.round(j0 + ((j1 - j0) * (k + 0.5)) / steps);
    // Darkest-enough pixel closest to the expected line position.
    let seed = -1;
    for (let d = 0; d <= reach && seed < 0; d++) {
      for (const i of d ? [center - d, center + d] : [center]) {
        if (at(i, j) > 0.5) {
          seed = i;
          break;
        }
      }
    }
    if (seed < 0) {
      out.push(0);
      continue;
    }
    let sum = 0;
    for (let i = seed; at(i, j) > 0.2 && i >= center - reach * 2; i--) sum += at(i, j);
    for (let i = seed + 1; at(i, j) > 0.2 && i <= center + reach * 2; i++) sum += at(i, j);
    out.push(sum);
  }
  out.sort((a, b) => a - b);
  return out[Math.floor(out.length * 0.25)];
}

/**
 * Finds thick bars between cells (barred crosswords) by measuring every
 * interior edge and splitting the thicknesses into thin and thick groups.
 * Edges next to black cells are not lines and are skipped. Returns no bars
 * unless the thick group is clearly thicker (normal grids have one width).
 */
export function detectBars(g: GridImage, lines: GridLines, black: boolean[][]): Bars {
  const rows = lines.ys.length - 1;
  const cols = lines.xs.length - 1;
  const W = g.gray.width;
  const H = g.gray.height;
  const { paper, ink } = paperInk(g.gray);
  const range = Math.max(1, paper - ink);
  const dark = (x: number, y: number) =>
    x < 0 || y < 0 || x >= W || y >= H ? 0 : Math.min(1, Math.max(0, (paper - g.gray.data[y * W + x]) / range));
  const grid = <T>(v: T) => Array.from({ length: rows }, () => new Array<T>(cols).fill(v));
  const rightPx = grid(NaN);
  const bottomPx = grid(NaN);
  const all: number[] = [];
  const cw = W / cols;
  const ch = H / rows;
  if (paper - ink >= 60) {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (black[r][c]) continue;
        if (c + 1 < cols && !black[r][c + 1]) {
          const x = Math.round(lines.xs[c + 1]);
          const y0 = lines.ys[r] + (lines.ys[r + 1] - lines.ys[r]) * 0.15;
          const y1 = lines.ys[r + 1] - (lines.ys[r + 1] - lines.ys[r]) * 0.15;
          rightPx[r][c] = edgeThickness((i, j) => dark(i, j), x, y0, y1, Math.max(2, Math.round(cw * 0.12)));
          all.push(rightPx[r][c]);
        }
        if (r + 1 < rows && !black[r + 1][c]) {
          const y = Math.round(lines.ys[r + 1]);
          const x0 = lines.xs[c] + (lines.xs[c + 1] - lines.xs[c]) * 0.15;
          const x1 = lines.xs[c + 1] - (lines.xs[c + 1] - lines.xs[c]) * 0.15;
          bottomPx[r][c] = edgeThickness((i, j) => dark(j, i), y, x0, x1, Math.max(2, Math.round(ch * 0.12)));
          all.push(bottomPx[r][c]);
        }
      }
    }
  }
  const limit = barThreshold(all, Math.min(cw, ch));
  const isBar = (t: number) => limit !== null && t >= limit;
  return {
    right: rightPx.map((row) => row.map(isBar)),
    bottom: bottomPx.map((row) => row.map(isBar)),
    rightPx,
    bottomPx,
  };
}

/**
 * Thickness from which an edge counts as a bar, or null if the edges don't
 * fall into two clearly different groups. Splits the sorted values where
 * the between-group variance is largest (Otsu in 1D).
 */
export function barThreshold(values: number[], cell: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length < 4) return null;
  const total = v.reduce((a, b) => a + b, 0);
  let best = { score: -1, k: 0 };
  let acc = 0;
  for (let k = 1; k < v.length; k++) {
    acc += v[k - 1];
    if (v[k] === v[k - 1]) continue;
    const m0 = acc / k;
    const m1 = (total - acc) / (v.length - k);
    const score = k * (v.length - k) * (m1 - m0) ** 2;
    if (score > best.score) best = { score, k };
  }
  if (best.score < 0) return null;
  const lo = v.slice(0, best.k);
  const hi = v.slice(best.k);
  const median = (a: number[]) => a[Math.floor(a.length / 2)];
  const thin = median(lo);
  const thick = median(hi);
  // Clearly thicker, by a visible margin, and the groups don't blur together.
  if (thick < thin * 1.7 || thick - thin < Math.max(1.5, cell * 0.02)) return null;
  if (hi[0] - lo[lo.length - 1] < (thick - thin) * 0.25) return null;
  // Bars are walls between some cells, never most edges.
  if (hi.length > v.length * 0.6) return null;
  return (thin + thick) / 2;
}

/** Rectified grid size to sample at: aim for ~`cellPx` pixels per cell. */
export function warpSizeFor(q: Quad, cellPx: number, rows?: number, cols?: number) {
  const top = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y);
  const bottom = Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y);
  const left = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y);
  const right = Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y);
  let W = Math.max(top, bottom);
  let H = Math.max(left, right);
  if (rows && cols) {
    W = Math.max(W, cols * cellPx);
    H = Math.max(H, rows * cellPx);
  }
  const s = Math.min(1, 4000 / Math.max(W, H));
  return { width: Math.round(W * s), height: Math.round(H * s) };
}

export function warpGrid(img: Gray, q: Quad, width: number, height: number): GridImage {
  return prepare(warpQuad(img, q, width, height));
}
