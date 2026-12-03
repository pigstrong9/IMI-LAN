#!/usr/bin/env python3
"""把 docs/screenshots 下的截图整理成 FnDepot 预览图（1280x720）。

登录二维码会被脱敏，避免公开商店里出现可扫描的登录入口。
截图更新后重跑本脚本即可。
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SRC = ROOT / "docs" / "screenshots"
OUT = HERE / "assets" / "previews"
SIZE = (1280, 720)
BG = (11, 11, 13)

# 03-qr-login.png 的二维码区域（原图比例：左/上/右/下），公开预览前脱敏
QR_FRAC = (0.43, 0.42, 0.57, 0.64)


def mask_qr(im: Image.Image) -> None:
    w, h = im.size
    x0, y0, x1, y1 = QR_FRAC
    box = (int(w * x0), int(h * y0), int(w * x1), int(h * y1))
    draw = ImageDraw.Draw(im)
    draw.rectangle(box, fill=(247, 247, 249))
    font_path = Path("C:/Windows/Fonts/msyh.ttc")
    if font_path.is_file():
        font = ImageFont.truetype(str(font_path), int(h * 0.018))
        label = "二维码已脱敏"
        bbox = draw.textbbox((0, 0), label, font=font)
        draw.text(
            ((box[0] + box[2]) / 2 - (bbox[2] - bbox[0]) / 2,
             (box[1] + box[3]) / 2 - (bbox[3] - bbox[1]) / 2),
            label,
            fill=(90, 90, 96),
            font=font,
        )


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for src in sorted(SRC.glob("*.png")):
        im = Image.open(src).convert("RGB")
        if src.name == "03-qr-login.png":
            mask_qr(im)
        w, h = im.size
        scale = min(SIZE[0] / w, SIZE[1] / h)
        nw, nh = int(w * scale), int(h * scale)
        im = im.resize((nw, nh), Image.LANCZOS)
        canvas = Image.new("RGB", SIZE, BG)
        canvas.paste(im, ((SIZE[0] - nw) // 2, (SIZE[1] - nh) // 2))
        dst = OUT / src.name
        canvas.save(dst, "PNG", optimize=True)
        print(f"{src.name}: {w}x{h} -> 1280x720, {dst.stat().st_size / 1024 / 1024:.2f} MB")


if __name__ == "__main__":
    main()
