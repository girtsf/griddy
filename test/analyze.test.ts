import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rectQuad, squareToQuad, invert3, applyH, type Quad } from '../src/geometry.ts';
import { snapQuad, warpGrid, warpSizeFor, detectSize, findLines, analyzeCells, detectBars, barThreshold } from '../src/analyze.ts';
import { synthGrid } from './synth.ts';

const keys = (list: [number, number][]) => new Set(list.map(([r, c]) => `${r},${c}`));

function analyze(q: Quad, img: ReturnType<typeof synthGrid>['img'], rows?: number, cols?: number) {
  const g0 = warpGrid(img, q, ...(Object.values(warpSizeFor(q, 0)) as [number, number]));
  const size = rows && cols ? { rows, cols } : detectSize(g0);
  const sz = warpSizeFor(q, 60, size.rows, size.cols);
  const g = warpGrid(img, q, sz.width, sz.height);
  const lines = findLines(g, size.rows, size.cols);
  return { size, lines, cells: analyzeCells(g, lines), W: sz.width, H: sz.height };
}

test('homography maps the unit square onto the quad and back', () => {
  const q: Quad = [
    { x: 10, y: 20 },
    { x: 200, y: 25 },
    { x: 210, y: 190 },
    { x: 5, y: 180 },
  ];
  const m = squareToQuad(q);
  const corners = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  corners.forEach(([u, v], i) => {
    const p = applyH(m, u, v);
    assert.ok(Math.abs(p.x - q[i].x) < 1e-6 && Math.abs(p.y - q[i].y) < 1e-6);
  });
  const back = applyH(invert3(m), 100, 100);
  const again = applyH(m, back.x, back.y);
  assert.ok(Math.abs(again.x - 100) < 1e-6 && Math.abs(again.y - 100) < 1e-6);
});

test('snaps a sloppy selection to the outer border', () => {
  const s = synthGrid({ rows: 15, cols: 15, cell: 40, black: keys([[0, 0], [7, 7]]) });
  const q = snapQuad(s.img, rectQuad(s.x0 - 25, s.y0 - 18, s.x1 + 20, s.y1 + 30));
  assert.ok(Math.abs(q[0].x - s.x0) <= 2, `left ${q[0].x} vs ${s.x0}`);
  assert.ok(Math.abs(q[0].y - s.y0) <= 2, `top ${q[0].y} vs ${s.y0}`);
  assert.ok(Math.abs(q[2].x - s.x1) <= 2, `right ${q[2].x} vs ${s.x1}`);
  assert.ok(Math.abs(q[2].y - s.y1) <= 2, `bottom ${q[2].y} vs ${s.y1}`);
});

for (const [rows, cols, cell] of [
  [15, 15, 40],
  [21, 21, 30],
  [5, 7, 50],
  [13, 17, 36],
  [9, 9, 64],
]) {
  test(`detects a ${rows}x${cols} grid`, () => {
    const black = keys([
      [0, 1],
      [1, 1],
      [2, 3],
      [rows - 1, cols - 2],
    ]);
    const s = synthGrid({ rows, cols, cell, black });
    const q = snapQuad(s.img, rectQuad(s.x0 - 10, s.y0 - 10, s.x1 + 10, s.y1 + 10));
    const { size } = analyze(q, s.img);
    assert.deepEqual(size, { rows, cols });
  });
}

test('places lines, black cells, circles and numbers', () => {
  const black = keys([
    [0, 3],
    [1, 3],
    [4, 0],
    [4, 1],
    [4, 2],
    [10, 10],
  ]);
  const circles = keys([
    [2, 2],
    [6, 7],
  ]);
  const numbers = keys([
    [0, 0],
    [0, 4],
    [5, 0],
    [6, 7],
  ]);
  const s = synthGrid({ rows: 11, cols: 11, cell: 44, line: 1.5, border: 5, black, circles, numbers });
  const q = snapQuad(s.img, rectQuad(s.x0 - 12, s.y0 - 12, s.x1 + 12, s.y1 + 12));
  const { lines, cells, W } = analyze(q, s.img, 11, 11);
  // Interior lines evenly spaced and well inside their cells' bounds.
  const step = W / 11;
  lines.xs.slice(1, -1).forEach((x, i) => assert.ok(Math.abs(x - (i + 1) * step) < step * 0.08, `line ${i + 1}: ${x}`));
  for (let r = 0; r < 11; r++) {
    for (let c = 0; c < 11; c++) {
      const k = `${r},${c}`;
      assert.equal(cells[r][c].black, black.has(k), `black ${k}`);
      assert.equal(cells[r][c].circled, circles.has(k), `circle ${k}`);
      assert.equal(!!cells[r][c].numberBox, numbers.has(k), `number ${k}`);
    }
  }
  assert.equal(cells[0][0].glyphs.length, 2);
});

test('finds thick bars between cells', () => {
  const bars = new Set(['0,0|', '2,3|', '4,4_', '1,1_', '5,2|']);
  const s = synthGrid({ rows: 7, cols: 7, cell: 44, line: 1.5, bars, numbers: keys([[0, 0], [2, 4]]) });
  const q = snapQuad(s.img, rectQuad(s.x0 - 10, s.y0 - 10, s.x1 + 10, s.y1 + 10));
  const { size } = analyze(q, s.img);
  assert.deepEqual(size, { rows: 7, cols: 7 });
  const sz = warpSizeFor(q, 90, 7, 7);
  const g = warpGrid(s.img, q, sz.width, sz.height);
  const lines = findLines(g, 7, 7);
  const black = analyzeCells(g, lines).map((row) => row.map((c) => c.black));
  const found = detectBars(g, lines, black);
  const got = new Set<string>();
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      if (found.right[r][c]) got.add(`${r},${c}|`);
      if (found.bottom[r][c]) got.add(`${r},${c}_`);
    }
  }
  assert.deepEqual([...got].sort(), [...bars].sort());
});

test('a normal grid has no bars', () => {
  const black = keys([
    [0, 3],
    [1, 3],
    [4, 0],
    [3, 3],
  ]);
  const s = synthGrid({ rows: 9, cols: 9, cell: 40, black, circles: keys([[2, 2]]), numbers: keys([[0, 0], [5, 5]]) });
  const q = snapQuad(s.img, rectQuad(s.x0 - 10, s.y0 - 10, s.x1 + 10, s.y1 + 10));
  const sz = warpSizeFor(q, 90, 9, 9);
  const g = warpGrid(s.img, q, sz.width, sz.height);
  const lines = findLines(g, 9, 9);
  const found = detectBars(g, lines, analyzeCells(g, lines).map((row) => row.map((c) => c.black)));
  assert.equal(found.right.flat().filter(Boolean).length + found.bottom.flat().filter(Boolean).length, 0);
});

test('bar threshold needs two clearly separated widths', () => {
  assert.equal(barThreshold([2, 2.1, 1.9, 2.2, 2, 2.4, 1.8], 90), null);
  assert.equal(barThreshold([2, 2.1, 1.9, 2.2, 2, 5.5, 5.2], 90), 3.75);
  assert.equal(barThreshold([2, 2.1, 1.9, 2.2, 2, 2.9, 3.4], 90), null);
});

test('light grey shading is not mistaken for black', () => {
  const s = synthGrid({ rows: 7, cols: 7, cell: 40 });
  // Shade one cell 20% grey.
  const x = Math.round(s.x0 + 2 * 40 + 6);
  const y = Math.round(s.y0 + 3 * 40 + 6);
  for (let yy = y; yy < y + 28; yy++) for (let xx = x; xx < x + 28; xx++) s.img.data[yy * s.img.width + xx] = 205;
  const q = snapQuad(s.img, rectQuad(s.x0 - 8, s.y0 - 8, s.x1 + 8, s.y1 + 8));
  const { cells } = analyze(q, s.img, 7, 7);
  assert.equal(cells.flat().filter((c) => c.black).length, 0);
});
