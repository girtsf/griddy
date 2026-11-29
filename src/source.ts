import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { mapQuad, quadBounds, type Point, type Quad } from './geometry.ts';
import { grayFromRGBA, type Gray } from './raster.ts';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** A number found in the PDF's text layer, positioned in work pixels. */
export interface TextNumber {
  text: string;
  x: number;
  y: number;
}

/**
 * One page (or image) we are working on. "Work pixels" are the coordinates of
 * `canvas`, a moderately high-resolution render used for display and snapping.
 */
export interface PageSource {
  /** Work pixels per page unit (PDF points for PDFs, image pixels for images). */
  workScale: number;
  canvas: HTMLCanvasElement;
  gray: Gray;
  /**
   * Returns a high-resolution grayscale render of the area around `quad`
   * (aiming for `cellPx` pixels per cell) and the quad in its coordinates.
   */
  hiRes(quad: Quad, rows: number, cols: number, cellPx: number): Promise<{ gray: Gray; quad: Quad }>;
  /** Digit strings from the PDF text layer (empty for images / scans). */
  textNumbers(): Promise<TextNumber[]>;
}

export interface Doc {
  name: string;
  numPages: number;
  thumbnail(page: number, width: number): Promise<HTMLCanvasElement>;
  loadPage(page: number): Promise<PageSource>;
}

const WORK_LONG_SIDE = 3000;
const MAX_REGION_SIDE = 4096;

function canvasGray(c: HTMLCanvasElement): Gray {
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  const d = ctx.getImageData(0, 0, c.width, c.height);
  return grayFromRGBA(d.data, c.width, c.height);
}

function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

async function renderPdf(page: pdfjs.PDFPageProxy, viewport: pdfjs.PageViewport, w: number, h: number) {
  const canvas = newCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport, background: '#fff' }).promise;
  return canvas;
}

export async function loadPdf(name: string, data: ArrayBuffer): Promise<Doc> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(data) }).promise;
  return {
    name,
    numPages: doc.numPages,
    async thumbnail(n, width) {
      const page = await doc.getPage(n);
      const vp1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: width / vp1.width });
      return renderPdf(page, vp, vp.width, vp.height);
    },
    async loadPage(n) {
      const page = await doc.getPage(n);
      const vp1 = page.getViewport({ scale: 1 });
      const workScale = WORK_LONG_SIDE / Math.max(vp1.width, vp1.height);
      const vp = page.getViewport({ scale: workScale });
      const canvas = await renderPdf(page, vp, vp.width, vp.height);
      const gray = canvasGray(canvas);
      let text: Promise<TextNumber[]> | null = null;
      return {
        workScale,
        canvas,
        gray,
        async hiRes(quad, rows, cols, cellPx) {
          // Region in scale-1 viewport units, padded slightly.
          const b = quadBounds(mapQuad(quad, (p) => ({ x: p.x / workScale, y: p.y / workScale })));
          const pad = Math.max(b.x1 - b.x0, b.y1 - b.y0) * 0.02;
          const x0 = Math.max(0, b.x0 - pad);
          const y0 = Math.max(0, b.y0 - pad);
          const x1 = Math.min(vp1.width, b.x1 + pad);
          const y1 = Math.min(vp1.height, b.y1 + pad);
          const want = Math.max((cellPx * cols) / (b.x1 - b.x0), (cellPx * rows) / (b.y1 - b.y0));
          const cap = MAX_REGION_SIDE / Math.max(x1 - x0, y1 - y0);
          const s = Math.max(Math.min(want, cap), Math.min(workScale, cap));
          const rvp = page.getViewport({ scale: s, offsetX: -x0 * s, offsetY: -y0 * s });
          const canvas = await renderPdf(page, rvp, (x1 - x0) * s, (y1 - y0) * s);
          const toRegion = (p: Point) => ({ x: (p.x / workScale - x0) * s, y: (p.y / workScale - y0) * s });
          return { gray: canvasGray(canvas), quad: mapQuad(quad, toRegion) };
        },
        textNumbers() {
          text ??= (async () => {
            const tc = await page.getTextContent();
            const out: TextNumber[] = [];
            for (const item of tc.items) {
              if (!('str' in item) || !/\d/.test(item.str)) continue;
              const [, , c, d, e, f] = item.transform as number[];
              const size = Math.hypot(c, d) || item.height;
              const [bx, by] = vp1.convertToViewportPoint(e, f);
              const str = item.str;
              const len = str.length;
              // Split runs like "12  13" into tokens, placing each proportionally.
              for (const m of str.matchAll(/\d+/g)) {
                const mid = (m.index! + m[0].length / 2) / len;
                const x = bx + item.width * mid;
                const y = by - size * 0.35;
                out.push({ text: m[0], x: x * workScale, y: y * workScale });
              }
            }
            return out;
          })();
          return text;
        },
      };
    },
  };
}

export async function loadImage(name: string, blob: Blob): Promise<Doc> {
  const bmp = await createImageBitmap(blob);
  // Upscale small images a bit (helps thin lines and small digits); cap huge ones.
  const long = Math.max(bmp.width, bmp.height);
  const scale = long < 1500 ? Math.min(3, 1500 / long) : Math.min(1, 6000 / long);
  const canvas = newCanvas(bmp.width * scale, bmp.height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const gray = canvasGray(canvas);
  const source: PageSource = {
    workScale: scale,
    canvas,
    gray,
    async hiRes(quad) {
      return { gray, quad };
    },
    async textNumbers() {
      return [];
    },
  };
  return {
    name,
    numPages: 1,
    async thumbnail(_n, width) {
      const t = newCanvas(width, (width * canvas.height) / canvas.width);
      t.getContext('2d')!.drawImage(canvas, 0, 0, t.width, t.height);
      return t;
    },
    async loadPage() {
      return source;
    },
  };
}
