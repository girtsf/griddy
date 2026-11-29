import { makeGray, type Gray } from '../src/raster.ts';

export interface SynthGrid {
  img: Gray;
  /** Outer border rectangle in image px. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cell: number;
}

/** Draws a crossword-like grid into a white image. */
export function synthGrid(opts: {
  rows: number;
  cols: number;
  cell: number;
  line?: number;
  border?: number;
  margin?: number;
  black?: Set<string>;
  circles?: Set<string>;
  /** Thick bars on the right ("r,c|") or bottom ("r,c_") edge of a cell. */
  bars?: Set<string>;
  barWidth?: number;
  /** Cells that get a small "number" blob in the top-left corner. */
  numbers?: Set<string>;
  gray?: number;
}): SynthGrid {
  const { rows, cols, cell } = opts;
  const line = opts.line ?? 2;
  const border = opts.border ?? 4;
  const margin = opts.margin ?? 60;
  const W = cols * cell + margin * 2;
  const H = rows * cell + margin * 2;
  const img = makeGray(W, H);
  const ink = opts.gray ?? 0;
  const fill = (x0: number, y0: number, x1: number, y1: number, v = ink) => {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(H, Math.round(y1)); y++)
      for (let x = Math.max(0, Math.round(x0)); x < Math.min(W, Math.round(x1)); x++) img.data[y * W + x] = v;
  };
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = margin + c * cell;
      const y = margin + r * cell;
      const key = `${r},${c}`;
      if (opts.black?.has(key)) fill(x, y, x + cell, y + cell);
      if (opts.circles?.has(key)) {
        const cx = x + cell / 2;
        const cy = y + cell / 2;
        const rad = cell * 0.46;
        for (let yy = Math.floor(y); yy < y + cell; yy++)
          for (let xx = Math.floor(x); xx < x + cell; xx++)
            if (Math.abs(Math.hypot(xx + 0.5 - cx, yy + 0.5 - cy) - rad) < 1) img.data[yy * W + xx] = ink;
      }
      if (opts.numbers?.has(key)) {
        // Two "digits": small solid bars, like a two-digit clue number.
        const h = cell * 0.25;
        const w = cell * 0.1;
        fill(x + cell * 0.08, y + cell * 0.08, x + cell * 0.08 + w, y + cell * 0.08 + h);
        fill(x + cell * 0.22, y + cell * 0.08, x + cell * 0.22 + w, y + cell * 0.08 + h);
      }
    }
  }
  for (let k = 0; k <= cols; k++) fill(margin + k * cell - line / 2, margin, margin + k * cell + line / 2, margin + rows * cell);
  for (let k = 0; k <= rows; k++) fill(margin, margin + k * cell - line / 2, margin + cols * cell, margin + k * cell + line / 2);
  const bw = opts.barWidth ?? 6;
  for (const b of opts.bars ?? []) {
    const [r, c] = b.slice(0, -1).split(',').map(Number);
    const x = margin + c * cell;
    const y = margin + r * cell;
    if (b.endsWith('|')) fill(x + cell - bw / 2, y, x + cell + bw / 2, y + cell);
    else fill(x, y + cell - bw / 2, x + cell, y + cell + bw / 2);
  }
  const bx0 = margin - border / 2;
  const by0 = margin - border / 2;
  const bx1 = margin + cols * cell + border / 2;
  const by1 = margin + rows * cell + border / 2;
  fill(bx0, by0, bx1, by0 + border);
  fill(bx0, by1 - border, bx1, by1);
  fill(bx0, by0, bx0 + border, by1);
  fill(bx1 - border, by0, bx1, by1);
  // Some page furniture: a "title" bar and text-ish dashes.
  fill(margin, margin / 4, margin + cell * 3, margin / 4 + 8);
  for (let i = 0; i < 6; i++) fill(margin + i * 14, H - margin / 2, margin + i * 14 + 9, H - margin / 2 + 6);
  return { img, x0: bx0, y0: by0, x1: bx1, y1: by1, cell };
}
