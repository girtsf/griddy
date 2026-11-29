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

const cells: OutCell[][] = [
  [
    { black: false, number: '1', circled: false },
    { black: true, number: '', circled: false },
  ],
  [
    { black: false, number: '', circled: true },
    { black: false, number: '12', circled: false },
  ],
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

test('wide glyphs are split into digits; trust rules', () => {
  const g = (x0: number, x1: number) => ({ x0, x1, y0: 0, y1: 10 });
  const [a, b] = splitWideGlyphs([[g(0, 6)], [g(0, 13)], [g(0, 5), g(7, 12)]]);
  assert.equal(a.length, 1);
  assert.equal(b.length, 2);
  assert.ok(trusted({ text: '12', confidence: 90, glyphs: [g(0, 5), g(6, 11)] }));
  assert.ok(!trusted({ text: '02', confidence: 90, glyphs: [g(0, 5), g(6, 11)] }));
  assert.ok(!trusted({ text: '1', confidence: 90, glyphs: [g(0, 5), g(6, 11)] }));
});
