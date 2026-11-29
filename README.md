# Griddy

Turn a crossword grid in a PDF (or a screenshot) into cells you can paste
straight into Google Sheets. Everything runs in the browser: nothing is uploaded.

## AI Disclosure

This was vibed into existence by robots.

## Using it

1. **Open a file**: drag and drop a PDF or image onto the page, paste one with
   Ctrl/⌘+V, or use *Open PDF or image…*. Multi-page PDFs show page thumbnails
   to pick from.
2. **Select the grid**: drag a rectangle around the crossword. The selection
   snaps to the grid's outer border and the view zooms in. Fine-tune by dragging
   the corner handles (a magnifier follows the cursor), by dragging inside the four
   corner zooms in the side panel, or with the arrow keys (Shift = bigger steps).
   Ctrl/⌘+scroll zooms, scroll or Space/middle/right-drag pans.
3. **Check the size**: rows × columns are auto-detected; edit them if needed.
4. **Check the contents**: black squares are detected, along with circled cells
   and, in barred grids, thick bars between cells.
   Numbers come from the PDF's text layer when it has one; otherwise they are
   read with OCR. You can also choose standard crossword numbering or none.
   Fix anything in the preview: click a cell, type digits, Backspace/Delete to
   clear, Space (or double-click) to toggle black, `O` to toggle a circle,
   Shift+arrow (or Shift+click near an edge) to toggle a bar.
5. **COPY**: the grid is copied both as tab-separated text and as an HTML
   table. Google Sheets uses the HTML, so black squares (and optionally circled
   cells) keep their fill and bars become thick cell borders. You can also put
   a marker such as `#` in black cells.

## Development

```bash
npm install
npm run dev        # http://localhost:5173
npm test             # unit tests (synthetic grids, numbering, export)
npm run test:golden  # golden tests: real PDFs through the app in headless Chromium
npm run build        # static site in dist/
```

The OCR engine (Tesseract worker, WASM core, English model) is copied from
`node_modules` into `public/vendor/` by `npm run vendor`, which `dev` and
`build` run automatically, so the site is fully self-hosted. OCR is only
downloaded the first time a grid needs it.

Golden tests live in `test/golden/`: each PDF has a YAML config (page,
corners or a rough selection, size, options) and golden copies of the
clipboard output. See [test/golden/README.md](test/golden/README.md) for how to
add a case, including `scripts/sanitize_pdf.py`, which makes a shareable copy
of a puzzle PDF (keeps the grid, replaces all other text with lorem ipsum).

### Deploying

`.github/workflows/pages.yml` tests, builds and deploys `dist/` to GitHub
Pages on pushes to `main`. Enable it under *Settings → Pages → Source: GitHub
Actions*.

## How it works

- **Rendering**: pdf.js renders the page at about 3000 px on the long side for
  display and snapping. For analysis, the selected region is rendered again at
  about 90 px per cell, then rectified with a homography, so slightly skewed
  scans work too.
- **Snapping**: in a slightly enlarged copy of the selection, the outermost
  rows and columns that contain a long, nearly unbroken dark run are the border.
- **Size**: a transition profile (dark/light changes along each axis) is scored
  for every candidate count N: lines at multiples of W/N should be strong and
  midpoints weak. Exact sub-multiples tie with N, so the largest near-best N
  wins.
- **Lines**: an evenly spaced lattice (offset + spacing) is fitted to line
  evidence. Fitting all lines together keeps digits next to a line from pulling
  it off.
- **Cells**: a cell is black when most of its interior is darker than the Otsu
  threshold, so grey shading doesn't count. A circle shows up as a radius at
  which most directions around the cell centre hit ink. Clue numbers are
  small connected components in the top-left of the cell, after the circle is
  masked out.
- **Bars**: every interior edge between two white cells gets a thickness: the
  width of the ink run across the line, measured at a dozen points along the
  edge (a low percentile, so digits or circles touching the line don't count).
  The thicknesses are split into two groups (1D Otsu); they only count as bars
  when the thick group is clearly thicker (≥1.7×) and well separated, so normal
  grids, with one line width, get none.
- **Numbers**: when the PDF has a text layer, its digits are mapped into cells
  exactly. Otherwise each number is OCR'd as a single line with Tesseract,
  digits only. Readings that look wrong (digit count ≠ glyph count, leading
  zero) are retried, then fixed by matching each glyph against glyphs that were
  read confidently elsewhere in the same grid. This handles old-style figures
  well.

## Limitations / ideas

- Bars only travel through the HTML clipboard flavour (as 3px borders); the
  plain-text TSV has no way to show them.
- Low-resolution screenshots (cells under ~35 px) give unreliable OCR, so check
  the preview.
- Rebus or filled-in letters are ignored (only digits are read).
