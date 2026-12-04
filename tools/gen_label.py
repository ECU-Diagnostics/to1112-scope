#!/usr/bin/env python3
"""Build the picture scoped draws on the scope's screen: 800x480 RGB565 little-endian, gzip.

  tools/gen_label.py        # writes rust/scoped/src/label.fb.gz

Replace the text (or draw your own image) as you like. The file goes to the scope through
X commands on every boot, so keep it small (few colours).
"""
import gzip, os
from PIL import Image, ImageDraw

TEXT = ("to1112-scope", "host software running")
W, H = 800, 480
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "rust", "scoped", "src", "label.fb.gz")

img = Image.new("RGB", (W, H), (0, 0, 0))
d = ImageDraw.Draw(img)
d.rectangle((250, 150, 549, 329), outline=(255, 176, 32), width=3)
for i, t in enumerate(TEXT):
    d.text((300, 230 + 20 * i), t, fill=(255, 176, 32))
raw = bytearray()
for r, g, b in img.getdata():
    raw += (((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)).to_bytes(2, "little")
open(OUT, "wb").write(gzip.compress(bytes(raw), 9))
