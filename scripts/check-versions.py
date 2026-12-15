#!/usr/bin/env python3
"""版本号一致性检查：发版前确认四处版本没有漂移。

发版要改的地方（见 agents.md「版本号改动点」）：
  - desktop/package.json       （连同 package-lock 的两处 version）
  - fpk/manifest               （APK versionCode 与 fpk 都从它派生）
  - fnpack.json               （apps.imi-lan.releases 最后一项 = 最新）

用法：
    python scripts/check-versions.py            # 不一致则退出码 1
    python scripts/check-versions.py --quiet    # 只在失败/警告时输出

CI 的 DMG job 与本地打包前的自查都可以直接调用；不联网、不修改任何文件。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / "desktop" / "package.json"
LOCK = ROOT / "desktop" / "package-lock.json"
MANIFEST = ROOT / "fpk" / "manifest"
FNPACK = ROOT / "fnpack.json"

VERSION_RE = re.compile(r"^\d+(\.\d+)*$")

# 这四处是发版的版本源；任何一处读不到都必须判失败，否则「检查不到」会被
# 误报成「检查通过」，门禁形同虚设。
REQUIRED_SOURCES = (
    "desktop/package.json",
    "desktop/package-lock.json",
    "desktop/package-lock.json (packages[''])",
    "fpk/manifest",
    "fnpack.json (最新 release)",
)

_failed = False


def fail(msg: str) -> None:
    """记录一次失败。退出码在 main() 收尾时统一按 _failed 决定。"""
    global _failed
    _failed = True
    print(f"  ✗ {msg}", file=sys.stderr)


def ok(msg: str, quiet: bool) -> None:
    if not quiet:
        print(f"  ✓ {msg}")


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        fail(f"文件不存在：{path.relative_to(ROOT)}")
    except json.JSONDecodeError as exc:
        fail(f"JSON 解析失败：{path.relative_to(ROOT)}：{exc}")
    return {}


def manifest_version() -> str | None:
    try:
        text = MANIFEST.read_text(encoding="utf-8")
    except FileNotFoundError:
        fail("文件不存在：fpk/manifest")
        return None
    m = re.search(r"^version\s*=\s*(\S+)\s*$", text, flags=re.M)
    if not m:
        fail("fpk/manifest 里没有 version 行")
        return None
    return m.group(1).strip()


def latest_release(data: dict) -> tuple[str, str] | None:
    """Return (version, download_url) for the last releases entry (latest)."""
    try:
        releases = data["apps"]["imi-lan"]["releases"]
    except (KeyError, TypeError):
        fail("fnpack.json 缺少 apps.imi-lan.releases")
        return None
    if not isinstance(releases, dict) or not releases:
        fail("fnpack.json 的 releases 不是非空对象")
        return None
    version = list(releases.keys())[-1]
    entry = releases[version] or {}
    url = ""
    packages = entry.get("packages") or {}
    for pkg in packages.values():
        if isinstance(pkg, dict) and pkg.get("download_url"):
            url = pkg["download_url"]
            break
    return version, url


def main() -> int:
    # Windows 控制台默认 GBK，下面用的 ✓/✗ 编码不了；不重配编码的话本脚本在
    # Windows 上必崩、退出码 1，会被当成「版本不一致」的假失败。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass

    ap = argparse.ArgumentParser(description="检查四处版本号是否一致")
    ap.add_argument("--quiet", action="store_true", help="只在失败/警告时输出")
    args = ap.parse_args()
    quiet = args.quiet

    pkg = read_json(PKG)
    lock = read_json(LOCK)
    fnpack = read_json(FNPACK)

    found: dict[str, str] = {}

    if pkg.get("version"):
        found["desktop/package.json"] = str(pkg["version"])
    if lock.get("version"):
        found["desktop/package-lock.json"] = str(lock["version"])
    lock_root = ((lock.get("packages") or {}).get("") or {}).get("version")
    if lock_root:
        found["desktop/package-lock.json (packages[''])"] = str(lock_root)

    mv = manifest_version()
    if mv:
        found["fpk/manifest"] = mv

    rel = latest_release(fnpack)
    if rel:
        found["fnpack.json (最新 release)"] = rel[0]

    if not found:
        fail("没有读到任何版本号")
        return 1

    for name, ver in found.items():
        if not VERSION_RE.match(ver):
            fail(f"{name}: {ver} 不是纯数字点分版本")
        else:
            ok(f"{name}: {ver}", quiet)

    missing = [name for name in REQUIRED_SOURCES if name not in found]
    for name in missing:
        fail(f"未读到版本：{name}")

    values = set(found.values())
    rc = 0
    if len(values) > 1:
        print("\n版本号不一致：", file=sys.stderr)
        width = max(len(k) for k in found)
        for name, ver in found.items():
            print(f"  {name.ljust(width)}  {ver}", file=sys.stderr)
        rc = 1

    # fnpack 最新条目的 download_url 里的 tag 必须与版本一致（v 前缀可有可无）
    if rel:
        version, url = rel
        m = re.search(r"/download/v?(\d+(?:\.\d+)*)/", url or "")
        if not m:
            fail(f"fnpack.json 最新条目的 download_url 无法识别版本：{url or '(空)'}")
            rc = 1
        elif m.group(1) != version:
            fail(f"fnpack.json 最新条目版本 {version} 与 download_url 的 tag "
                 f"v{m.group(1)} 不一致")
            rc = 1
        else:
            ok(f"download_url tag 与版本一致：v{m.group(1)}", quiet)

    if _failed:
        rc = 1
        print("\n检查未通过：修复方式见 agents.md「版本号改动点」。", file=sys.stderr)
    elif rc == 0 and not quiet:
        print(f"\n全部一致：{next(iter(values))}")
    elif rc != 0:
        print("\n修复方式见 agents.md「版本号改动点」。", file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main())
