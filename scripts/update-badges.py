#!/usr/bin/env python3
"""Regenerate the local README badges from GitHub release data.

Why: img.shields.io dynamic badges are frequently blocked/slow in mainland
China, leaving broken images in the GitHub README. Local SVGs render offline
and are refreshed on demand (e.g. at release time).

Usage:
    python scripts/update-badges.py            # fetch live data from GitHub
    python scripts/update-badges.py --tag v2.1.6 --downloads 1397
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from xml.sax.saxutils import escape

REPO = "pigstrong9/IMI-LAN"
OUT_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "docs", "assets", "badges",
)

FONT = "Verdana,Geneva,DejaVu Sans,sans-serif"


def char_width(ch: str) -> float:
    return 11.0 if ord(ch) > 127 else 6.4


def make_badge(label: str, value: str, value_color: str, path: str) -> None:
    # SVG 文本必须 XML 转义，release 标签/数字里出现 & < > 时不会破坏 SVG
    label_e = escape(label)
    value_e = escape(value)
    label_attr = escape(label, {'"': '&quot;'})
    value_attr = escape(value, {'"': '&quot;'})
    label_w = int(sum(char_width(c) for c in label) + 12)
    value_w = int(sum(char_width(c) for c in value) + 12)
    total_w = label_w + value_w
    label_x = label_w * 10 // 2
    value_x = (label_w + value_w / 2) * 10
    label_len = int((label_w - 10) * 10)
    value_len = int((value_w - 10) * 10)

    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{total_w}" height="20" role="img" aria-label="{label_attr}: {value_attr}">
  <linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
  <clipPath id="r"><rect width="{total_w}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="{label_w}" height="20" fill="#555"/>
    <rect x="{label_w}" width="{value_w}" height="20" fill="{value_color}"/>
    <rect width="{total_w}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="{FONT}" text-rendering="geometricPrecision" font-size="110">
    <text aria-hidden="true" x="{label_x}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="{label_len}">{label_e}</text>
    <text x="{label_x}" y="140" transform="scale(.1)" textLength="{label_len}">{label_e}</text>
    <text aria-hidden="true" x="{value_x}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="{value_len}">{value_e}</text>
    <text x="{value_x}" y="140" transform="scale(.1)" textLength="{value_len}">{value_e}</text>
  </g>
</svg>
'''
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(svg)
    print(f"wrote {os.path.relpath(path)}  ({label}: {value})")


def fetch_release_data() -> tuple[str, int]:
    # 分页拉取：单页 100 条上限会把下载总数静默少算
    releases = []
    for page in range(1, 11):
        url = f"https://api.github.com/repos/{REPO}/releases?per_page=100&page={page}"
        req = urllib.request.Request(url, headers={"User-Agent": "imi-lan-badge-updater"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            chunk = json.load(resp)
        if not isinstance(chunk, list) or not chunk:
            break
        releases.extend(chunk)
        if len(chunk) < 100:
            break
    if not releases:
        raise SystemExit("no releases returned by GitHub API")
    latest = next((r for r in releases if not r.get("draft") and not r.get("prerelease")), releases[0])
    total = sum(a.get("download_count", 0) for r in releases for a in r.get("assets", []))
    return latest["tag_name"], total


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tag", help="override latest tag (skip API)")
    parser.add_argument("--downloads", type=int, help="override total downloads (skip API)")
    args = parser.parse_args()

    if args.tag is None or args.downloads is None:
        tag, downloads = fetch_release_data()
    else:
        tag, downloads = args.tag, args.downloads
    tag = args.tag or tag
    downloads = args.downloads if args.downloads is not None else downloads

    os.makedirs(OUT_DIR, exist_ok=True)
    make_badge("最新版本", tag, "#0ea5e9", os.path.join(OUT_DIR, "latest-release.svg"))
    make_badge("总下载", f"{downloads:,}", "#10b981", os.path.join(OUT_DIR, "downloads.svg"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
