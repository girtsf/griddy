import { test } from 'node:test';
import assert from 'node:assert/strict';
import { standardNumbering, toHTML, toTSV, type OutCell } from '../src/grid.ts';
import { splitWideGlyphs, trusted } from '../src/ocr.ts';

test('standard numbering follows across/down starts', () => {
  const B = true;
  const _ = false;
  const black = [
    [_, _, _, B],
    [_, B, _, _],
    [_, _, _, _],
    [B, _, _, _],
  ];
  assert.deepEqual(standardNumbering(black), [
    ['1', '', '2', ''],
    ['', '', '3', '4'],
    ['5', '6', '', ''],
    ['', '7', '', ''],
  ]);
});

test('standard numbering treats bars as entry boundaries', () => {
  const _ = false;
  const black = [
    [_, _, _],
    [_, _, _],
    [_, _, _],
  ];
  // Bar right of (0,0) splits the top row; bar below (0,2) splits the last column.
  const right = [
    [true, _, _],
    [_, _, _],
    [_, _, _],
  ];
  const bottom = [
    [_, _, true],
    [_, _, _],
    [_, _, _],
  ];
  assert.deepEqual(standardNumbering(black, { right, bottom }), [
    ['1', '2', ''],
    ['3', '', '4'],
    ['5', '', ''],
  ]);
});

const cell = (black: boolean, number: string, circled = false): OutCell => ({
  black,
  number,
  circled,
  barRight: false,
  barBottom: false,
});

const cells: OutCell[][] = [
  [cell(false, '1'), cell(true, '')],
  [cell(false, '', true), cell(false, '12')],
];

test('TSV uses tabs/newlines and the black-cell marker', () => {
  assert.equal(toTSV(cells, { blackText: '#', includeNumbers: true, circleFill: '' }), '1\t#\n\t12');
  assert.equal(toTSV(cells, { blackText: '', includeNumbers: false, circleFill: '' }), '\t\n\t');
});

test('HTML fills black and circled cells', () => {
  const html = toHTML(cells, { blackText: '<b>', includeNumbers: true, circleFill: '#fde9a9' });
  assert.match(html, /background-color:#000000[^>]*>&lt;b&gt;</);
  assert.match(html, /background-color:#fde9a9/);
  assert.equal((html.match(/<tr>/g) ?? []).length, 2);
  assert.equal((html.match(/<td/g) ?? []).length, 4);
});

test('HTML draws bars as thick borders on both sides of the edge', () => {
  const grid = [
    [{ ...cell(false, '1'), barRight: true }, cell(false, '2')],
    [{ ...cell(false, ''), barBottom: true }, cell(false, '')],
    [cell(false, ''), cell(false, '')],
  ];
  const tds = toHTML(grid, { blackText: '', includeNumbers: true, circleFill: '' }).match(/<td style="[^"]*"/g)!;
  assert.match(tds[0], /border-right:3px solid/);
  assert.match(tds[1], /border-left:3px solid/);
  assert.match(tds[2], /border-bottom:3px solid/);
  assert.match(tds[4], /border-top:3px solid/);
  assert.doesNotMatch(tds[3] + tds[5], /3px/);
  // No bars: plain 1px borders only.
  assert.doesNotMatch(toHTML(cells, { blackText: '', includeNumbers: true, circleFill: '' }), /3px/);
});

test('wide glyphs are split into digits; trust rules', () => {
  const g = (x0: number, x1: number) => ({ x0, x1, y0: 0, y1: 10 });
  const [a, b] = splitWideGlyphs([[g(0, 6)], [g(0, 13)], [g(0, 5), g(7, 12)]]);
  assert.equal(a.length, 1);
  assert.equal(b.length, 2);
  assert.ok(trusted({ text: '12', confidence: 90, glyphs: [g(0, 5), g(6, 11)] }));
  assert.ok(!trusted({ text: '02', confidence: 90, glyphs: [g(0, 5), g(6, 11)] }));
  assert.ok(!trusted({ text: '1', confidence: 90, glyphs: [g(0, 5), g(6, 11)] }));
});
