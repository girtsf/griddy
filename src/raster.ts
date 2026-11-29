import { applyH, squareToQuad, type Quad } from './geometry.ts';

/** 8-bit grayscale image: 0 = black, 255 = white. */
export interface Gray {
  width: number;
  height: number;
  data: Uint8Array;
}

export function makeGray(width: number, height: number, fill = 255): Gray {
  const data = new Uint8Array(width * height);
  if (fill) data.fill(fill);
  return { width, height, data };
}

/** Converts RGBA pixels to luminance, compositing transparency onto white. */
export function grayFromRGBA(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Gray {
  const out = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    const a = rgba[j + 3] / 255;
    const l = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    out[i] = Math.round(l * a + 255 * (1 - a));
  }
  return { width, height, data: out };
}

/** Samples the quad region of `src` into a width x height rectified image. */
export function warpQuad(src: Gray, q: Quad, width: number, height: number): Gray {
  const m = squareToQuad(q);
  const out = makeGray(width, height);
  const sw = src.width;
  const sh = src.height;
  const sd = src.data;
  for (let v = 0; v < height; v++) {
    const t = (v + 0.5) / height;
    for (let u = 0; u < width; u++) {
      const p = applyH(m, (u + 0.5) / width, t);
      const fx = p.x - 0.5;
      const fy = p.y - 0.5;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const ax = fx - x0;
      const ay = fy - y0;
      const s = (x: number, y: number) =>
        x < 0 || y < 0 || x >= sw || y >= sh ? 255 : sd[y * sw + x];
      const val =
        (s(x0, y0) * (1 - ax) + s(x0 + 1, y0) * ax) * (1 - ay) +
        (s(x0, y0 + 1) * (1 - ax) + s(x0 + 1, y0 + 1) * ax) * ay;
      out.data[v * width + u] = Math.round(val);
    }
  }
  return out;
}

/** Otsu threshold; pixels with value < threshold are "dark". */
export function otsu(g: Gray): number {
  const hist = new Array<number>(256).fill(0);
  for (const v of g.data) hist[v]++;
  const total = g.data.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let thresh = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      thresh = t + 1;
    }
  }
  // Keep the threshold sane for mostly-white images.
  return Math.min(Math.max(thresh, 60), 200);
}

/**
 * Threshold for line/ink detection: more lenient than Otsu so that thin,
 * anti-aliased (grey) grid lines still count as dark.
 */
export function inkThreshold(g: Gray, lenience = 0.8): number {
  const t = otsu(g);
  const hist = new Array<number>(256).fill(0);
  for (const v of g.data) hist[v]++;
  // Paper level: 90th percentile brightness.
  let acc = 0;
  let white = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= g.data.length * 0.9) {
      white = v;
      break;
    }
  }
  return Math.round(Math.min(t + Math.max(0, white - t) * lenience, white - 12));
}

/** 1 = dark, 0 = light. */
export function binarize(g: Gray, threshold: number): Uint8Array {
  const out = new Uint8Array(g.data.length);
  for (let i = 0; i < out.length; i++) out[i] = g.data[i] < threshold ? 1 : 0;
  return out;
}

export function crop(g: Gray, x: number, y: number, w: number, h: number): Gray {
  const out = makeGray(w, h);
  for (let j = 0; j < h; j++) {
    const sy = y + j;
    if (sy < 0 || sy >= g.height) continue;
    for (let i = 0; i < w; i++) {
      const sx = x + i;
      if (sx < 0 || sx >= g.width) continue;
      out.data[j * w + i] = g.data[sy * g.width + sx];
    }
  }
  return out;
}

/** Bilinear resize. */
export function resize(g: Gray, w: number, h: number): Gray {
  return warpQuad(
    g,
    [
      { x: 0, y: 0 },
      { x: g.width, y: 0 },
      { x: g.width, y: g.height },
      { x: 0, y: g.height },
    ],
    w,
    h,
  );
}
