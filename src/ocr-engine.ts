import { createWorker, type Worker } from 'tesseract.js';
import { glyphConsensus, medianHeight, numberCrop, splitWideGlyphs, trusted, type NumberReading } from './ocr.ts';
import { resize } from './raster.ts';
import { makeGray, type Gray } from './raster.ts';
import type { CellBox } from './analyze.ts';

let workerPromise: Promise<Worker> | null = null;

function vendor(path: string): string {
  return new URL(`vendor/tesseract/${path}`, document.baseURI).href;
}

/** Lazily starts the (self-hosted) Tesseract worker. */
export function getWorker(onStatus?: (s: string) => void): Promise<Worker> {
  workerPromise ??= (async () => {
    onStatus?.('Loading OCR engine…');
    const w = await createWorker('eng', 1, {
      workerPath: vendor('worker.min.js'),
      corePath: vendor(''),
      langPath: vendor(''),
      gzip: true,
    });
    await w.setParameters({
      tessedit_char_whitelist: '0123456789',
      // PSM 7: treat the image as a single text line.
      tessedit_pageseg_mode: '7' as never,
    });
    return w;
  })();
  workerPromise.catch(() => (workerPromise = null));
  return workerPromise;
}

function grayToCanvas(g: Gray, pad: number): HTMLCanvasElement {
  const p = makeGray(g.width + 2 * pad, g.height + 2 * pad);
  for (let y = 0; y < g.height; y++) {
    p.data.set(g.data.subarray(y * g.width, (y + 1) * g.width), (y + pad) * p.width + pad);
  }
  const c = document.createElement('canvas');
  c.width = p.width;
  c.height = p.height;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(p.width, p.height);
  for (let i = 0; i < p.data.length; i++) {
    const v = p.data[i];
    img.data[i * 4] = v;
    img.data[i * 4 + 1] = v;
    img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export interface OcrTarget {
  box: CellBox;
  glyphs: CellBox[];
}

/**
 * Reads every clue number. `isCancelled` lets a newer analysis abort this one.
 */
export async function readNumbers(
  grid: Gray,
  targets: OcrTarget[],
  onProgress: (done: number, total: number) => void,
  isCancelled: () => boolean,
): Promise<{ text: string[]; raw: NumberReading[] } | null> {
  if (!targets.length) return { text: [], raw: [] };
  const worker = await getWorker();
  const ref = medianHeight(targets.map((t) => t.box));
  const glyphs = splitWideGlyphs(targets.map((t) => t.glyphs));
  const read = async (img: Gray) => {
    const res = await worker.recognize(grayToCanvas(img, 30));
    return { text: res.data.text.replace(/\D/g, ''), confidence: res.data.confidence };
  };
  const readings: NumberReading[] = [];
  for (let i = 0; i < targets.length; i++) {
    if (isCancelled()) return null;
    const crop = numberCrop(grid, targets[i].box, ref);
    let r: NumberReading = { ...(await read(crop)), glyphs: glyphs[i] };
    if (!trusted(r)) {
      // One retry at a different scale often fixes merged or dropped digits.
      const big = resize(crop, Math.round(crop.width * 1.5), Math.round(crop.height * 1.5));
      const r2: NumberReading = { ...(await read(big)), glyphs: glyphs[i] };
      if (trusted(r2)) r = r2;
    }
    readings.push(r);
    onProgress(i + 1, targets.length);
  }
  return { text: glyphConsensus(grid, readings), raw: readings };
}
