"""Generates synthetic crossword PDFs for end-to-end tests.

vector.pdf  - 2 pages: page 1 is text only, page 2 has a 15x15 vector grid
              with standard numbering as real text (text layer present).
Also writes the expected TSV (black cells as '#').
"""
import random
import sys
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

out = sys.argv[1] if len(sys.argv) > 1 else '.'
random.seed(7)
N = 15
# Symmetric random black pattern.
black = [[False] * N for _ in range(N)]
for r in range(N):
    for c in range(N):
        if (r, c) <= (N - 1 - r, N - 1 - c) and random.random() < 0.16:
            black[r][c] = black[N - 1 - r][N - 1 - c] = True

def opn(r, c):
    return 0 <= r < N and 0 <= c < N and not black[r][c]

nums = [[''] * N for _ in range(N)]
n = 1
for r in range(N):
    for c in range(N):
        if black[r][c]:
            continue
        if (not opn(r, c - 1) and opn(r, c + 1)) or (not opn(r - 1, c) and opn(r + 1, c)):
            nums[r][c] = str(n)
            n += 1

pdf = canvas.Canvas(f'{out}/vector.pdf', pagesize=letter)
pdf.setFont('Helvetica', 14)
pdf.drawString(72, 700, 'Instructions page: nothing to see here.')
pdf.showPage()
W, H = letter
cell = 24
x0 = (W - N * cell) / 2
y0 = H - 120
pdf.setFont('Helvetica-Bold', 16)
pdf.drawString(x0, y0 + 30, 'A Synthetic Puzzle')
pdf.setLineWidth(0.5)
for r in range(N):
    for c in range(N):
        x = x0 + c * cell
        y = y0 - (r + 1) * cell
        if black[r][c]:
            pdf.setFillGray(0)
            pdf.rect(x, y, cell, cell, stroke=1, fill=1)
        else:
            pdf.setFillGray(1)
            pdf.rect(x, y, cell, cell, stroke=1, fill=0)
            if nums[r][c]:
                pdf.setFillGray(0)
                pdf.setFont('Helvetica', 7)
                pdf.drawString(x + 1.5, y + cell - 7.5, nums[r][c])
pdf.setLineWidth(2)
pdf.rect(x0, y0 - N * cell, N * cell, N * cell, stroke=1, fill=0)
pdf.setFont('Helvetica', 10)
for i in range(12):
    pdf.drawString(x0, y0 - N * cell - 30 - i * 14, f'{i + 1}. Some clue text number {i + 1} (5)')
pdf.showPage()
pdf.save()

with open(f'{out}/vector.expected.tsv', 'w') as f:
    f.write('\n'.join('\t'.join('#' if black[r][c] else nums[r][c] for c in range(N)) for r in range(N)))
# Grid rectangle in PDF points (top-left origin) for the test's rough selection.
print(f'grid_pt {x0} {H - y0} {x0 + N * cell} {H - y0 + N * cell}')
