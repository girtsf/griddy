import { analyzeCells, detectSize, findLines, warpGrid, warpSizeFor, type CellBox, type GridImage, type GridLines } from './analyze.ts';
import { applyH, invert3, squareToQuad, type Quad } from './geometry.ts';
import type { PageSource, TextNumber } from './source.ts';

export interface Cell {
  black: boolean;
  /** Detected number ink in this cell (OCR candidates). */
  numberBox: CellBox | null;
  glyphs: CellBox[];
  darkness: number;
  circled: boolean;
}

/** What gets exported: one spreadsheet cell per grid cell. */
export interface OutCell {
  black: boolean;
  number: string;
  circled: boolean;
}

export interface Analysis {
  rows: number;
  cols: number;
  /** Rectified high-resolution grid image the cells were measured on. */
  image: GridImage;
  lines: GridLines;
  cells: Cell[][];
}

/** Guesses rows and columns from the work-resolution image. */
export function guessSize(src: PageSource, quad: Quad): { rows: number; cols: number } {
  const sz = warpSizeFor(quad, 0);
  const scale = Math.max(1, 1200 / Math.max(sz.width, sz.height));
  const g = warpGrid(src.gray, quad, Math.round(sz.width * scale), Math.round(sz.height * scale));
  return detectSize(g);
}

export async function analyzeGrid(src: PageSource, quad: Quad, rows: number, cols: number): Promise<Analysis> {
  const CELL = 90;
  const hi = await src.hiRes(quad, rows, cols, CELL);
  const sz = warpSizeFor(hi.quad, CELL, rows, cols);
  const image = warpGrid(hi.gray, hi.quad, sz.width, sz.height);
  const lines = findLines(image, rows, cols);
  const info = analyzeCells(image, lines);
  const cells = info.map((row) =>
    row.map(
      (c): Cell => ({ black: c.black, numberBox: c.numberBox, glyphs: c.glyphs, darkness: c.darkness, circled: c.circled }),
    ),
  );
  return { rows, cols, image, lines, cells };
}

/** Places text-layer numbers (work px) into cells, keyed "r,c". */
export function textNumberMap(a: Analysis, quad: Quad, nums: TextNumber[]): Map<string, string> {
  const inv = invert3(squareToQuad(quad));
  const W = a.image.gray.width;
  const H = a.image.gray.height;
  const placed = new Map<string, { text: string; x: number }[]>();
  for (const n of nums) {
    const uv = applyH(inv, n.x, n.y);
    if (uv.x < 0 || uv.y < 0 || uv.x >= 1 || uv.y >= 1) continue;
    const c = indexOf(a.lines.xs, uv.x * W);
    const r = indexOf(a.lines.ys, uv.y * H);
    if (c < 0 || r < 0) continue;
    const key = `${r},${c}`;
    if (!placed.has(key)) placed.set(key, []);
    placed.get(key)!.push({ text: n.text, x: n.x });
  }
  const out = new Map<string, string>();
  for (const [key, list] of placed) {
    out.set(
      key,
      list
        .sort((p, q) => p.x - q.x)
        .map((p) => p.text)
        .join(''),
    );
  }
  return out;
}

function indexOf(bounds: number[], v: number): number {
  for (let i = 0; i < bounds.length - 1; i++) if (v >= bounds[i] && v < bounds[i + 1]) return i;
  return -1;
}

/** Standard crossword numbering derived from the black squares. */
export function standardNumbering(black: boolean[][]): string[][] {
  const rows = black.length;
  const cols = black[0]?.length ?? 0;
  const open = (r: number, c: number) => r >= 0 && c >= 0 && r < rows && c < cols && !black[r][c];
  let n = 1;
  return black.map((row, r) =>
    row.map((b, c) => {
      if (b) return '';
      const across = !open(r, c - 1) && open(r, c + 1);
      const down = !open(r - 1, c) && open(r + 1, c);
      return across || down ? String(n++) : '';
    }),
  );
}

// ---------------------------------------------------------------------------
// Clipboard export.

export interface ExportOptions {
  /** Text placed in black cells (e.g. "" or "#"). */
  blackText: string;
  includeNumbers: boolean;
  /** Background colour for circled cells in the HTML flavour ('' = none). */
  circleFill: string;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
}

export function toTSV(cells: OutCell[][], o: ExportOptions): string {
  return cells
    .map((row) => row.map((c) => (c.black ? o.blackText : o.includeNumbers ? c.number : '')).join('\t'))
    .join('\n');
}

/** HTML table: Google Sheets keeps background colours and borders on paste. */
export function toHTML(cells: OutCell[][], o: ExportOptions): string {
  const border = 'border:1px solid #000;';
  const rows = cells
    .map((row) => {
      const tds = row
        .map((c) => {
          if (c.black) return `<td style="${border}background-color:#000000;color:#ffffff">${escapeHtml(o.blackText)}</td>`;
          const bg = c.circled && o.circleFill ? o.circleFill : '#ffffff';
          return `<td style="${border}background-color:${bg};vertical-align:top">${o.includeNumbers ? escapeHtml(c.number) : ''}</td>`;
        })
        .join('');
      return `<tr>${tds}</tr>`;
    })
    .join('');
  return `<meta charset="utf-8"><table style="border-collapse:collapse">${rows}</table>`;
}

export async function copyToClipboard(cells: OutCell[][], o: ExportOptions): Promise<void> {
  const tsv = toTSV(cells, o);
  const html = toHTML(cells, o);
  if (navigator.clipboard && 'write' in navigator.clipboard && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([tsv], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ]);
      return;
    } catch {
      // Fall through to the legacy path.
    }
  }
  // Legacy fallback: copy event lets us set both flavours.
  const onCopy = (e: ClipboardEvent) => {
    e.clipboardData?.setData('text/plain', tsv);
    e.clipboardData?.setData('text/html', html);
    e.preventDefault();
  };
  document.addEventListener('copy', onCopy);
  try {
    if (!document.execCommand('copy')) throw new Error('Copy was blocked by the browser.');
  } finally {
    document.removeEventListener('copy', onCopy);
  }
}
