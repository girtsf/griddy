# Golden tests

Each case is a small YAML config next to a PDF (or image). The runner opens the
file in the real app (Vite dev server + headless Chromium), applies the
config, presses **COPY**, and compares the clipboard with two golden files:

```
test/golden/
  raster-circles.pdf             input
  raster-circles.yaml            how to parse it
  raster-circles.expected.tsv    golden: text/plain clipboard (what Sheets gets as text)
  raster-circles.expected.html   golden: text/html clipboard (fills, circles), one <tr> per line
```

```bash
npm run test:golden                     # run all cases
npm run test:golden -- vector           # only cases whose name contains "vector"
npm run test:golden -- --update vector  # (re)write goldens, then review them with git diff
npm run test:golden -- --headed         # watch it run
```

On failure the runner prints a cell-by-cell diff and saves the actual output and
a screenshot to `test/golden/.out/`.

## Config

Coordinates are PDF points (pixels for images) from the **top-left** of the page.

```yaml
file: vector.pdf        # default: <name>.pdf (or .png/.jpg) next to the YAML
page: 2                 # default 1

# Exactly one of:
select: [119, 114, 494, 488]   # rough rectangle [x0, y0, x1, y1], dragged with the
                               # mouse, then snapped and auto-detected like a user would
corners:                       # exact corners, no snapping
  - [125, 119]  # top-left
  - [487, 119]  # top-right
  - [487, 481]  # bottom-right
  - [125, 481]  # bottom-left

rows: 15                # optional; default: auto-detected
cols: 15
numbers: auto           # auto | ocr | text | standard | none   (default auto)
detect_black: true      # default true
detect_bars: true       # thick bars between cells (barred grids), default true
snap: true              # snap a `select` rectangle to the border (default true)
black_text: '#'         # text in black cells (default '#')
shade_circles: true     # default true
timeout: 120            # seconds to wait for analysis + OCR (default 120)
```

## Adding a case

1. If the PDF must not be published, make a sanitized copy. It keeps only the
   grid region and replaces everything else with lorem ipsum (needs `pypdf`,
   `pdfplumber`, `reportlab`):

   ```bash
   python3 scripts/sanitize_pdf.py original.pdf test/golden/my-puzzle.pdf --keep 266,102,530,366
   ```

   `--keep` is the grid box in points from the top-left (prefix `2:` for page 2;
   repeat for several regions). Check the result with `pdftotext` / `pdfimages -list`.
2. Run `npm run dev`, open `http://localhost:5173/?debug`, load the PDF and set
   it up until the preview is right. **Copy test case YAML** copies the current
   page, corners, size and options. Save it as `test/golden/my-puzzle.yaml` (fix
   `file:` if needed, or swap `corners` for a rough `select` to exercise snapping).
3. `npm run test:golden -- --update my-puzzle`, then check the new
   `.expected.tsv` cell by cell against the puzzle before committing.

`make_vector.py` regenerates `vector.pdf` (needs `reportlab`).
