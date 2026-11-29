import type { CellBox } from './analyze.ts';
import { resize, crop, warpQuad, type Gray } from './raster.ts';

/** Target number height for OCR (Tesseract likes ~30-50px text). */
const GLYPH_H = 44;

/**
 * Crops a number box from the grid image, padded and scaled for OCR.
 * `refHeight` is a typical number height for the grid (e.g. the median); all
 * crops share one scale so old-style figures keep their relative sizes.
 */
export function numberCrop(grid: Gray, box: CellBox, refHeight: number): Gray {
  const h = refHeight;
  const pad = Math.max(1, Math.round(h * 0.15));
  const x0 = Math.floor(box.x0) - pad;
  const y0 = Math.floor(box.y0) - pad;
  const w = Math.ceil(box.x1) + pad - x0;
  const hh = Math.ceil(box.y1) + pad - y0;
  const c = crop(grid, x0, y0, w, hh);
  const s = GLYPH_H / h;
  return resize(c, Math.max(1, Math.round(w * s)), Math.max(1, Math.round(hh * s)));
}

export function medianHeight(boxes: CellBox[]): number {
  const hs = boxes.map((b) => b.y1 - b.y0).sort((a, b) => a - b);
  return hs.length ? hs[Math.floor(hs.length / 2)] : 1;
}

// ---------------------------------------------------------------------------
// Glyph consensus: within one puzzle every "7" is rendered identically, so
// clustering glyph images and letting each cluster vote fixes isolated OCR
// slips (common with old-style figures).

const FW = 24;
const FH = 32;

export interface GlyphFeature {
  bmp: Float32Array;
}

/**
 * Glyph image sampled at a scale shared by the whole grid (so size differences
 * are preserved), centred on the glyph's bounding box. `refHeight` is the
 * typical number height in grid pixels.
 */
export function glyphFeature(grid: Gray, b: CellBox, refHeight: number): GlyphFeature {
  const scale = (FH * 0.8) / refHeight; // feature px per grid px
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const w = FW / scale;
  const h = FH / scale;
  const q = (x: number, y: number) => ({ x, y });
  const c = warpQuad(grid, [q(cx - w / 2, cy - h / 2), q(cx + w / 2, cy - h / 2), q(cx + w / 2, cy + h / 2), q(cx - w / 2, cy + h / 2)], FW, FH);
  let min = 255;
  let max = 0;
  for (const v of c.data) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const range = Math.max(1, max - min);
  const bmp = new Float32Array(FW * FH);
  for (let i = 0; i < bmp.length; i++) bmp[i] = (max - c.data[i]) / range;
  return { bmp };
}

/** Mean absolute difference, minimised over small shifts (sub-pixel jitter). */
export function glyphDistance(a: GlyphFeature, b: GlyphFeature): number {
  let best = Infinity;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      let d = 0;
      let n = 0;
      for (let y = 1; y < FH - 1; y++) {
        const yb = y + dy;
        for (let x = 1; x < FW - 1; x++) {
          d += Math.abs(a.bmp[y * FW + x] - b.bmp[yb * FW + x + dx]);
          n++;
        }
      }
      best = Math.min(best, d / n);
    }
  }
  return best;
}

export interface NumberReading {
  /** Raw OCR text (digits only). */
  text: string;
  confidence: number;
  glyphs: CellBox[];
}

/**
 * Splits glyph boxes that are much wider than a typical digit (touching
 * digits such as "44") into equal parts, one per estimated digit.
 */
export function splitWideGlyphs(glyphLists: CellBox[][]): CellBox[][] {
  const widths = glyphLists
    .flat()
    .map((g) => g.x1 - g.x0)
    .sort((a, b) => a - b);
  if (!widths.length) return glyphLists;
  const typical = widths[Math.floor(widths.length * 0.6)];
  return glyphLists.map((list) =>
    list.flatMap((g) => {
      const w = g.x1 - g.x0;
      if (w < typical * 1.6) return [g];
      const k = Math.min(4, Math.max(2, Math.round(w / typical)));
      return Array.from({ length: k }, (_, i) => ({ ...g, x0: g.x0 + (w * i) / k, x1: g.x0 + (w * (i + 1)) / k }));
    }),
  );
}

/** A reading we believe: one digit per glyph, and no leading zero. */
export function trusted(r: NumberReading): boolean {
  return r.text.length > 0 && r.text.length === r.glyphs.length && r.text[0] !== '0';
}

/**
 * Repairs suspicious OCR readings (wrong digit count, leading zero, empty)
 * by classifying each of their glyphs against glyphs from trusted readings
 * elsewhere in the same grid (k-nearest neighbours). Trusted readings are
 * returned unchanged. Same order as `readings`.
 */
export function glyphConsensus(grid: Gray, readings: NumberReading[], maxDistance = 0.22): string[] {
  const ref = medianHeight(readings.flatMap((r) => r.glyphs));
  const known: { f: GlyphFeature; label: string }[] = [];
  for (const r of readings) {
    if (!trusted(r)) continue;
    r.glyphs.forEach((gb, i) => known.push({ f: glyphFeature(grid, gb, ref), label: r.text[i] }));
  }
  return readings.map((r) => {
    if (trusted(r) || !known.length || !r.glyphs.length) return r.text;
    const labels: string[] = [];
    for (const gb of r.glyphs) {
      const f = glyphFeature(grid, gb, ref);
      const near = known
        .map((k) => ({ d: glyphDistance(f, k.f), label: k.label }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 3)
        .filter((k) => k.d <= maxDistance);
      if (!near.length) return r.text;
      // Distance-weighted vote among the nearest neighbours.
      const votes = new Map<string, number>();
      for (const k of near) votes.set(k.label, (votes.get(k.label) ?? 0) + 1 / (k.d + 0.02));
      labels.push([...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    }
    const fixed = labels.join('');
    return fixed[0] === '0' ? r.text : fixed;
  });
}
