#!/usr/bin/env python3
"""Make a shareable test copy of a puzzle PDF.

Keeps only what lies inside the given "keep" regions (normally the grid) and
replaces everything else:

  * text outside the regions is removed and redrawn as lorem ipsum (same line
    positions, sizes and widths, numbers like "12." are kept);
  * images, form XObjects (e.g. header artwork) and vector paths entirely
    outside the regions are removed;
  * marked-content tags (which may carry /ActualText), annotations, document
    metadata and now-unused fonts/images are dropped.

Coordinates are PDF points with the origin at the top-left of the page (the
same convention as the golden test configs).

Usage:
  python3 scripts/sanitize_pdf.py in.pdf out.pdf --keep 266,102,530,366
  python3 scripts/sanitize_pdf.py in.pdf out.pdf --keep 2:120,110,490,480 --pages 2

Requires: pypdf, pdfplumber, reportlab.
"""
from __future__ import annotations

import argparse
import io
import re
import sys

import pdfplumber
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ContentStream, NameObject
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.pdfgen import canvas as rl_canvas

LOREM = (
    'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et '
    'dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea '
    'commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla pariatur '
    'excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum'
).split()

PAINT_OPS = {b'S', b's', b'f', b'F', b'f*', b'B', b'B*', b'b', b'b*'}
PATH_OPS = {b'm', b'l', b'c', b'v', b'y', b're', b'h'}
SHOW_OPS = {b'Tj', b'TJ', b"'", b'"'}
MARKED_OPS = {b'BDC', b'BMC', b'EMC', b'MP', b'DP'}


def mul(m, n):
    """Matrix product m × n for PDF 6-element matrices."""
    a, b, c, d, e, f = m
    A, B, C, D, E, F = n
    return [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F]


def apply(m, x, y):
    return m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]


class Region:
    def __init__(self, x0, y0, x1, y1, margin=2.0):
        self.x0, self.y0, self.x1, self.y1 = x0 - margin, y0 - margin, x1 + margin, y1 + margin

    def contains(self, x, y):
        return self.x0 <= x <= self.x1 and self.y0 <= y <= self.y1

    def intersects(self, bx0, by0, bx1, by1):
        return bx0 <= self.x1 and bx1 >= self.x0 and by0 <= self.y1 and by1 >= self.y0


def filter_page(page, reader, regions, top, left):
    """Rewrites the page content keeping only operations inside `regions`."""
    stats = {'text': 0, 'xobject': 0, 'path': 0}
    content = ContentStream(page.get_contents(), reader)
    content.operations, _ = filter_ops(content.operations, page['/Resources'], [1, 0, 0, 1, 0, 0], regions, top, left, reader, stats)
    page[NameObject('/Contents')] = content
    for key in ('/Annots', '/Metadata', '/PieceInfo', '/StructParents', '/Thumb'):
        if key in page:
            del page[key]
    return stats


def filter_ops(operations, resources, ctm, regions, top, left, reader, stats):
    """Filters one content stream (recursing into form XObjects).

    Returns the kept operations and whether anything visible remains.
    """
    to_tl = lambda x, y: (x - left, top - y)  # noqa: E731  (PDF user space → top-left points)

    def inside_point(x, y):
        tx, ty = to_tl(x, y)
        return any(r.contains(tx, ty) for r in regions)

    def inside_box(pts):
        tl = [to_tl(x, y) for x, y in pts]
        xs = [p[0] for p in tl]
        ys = [p[1] for p in tl]
        return any(r.intersects(min(xs), min(ys), max(xs), max(ys)) for r in regions)

    resources = resources.get_object() if resources is not None else {}
    xobjects = resources.get('/XObject', {})
    out = []
    stack = []
    tm = tlm = [1, 0, 0, 1, 0, 0]
    leading = 0.0
    font = None
    used_fonts = set()
    used_xobjects = set()
    path = []
    visible = False

    for args, op in operations:
        if op in MARKED_OPS:
            continue
        if op == b'q':
            stack.append(ctm)
        elif op == b'Q':
            ctm = stack.pop() if stack else ctm
        elif op == b'cm':
            ctm = mul([float(a) for a in args], ctm)
        elif op == b'BT':
            tm = tlm = [1, 0, 0, 1, 0, 0]
        elif op == b'Tm':
            tm = tlm = [float(a) for a in args]
        elif op in (b'Td', b'TD'):
            tx, ty = float(args[0]), float(args[1])
            if op == b'TD':
                leading = -ty
            tm = tlm = mul([1, 0, 0, 1, tx, ty], tlm)
        elif op == b'TL':
            leading = float(args[0])
        elif op == b'T*':
            tm = tlm = mul([1, 0, 0, 1, 0, -leading], tlm)
        elif op == b'Tf':
            font = args[0]
        elif op in SHOW_OPS:
            if op in (b"'", b'"'):
                tm = tlm = mul([1, 0, 0, 1, 0, -leading], tlm)
            x, y = apply(mul(tm, ctm), 0, 0)
            if not inside_point(x, y):
                stats['text'] += 1
                if op == b'"':  # Keep its word/char spacing side effects.
                    out.append(([args[0]], b'Tw'))
                    out.append(([args[1]], b'Tc'))
                continue
            used_fonts.add(font)
            visible = True
        elif op == b'Do':
            name = args[0]
            xo = xobjects[name].get_object() if name in xobjects else None
            if xo is not None and xo.get('/Subtype') == '/Form':
                m = mul([float(v) for v in xo['/Matrix']], ctm) if '/Matrix' in xo else ctm
                form = ContentStream(xo, reader)
                kept, form_visible = filter_ops(
                    form.operations, xo.get('/Resources', resources), m, regions, top, left, reader, stats
                )
                if not form_visible:
                    stats['xobject'] += 1
                    continue
                form.operations = kept
                xo.set_data(form.get_data())
            elif not inside_box([apply(ctm, *p) for p in [(0, 0), (1, 0), (1, 1), (0, 1)]]):
                stats['xobject'] += 1
                continue
            used_xobjects.add(name)
            visible = True
        elif op == b'INLINE IMAGE':
            if not inside_box([apply(ctm, *p) for p in [(0, 0), (1, 0), (1, 1), (0, 1)]]):
                stats['xobject'] += 1
                continue
            visible = True
        elif op in PATH_OPS:
            nums = [float(a) for a in args]
            if op == b're':
                x, y, w, h = nums
                path += [apply(ctm, x, y), apply(ctm, x + w, y + h)]
            else:
                path += [apply(ctm, nums[i], nums[i + 1]) for i in range(0, len(nums) - 1, 2)]
        elif op in PAINT_OPS or op == b'n':
            pts, path = path, []
            if op in PAINT_OPS:
                if pts and not inside_box(pts):
                    stats['path'] += 1
                    out.append(([], b'n'))
                    continue
                visible = True
        elif op == b'sh':
            visible = True
        out.append((args, op))

    # Drop resources nothing refers to any more.
    if '/Font' in resources:
        fonts = resources['/Font'].get_object()
        for name in list(fonts.keys()):
            if name not in used_fonts:
                del fonts[name]
        out = [(a, o) for a, o in out if not (o == b'Tf' and a[0] not in used_fonts)]
    if '/XObject' in resources:
        xo = resources['/XObject'].get_object()
        for name in list(xo.keys()):
            if name not in used_xobjects:
                del xo[name]
    if '/Properties' in resources:
        del resources['/Properties']
    return out, visible


def lorem_line(text, size, target, counter):
    """Lorem ipsum roughly as wide as `target` points at `size`.

    Leading numbers and punctuation (clue numbers like "12.") are kept, and
    the original's capitalisation of the first word is followed.
    """
    m = re.match(r'([\W\d_]*\s*)', text)
    prefix = m.group(1) if m else ''
    rest = text[len(prefix):]
    if not rest.strip():
        return text
    words = []
    width = lambda ws: stringWidth(prefix + ' '.join(ws), 'Helvetica', size)  # noqa: E731
    while True:
        w = LOREM[counter[0] % len(LOREM)]
        counter[0] += 1
        if not words and rest[:1].isupper():
            w = w.capitalize()
        if words and width(words + [w]) > target * 1.08:
            break
        words.append(w)
        if width(words) >= target * 0.92:
            break
    return prefix + ' '.join(words)


def segments(chars):
    """Splits a text line into runs separated by large gaps (e.g. columns)."""
    chars = sorted(chars, key=lambda ch: ch['x0'])
    runs = [[chars[0]]]
    for ch in chars[1:]:
        prev = runs[-1][-1]
        if ch['x0'] - prev['x1'] > (ch['bottom'] - ch['top']) * 0.8:
            runs.append([ch])
        else:
            runs[-1].append(ch)
    out = []
    for run in runs:
        text = ''
        for i, ch in enumerate(run):
            if i and ch['x0'] - run[i - 1]['x1'] > (ch['bottom'] - ch['top']) * 0.15:
                text += ' '
            text += ch['text']
        out.append((run, text))
    return out


def lorem_overlay(plumber_page, regions, width, height):
    """A one-page PDF with lorem ipsum drawn where the removed text lines were."""
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(width, height))
    counter = [0]
    lines = 0
    all_runs = []
    for line in plumber_page.extract_text_lines(return_chars=True, strip=True):
        chars = [ch for ch in line['chars'] if ch['text'].strip()]
        if chars:
            all_runs += segments(chars)
    sizes = sorted(ch['bottom'] - ch['top'] for run, _ in all_runs for ch in run)
    body = sizes[len(sizes) // 2] if sizes else 10
    for chars, original in all_runs:
        first = chars[0]
        if any(r.contains(first['x0'], (first['top'] + first['bottom']) / 2) for r in regions):
            continue
        # Glyph boxes vary a little between fonts; don't let lines shrink oddly.
        size = max(sorted(ch['bottom'] - ch['top'] for ch in chars)[len(chars) // 2], body * 0.85)
        baseline = first['matrix'][5]
        target = chars[-1]['x1'] - first['x0']
        text = lorem_line(original, size, target, counter)
        t = c.beginText()
        t.setFont('Helvetica', size)
        t.setTextOrigin(first['x0'], baseline)
        t.textLine(text)
        c.drawText(t)
        lines += 1
    c.showPage()
    c.save()
    buf.seek(0)
    return PdfReader(buf).pages[0], lines


def parse_keep(spec):
    page = 1
    if ':' in spec:
        p, spec = spec.split(':', 1)
        page = int(p)
    x0, y0, x1, y1 = (float(v) for v in spec.split(','))
    return page, Region(x0, y0, x1, y1)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('input')
    ap.add_argument('output')
    ap.add_argument('--keep', action='append', default=[], help='[PAGE:]x0,y0,x1,y1 in points, top-left origin')
    ap.add_argument('--pages', help='comma-separated 1-based pages to include (default: all)')
    a = ap.parse_args()

    keep = {}
    for spec in a.keep:
        page, region = parse_keep(spec)
        keep.setdefault(page, []).append(region)

    reader = PdfReader(a.input)
    writer = PdfWriter()
    pages = [int(p) for p in a.pages.split(',')] if a.pages else range(1, len(reader.pages) + 1)
    with pdfplumber.open(a.input) as plumber:
        for n in pages:
            page = reader.pages[n - 1]
            box = page.mediabox
            regions = keep.get(n, [])
            dropped = filter_page(page, reader, regions, float(box.top), float(box.left))
            overlay, lines = lorem_overlay(plumber.pages[n - 1], regions, float(box.width), float(box.height))
            page.merge_page(overlay)
            writer.add_page(page)
            print(
                f'page {n}: removed {dropped["text"]} text runs, {dropped["xobject"]} images/forms, '
                f'{dropped["path"]} paths; drew {lines} lorem lines',
                file=sys.stderr,
            )
    writer.metadata = None
    writer._root_object.pop(NameObject('/Metadata'), None)
    writer._root_object.pop(NameObject('/StructTreeRoot'), None)
    writer._root_object.pop(NameObject('/MarkInfo'), None)
    writer.compress_identical_objects(remove_duplicates=True, remove_unreferenced=True)
    with open(a.output, 'wb') as f:
        writer.write(f)


if __name__ == '__main__':
    main()
