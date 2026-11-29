// Golden tests: every test/golden/<name>.yaml describes how to parse a PDF (or
// image) in the real app. The copied output is compared with
// <name>.expected.tsv and <name>.expected.html. See test/golden/README.md.
//
//   node test/golden/run.mjs [--update] [--headed] [name-filter ...]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import YAML from 'yaml';

const DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(DIR, '../..');
const OUT = join(DIR, '.out');
const KEYS = new Set([
  'file',
  'page',
  'select',
  'corners',
  'snap',
  'rows',
  'cols',
  'numbers',
  'detect_black',
  'detect_bars',
  'black_text',
  'shade_circles',
  'timeout',
]);

const args = process.argv.slice(2);
const update = args.includes('--update');
const headed = args.includes('--headed');
const filters = args.filter((a) => !a.startsWith('--'));

/** One `<tr>` per line so golden diffs stay readable. */
const normalizeHtml = (html) => html.replace(/(<table[^>]*>|<\/tr>)/g, '$1\n').trimEnd() + '\n';
const normalizeTsv = (tsv) => tsv.replace(/\r\n/g, '\n').replace(/\n+$/, '') + '\n';

function loadCase(yamlPath) {
  const name = basename(yamlPath, '.yaml');
  const cfg = YAML.parse(readFileSync(yamlPath, 'utf8')) ?? {};
  const unknown = Object.keys(cfg).filter((k) => !KEYS.has(k));
  if (unknown.length) throw new Error(`unknown key(s): ${unknown.join(', ')}`);
  if (!!cfg.select === !!cfg.corners) throw new Error('give exactly one of `select` or `corners`');
  if (cfg.select && cfg.select.length !== 4) throw new Error('`select` is [x0, y0, x1, y1]');
  if (cfg.corners && cfg.corners.length !== 4) throw new Error('`corners` is four [x, y] points: TL, TR, BR, BL');
  if ((cfg.rows == null) !== (cfg.cols == null)) throw new Error('give both `rows` and `cols`, or neither');
  let file = cfg.file && join(DIR, cfg.file);
  if (!file) {
    const ext = ['.pdf', '.png', '.jpg', '.jpeg'].find((e) => existsSync(join(DIR, name + e)));
    if (!ext) throw new Error(`no ${name}.pdf/.png next to the config; set \`file\``);
    file = join(DIR, name + ext);
  }
  if (!existsSync(file)) throw new Error(`file not found: ${file}`);
  return { name, cfg, file };
}

async function runCase(browser, url, { name, cfg, file }) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(url);
    await page.setInputFiles('#file-input', file);
    await page.waitForFunction(() => window.griddy?.state.src);
    if (cfg.page && cfg.page !== 1) {
      await page.click(`.page-thumb[data-page="${cfg.page}"]`);
      await page.waitForFunction((p) => window.griddy.state.page === p && window.griddy.state.src, cfg.page);
    }
    await page.setChecked('#snap', cfg.snap ?? true);
    await page.setChecked('#detect-black', cfg.detect_black ?? true);
    await page.setChecked('#detect-bars', cfg.detect_bars ?? true);
    await page.selectOption('#num-mode', cfg.numbers ?? 'auto');
    await page.fill('#black-text', cfg.black_text ?? '#');
    await page.setChecked('#shade-circles', cfg.shade_circles ?? true);

    const t0 = Date.now();
    if (cfg.select) {
      // Drag the rectangle with the mouse, like a user would.
      const [x0, y0, x1, y1] = cfg.select;
      const box = await page.locator('#view').boundingBox();
      const at = (x, y) => page.evaluate((p) => window.griddy.pageToScreen(p), { x, y });
      const a = await at(x0, y0);
      const b = await at(x1, y1);
      await page.mouse.move(box.x + a.x, box.y + a.y);
      await page.mouse.down();
      await page.mouse.move(box.x + (a.x + b.x) / 2, box.y + (a.y + b.y) / 2, { steps: 4 });
      await page.mouse.move(box.x + b.x, box.y + b.y, { steps: 4 });
      await page.mouse.up();
    } else {
      const corners = cfg.corners.map(([x, y]) => ({ x, y }));
      await page.evaluate(([c, detect]) => window.griddy.setCorners(c, detect), [corners, cfg.rows == null]);
    }
    const settled = () =>
      page.waitForFunction(() => window.griddy.isSettled(), null, { timeout: (cfg.timeout ?? 120) * 1000 });
    await settled();
    if (cfg.rows != null) {
      const size = await page.evaluate(() => [window.griddy.state.rows, window.griddy.state.cols]);
      if (size[0] !== cfg.rows || size[1] !== cfg.cols) {
        await page.fill('#rows', String(cfg.rows));
        await page.fill('#cols', String(cfg.cols));
        await settled();
      }
    }
    const ms = Date.now() - t0;
    const status = await page.locator('#status').textContent();

    await page.click('#copy');
    await page.waitForSelector('#toast:not([hidden])');
    const clip = await page.evaluate(async () => {
      const out = {};
      for (const item of await navigator.clipboard.read()) {
        for (const t of item.types) out[t] = await (await item.getType(t)).text();
      }
      // Browsers wrap clipboard HTML differently (<meta>, <html><body>, comments);
      // re-parse it and keep just the table so goldens are browser-independent.
      if (out['text/html']) {
        const table = new DOMParser().parseFromString(out['text/html'], 'text/html').querySelector('table');
        out['text/html'] = table ? table.outerHTML : out['text/html'];
      }
      return out;
    });
    const tsv = normalizeTsv(clip['text/plain'] ?? '');
    const html = normalizeHtml(clip['text/html'] ?? '');
    return { ms, status, tsv, html, errors, page };
  } catch (e) {
    return { error: e, errors, page, status: await page.locator('#status').textContent().catch(() => '') };
  }
}

function tsvDiff(expected, actual) {
  const e = expected.trimEnd().split('\n').map((l) => l.split('\t'));
  const a = actual.trimEnd().split('\n').map((l) => l.split('\t'));
  const out = [];
  const size = (g) => `${g.length}×${Math.max(...g.map((r) => r.length))}`;
  if (size(e) !== size(a)) out.push(`size: expected ${size(e)}, got ${size(a)}`);
  for (let r = 0; r < Math.max(e.length, a.length); r++) {
    for (let c = 0; c < Math.max(e[r]?.length ?? 0, a[r]?.length ?? 0); c++) {
      const ev = e[r]?.[c] ?? '∅';
      const av = a[r]?.[c] ?? '∅';
      if (ev !== av) out.push(`row ${r + 1}, col ${c + 1}: expected ${JSON.stringify(ev)}, got ${JSON.stringify(av)}`);
    }
  }
  return out;
}

function lineDiff(expected, actual) {
  const e = expected.split('\n');
  const a = actual.split('\n');
  const out = [];
  for (let i = 0; i < Math.max(e.length, a.length); i++) {
    if (e[i] !== a[i]) out.push(`line ${i + 1}:\n         - ${e[i] ?? '∅'}\n         + ${a[i] ?? '∅'}`);
  }
  return out;
}

// ---------------------------------------------------------------------------

const cases = [];
let failed = 0;
for (const f of readdirSync(DIR).filter((f) => f.endsWith('.yaml')).sort()) {
  const name = basename(f, '.yaml');
  if (filters.length && !filters.some((x) => name.includes(x))) continue;
  try {
    cases.push(loadCase(join(DIR, f)));
  } catch (e) {
    console.log(`FAIL ${name}: bad config: ${e.message}`);
    failed++;
  }
}
if (!cases.length && !failed) {
  console.log('No matching golden cases.');
  process.exit(1);
}

execFileSync('node', [join(ROOT, 'scripts/copy-vendor.mjs')], { stdio: 'ignore' });
const server = await createServer({ root: ROOT, server: { port: 0 }, logLevel: 'warn' });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({ headless: !headed });
mkdirSync(OUT, { recursive: true });

for (const c of cases) {
  const r = await runCase(browser, url, c);
  const tsvPath = join(DIR, `${c.name}.expected.tsv`);
  const htmlPath = join(DIR, `${c.name}.expected.html`);
  let problems = [];
  if (r.error) {
    problems.push(`${r.error.message.split('\n')[0]} (status: ${r.status})`);
  } else if (update) {
    writeFileSync(tsvPath, r.tsv);
    writeFileSync(htmlPath, r.html);
  } else {
    if (!existsSync(tsvPath) || !existsSync(htmlPath)) {
      problems.push('no golden files yet; run with --update and review them');
    } else {
      problems = tsvDiff(readFileSync(tsvPath, 'utf8'), r.tsv);
      if (!problems.length) {
        problems = lineDiff(readFileSync(htmlPath, 'utf8'), r.html).map((d) => `html ${d}`);
      }
    }
  }
  problems.push(...r.errors.map((e) => `page error: ${e}`));
  if (problems.length) {
    failed++;
    if (r.tsv) writeFileSync(join(OUT, `${c.name}.actual.tsv`), r.tsv);
    if (r.html) writeFileSync(join(OUT, `${c.name}.actual.html`), r.html);
    await r.page.screenshot({ path: join(OUT, `${c.name}.png`) }).catch(() => {});
    console.log(`FAIL ${c.name}${r.ms != null ? ` (${r.ms} ms)` : ''}: ${r.status ?? ''}`);
    for (const p of problems.slice(0, 25)) console.log(`     ${p}`);
    if (problems.length > 25) console.log(`     … and ${problems.length - 25} more`);
    console.log(`     actual output and a screenshot: ${join('test/golden/.out', c.name)}.*`);
  } else {
    console.log(`${update ? 'updated' : 'ok     '} ${c.name} (${r.ms} ms): ${r.status}`);
  }
  await r.page.context().close();
}

await browser.close();
await server.close();
console.log(failed ? `\n${failed} of ${cases.length} golden case(s) failed.` : `\nAll ${cases.length} golden case(s) passed.`);
process.exit(failed ? 1 : 0);
