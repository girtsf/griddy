// Browser end-to-end check: load a file, drag a rough rectangle around the
// grid, wait for analysis (+OCR), press COPY and compare the clipboard TSV.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');

/**
 * @param {string} url
 * @param {{file: string, rect: number[], expected?: string, page?: number, mode?: string,
 *          blackText?: string, screenshot?: string}} c
 */
export async function runCase(url, c) {
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url);
    await page.setInputFiles('#file-input', c.file);
    await page.waitForFunction(() => window.griddy?.state.src);
    if (c.page) {
      await page.click(`.page-thumb[data-page="${c.page}"]`);
      await page.waitForFunction((p) => window.griddy.state.page === p && window.griddy.state.src, c.page);
      await page.waitForTimeout(300);
    }
    if (c.mode) await page.selectOption('#num-mode', c.mode);
    await page.fill('#black-text', c.blackText ?? '#');

    // Drag a rough rectangle (work-pixel coordinates) on the page view.
    const box = await page.locator('#view').boundingBox();
    const toScreen = (x, y) => page.evaluate(([x, y]) => window.griddy.workToScreen({ x, y }), [x, y]);
    const [x0, y0, x1, y1] = c.rect;
    const a = await toScreen(x0, y0);
    const b = await toScreen(x1, y1);
    await page.mouse.move(box.x + a.x, box.y + a.y);
    await page.mouse.down();
    await page.mouse.move(box.x + (a.x + b.x) / 2, box.y + (a.y + b.y) / 2, { steps: 5 });
    await page.mouse.move(box.x + b.x, box.y + b.y, { steps: 5 });
    await page.mouse.up();

    const t0 = Date.now();
    await page.waitForFunction(
      () => {
        const s = window.griddy.state;
        const mode = document.querySelector('#num-mode').value;
        return s.result && !s.result.ocrRunning && (s.result.ocr || s.result.text.size || mode === 'standard' || mode === 'none');
      },
      null,
      { timeout: 90000 },
    );
    const ms = Date.now() - t0;
    const status = await page.locator('#status').textContent();
    await page.click('#copy');
    await page.waitForSelector('#toast:not([hidden])');
    const tsv = await page.evaluate(async () => {
      const items = await navigator.clipboard.read();
      const it = items.find((i) => i.types.includes('text/plain'));
      return it ? await (await it.getType('text/plain')).text() : '';
    });
    if (c.screenshot) await page.screenshot({ path: c.screenshot });
    const diffs = [];
    if (c.expected) {
      const exp = readFileSync(c.expected, 'utf8').replace(/\n+$/, '').split('\n');
      const got = tsv.split('\n');
      for (let i = 0; i < Math.max(exp.length, got.length); i++) {
        if (exp[i] !== got[i]) diffs.push(`row ${i}: expected ${JSON.stringify(exp[i])} got ${JSON.stringify(got[i])}`);
      }
    }
    return { ok: !diffs.length && !errors.length, ms, status, tsv, diffs, errors };
  } finally {
    await browser.close();
  }
}

// CLI: node test/e2e/run.mjs <url> <file> <x0,y0,x1,y1> [expected.tsv] [screenshot.png]
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, file, rect, expected, screenshot] = process.argv.slice(2);
  const r = await runCase(url, {
    file,
    rect: rect.split(',').map(Number),
    expected: expected || undefined,
    screenshot,
    page: process.env.PAGE ? Number(process.env.PAGE) : undefined,
    mode: process.env.MODE,
  });
  console.log(r.tsv.split('\n').map((l) => l.split('\t').map((v) => (v || '.').padStart(4)).join('')).join('\n'));
  console.log(`${r.ms} ms; ${r.status}`);
  for (const d of [...r.diffs, ...r.errors]) console.log(d);
  console.log(r.ok ? 'MATCH' : 'MISMATCH');
  process.exit(r.ok ? 0 : 1);
}
