# /// script
# dependencies = ["pillow"]
# ///
"""Render frames captured by snap.tsx (json) to PNG, cell by cell."""
import json, sys, glob, os, unicodedata
from PIL import Image, ImageDraw, ImageFont
FONT_DIRS = [os.path.expanduser("~/Library/Fonts"), "/Library/Fonts", "/System/Library/Fonts"]
def find(names):
    for d in FONT_DIRS:
        for n in names:
            for p in glob.glob(os.path.join(d, n)):
                return p
reg = find(["JetBrainsMono-Regular.ttf", "JetBrainsMonoNerdFont-Regular.ttf", "JetBrainsMono*Regular*.ttf", "Menlo.ttc"])
bold = find(["JetBrainsMono-Bold.ttf", "JetBrainsMonoNerdFont-Bold.ttf", "JetBrainsMono*Bold.ttf"]) or reg
fallback = find(["Menlo.ttc"]) or reg
SZ = 15
F, FB, FF = ImageFont.truetype(reg, SZ), ImageFont.truetype(bold, SZ), ImageFont.truetype(fallback, SZ)
CW, CH = 9, 19
for path in sys.argv[1:]:
    fr = json.load(open(path))
    img = Image.new("RGB", (fr["cols"] * CW, fr["rows"] * CH), os.environ.get("BG", "#0f111a"))  # the terminal behind transparent cells
    d = ImageDraw.Draw(img)
    for y, spans in enumerate(fr["lines"]):
        x = 0
        for s in spans:
            if s["bg"]:
                d.rectangle([x * CW, y * CH, (x + s["w"]) * CW - 1, (y + 1) * CH - 1], fill=s["bg"])
            cx = x
            for ch in s["t"]:
                if ch in "█▏▎▍▌▋▊▉":
                    frac = {"█": 8, "▏": 1, "▎": 2, "▍": 3, "▌": 4, "▋": 5, "▊": 6, "▉": 7}[ch] / 8
                    d.rectangle([cx * CW, y * CH + 2, cx * CW + int(CW * frac) - 1, (y + 1) * CH - 3], fill=s["fg"])
                elif ch.strip():
                    f = FB if s["a"] & 1 else F
                    if f.getmask(ch).getbbox() is None: f = FF
                    d.text((cx * CW, y * CH + 2), ch, font=f, fill=s["fg"])
                cx += 2 if unicodedata.east_asian_width(ch) in "WF" else 1
            x += s["w"]
    img.save(path.replace(".json", ".png"))
    print("wrote", path.replace(".json", ".png"))
