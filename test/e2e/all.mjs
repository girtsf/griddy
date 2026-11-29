// Starts a Vite dev server and runs every browser test case.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'vite';
import { runCase } from './run.mjs';

execFileSync('node', ['scripts/copy-vendor.mjs'], { stdio: 'inherit' });
const server = await createServer({ server: { port: 0 }, logLevel: 'warn' });
await server.listen();
const url = server.resolvedUrls.local[0];

// The raster sample puzzle is third-party content and not committed; point
// GRIDDY_SAMPLE_PDF at a local copy to include it.
const SAMPLE = process.env.GRIDDY_SAMPLE_PDF ?? '';
if (!SAMPLE || !existsSync(SAMPLE)) console.log('skip: raster sample (set GRIDDY_SAMPLE_PDF)');

// Rectangles are deliberately sloppy, in work pixels (page long side = 3000px).
const raster = {
  file: SAMPLE,
  rect: [980, 360, 2040, 1420],
  expected: 'test/fixtures/raster-circles.expected.tsv',
};
const vector = { file: 'test/fixtures/vector.pdf', page: 2, rect: [450, 430, 1870, 1850], expected: 'test/fixtures/vector.expected.tsv' };
const cases = [
  ...(SAMPLE && existsSync(SAMPLE) ? [['raster grid, old-style figures (OCR)', raster]] : []),
  ['vector grid, PDF text layer', vector],
  ['vector grid, forced OCR', { ...vector, mode: 'ocr' }],
  ['vector grid, standard numbering', { ...vector, mode: 'standard' }],
];

let failed = 0;
for (const [name, c] of cases) {
  const r = await runCase(url, c);
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${name} (${r.ms} ms) — ${r.status}`);
  for (const d of [...r.diffs, ...r.errors]) console.log(`     ${d}`);
  if (!r.ok) failed++;
}
await server.close();
process.exit(failed ? 1 : 0);
