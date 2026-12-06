"""Create 'scanned' variants of synthetic PDFs: rasterise, then degrade like a
real office scanner (slight skew, blur, noise, grey paper). The output has NO
text layer, so it can only be read by OCR.

    .venv/bin/python -I make_scans.py <repo_root>
"""
import json
import random
import sys
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image, ImageFilter

root = Path(sys.argv[1])
ds = root / "datasets" / "synthetic"
manifest = json.loads((ds / "manifest.json").read_text())
random.seed(42)  # reproducible degradation


def degrade(img: Image.Image) -> Image.Image:
    img = img.convert("L")
    img = img.rotate(random.uniform(-1.2, 1.2), resample=Image.BICUBIC, expand=False, fillcolor=255)
    img = img.filter(ImageFilter.GaussianBlur(0.6))
    noise = Image.effect_noise(img.size, 18)
    img = Image.blend(img, noise, 0.08)
    return img.point(lambda p: int(p * 0.92 + 10))  # grey paper, lower contrast


for scan in manifest["scans"]:
    pdf = pdfium.PdfDocument(str(ds / "docs" / f"{scan['source']}.pdf"))
    page = pdf[0].render(scale=200 / 72).to_pil()  # 200 DPI, typical office scan
    out = ds / "docs" / f"{scan['id']}.{scan['ext']}"
    img = degrade(page)
    if scan["ext"] == "pdf":
        img.save(out, "PDF", resolution=200)
    else:
        img.save(out, "PNG")
    print(f"{out.name}: {img.size[0]}x{img.size[1]}")
