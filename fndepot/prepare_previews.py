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

# 03-qr-login.png 的二维码区域兜底比例（左/上/右/下），仅在自动检测失败时使用
QR_FRAC = (0.43, 0.42, 0.57, 0.64)

FONT_CANDIDATES = (
    "C:/Windows/Fonts/msyh.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/System/Library/Fonts/PingFang.ttc",
)


def detect_qr_box(im: Image.Image) -> tuple[int, int, int, int] | None:
    """自动定位二维码白底卡片：找同时满足「近白像素占多数」的连续行/列区间。

    比固定比例可靠——页面布局、窗口尺寸一变，硬编码坐标就会漏掉二维码，
    而漏掉的后果是公开商店里出现可扫描的登录入口。
    """
    w, h = im.size
    px = im.load()
    # 二维码卡片只占画面一小块（实测 1920 宽时约 194px），阈值不能用「占全宽比例」，
    # 否则小卡片会被判成背景。改为绝对像素数 + 纵向连续长度。
    MIN_SIDE = 40
    white_rows = []
    for y in range(h):
        cnt = 0
        for x in range(0, w, 2):
            r, g, b = px[x, y][:3]
            if r > 200 and g > 200 and b > 200:
                cnt += 1
        if cnt >= MIN_SIDE // 2:
            white_rows.append(y)
    if not white_rows:
        return None
    # 取最长的连续行段作为卡片纵向范围
    best = cur = (white_rows[0], white_rows[0])
    for y in white_rows[1:]:
        if y == cur[1] + 1:
            cur = (cur[0], y)
        else:
            if cur[1] - cur[0] > best[1] - best[0]:
                best = cur
            cur = (y, y)
    if cur[1] - cur[0] > best[1] - best[0]:
        best = cur
    y0, y1 = best
    if y1 - y0 < MIN_SIDE:
        return None
    # 列判据按「采样行数」算比例，不能用像素跨度：二维码内部有黑色模块，
    # 用跨度算会把列阈值抬高一倍，导致卡片列被判成不连续。
    sampled = len(range(y0, y1 + 1, 2))
    white_cols = []
    for x in range(w):
        cnt = 0
        for y in range(y0, y1 + 1, 2):
            r, g, b = px[x, y][:3]
            if r > 200 and g > 200 and b > 200:
                cnt += 1
        if cnt > sampled * 0.3:
            white_cols.append(x)
    if not white_cols:
        return None
    # 二维码黑模块会造成少量列缺口，合并间隔 ≤ 8px 的相邻段再取最长
    segments = []
    start = prev = white_cols[0]
    for x in white_cols[1:]:
        if x - prev <= 8:
            prev = x
            continue
        segments.append((start, prev))
        start = prev = x
    segments.append((start, prev))
    x0, x1 = max(segments, key=lambda s: s[1] - s[0])
    if x1 - x0 < MIN_SIDE:
        return None
    return (x0, y0, x1 + 1, y1 + 1)


def mask_qr(im: Image.Image) -> None:
    w, h = im.size
    box = detect_qr_box(im)
    if box is None:
        x0, y0, x1, y1 = QR_FRAC
        box = (int(w * x0), int(h * y0), int(w * x1), int(h * y1))
        print("  QR 自动检测失败，回退固定比例")
    else:
        print(f"  QR 自动检测区域 {box}")
    draw = ImageDraw.Draw(im)
    draw.rectangle(box, fill=(247, 247, 249))
    font = None
    for path in FONT_CANDIDATES:
        p = Path(path)
        if p.is_file():
            try:
                font = ImageFont.truetype(str(p), max(12, int(h * 0.018)))
                break
            except OSError:
                continue
    if font is None:
        font = ImageFont.load_default()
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
