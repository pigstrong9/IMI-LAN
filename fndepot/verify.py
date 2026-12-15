#!/usr/bin/env python3
"""校验 fnpack.json（FnDepot V2 外部源），拿到 FPK 后可回填 sha256/size。

用法：
  python fndepot/verify.py                          # 只校验结构与资源
  python fndepot/verify.py --fpk fpk/dist/xxx.fpk   # 计算并回填 sha256/size，同时核对 FPK manifest
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import tarfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SRC = ROOT / "fnpack.json"
ASSETS = HERE / "assets"
RAW_PREFIX = "https://raw.githubusercontent.com/pigstrong9/IMI-LAN/main/"

CATEGORIES = {"影音娱乐", "系统工具", "编程开发", "AI赋能", "生活服务",
              "智能智控", "教育学习", "游戏地带", "硬件驱动"}
ARCHES = {"all", "x86", "arm"}
REQUIRED_APP = ("display_name", "desc", "platform", "categories", "icon_url",
                "run_as", "install_type", "is_docker", "releases")

errors: list[str] = []
warnings: list[str] = []


def fail(msg: str) -> None:
    errors.append(msg)


def warn(msg: str) -> None:
    warnings.append(msg)


def check_url(value: object, label: str) -> None:
    if not isinstance(value, str) or not value.startswith(("http://", "https://")):
        fail(f"{label} 不是合法的 http/https URL: {value!r}")


def local_path(url: str) -> Path | None:
    return ROOT / url[len(RAW_PREFIX):] if url.startswith(RAW_PREFIX) else None


def check() -> dict:
    try:
        data = json.loads(SRC.read_text(encoding="utf-8"))
    except Exception as exc:
        fail(f"fnpack.json 不是严格 JSON: {exc}")
        return {}

    if data.get("schema_version") != "2":
        fail(f"schema_version 必须是字符串 '2'，实际 {data.get('schema_version')!r}")

    info = data.get("source_info") or {}
    for key in ("name", "author"):
        if not info.get(key):
            fail(f"source_info.{key} 缺失")
    if "FnDepot" in str(info.get("author", "")):
        fail("source_info.author 不得使用 FnDepot 名义")
    if "details_updated_at" in info:
        fail("details_updated_at 不能放在 source_info")

    apps = data.get("apps")
    if not isinstance(apps, dict) or not apps:
        fail("apps 必须是非空对象")
        return data

    for name, app in apps.items():
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name):
            fail(f"应用键名不合法: {name}")
        for key in REQUIRED_APP:
            if key not in app:
                fail(f"{name}.{key} 缺失")

        cats = app.get("categories", [])
        if (not isinstance(cats, list) or not cats or len(cats) > 2
                or any(c not in CATEGORIES for c in cats)):
            fail(f"{name}.categories 非法: {cats!r}")

        plats = app.get("platform", [])
        if isinstance(plats, str):
            plats = [plats]
        if not plats or any(p not in ARCHES for p in plats):
            fail(f"{name}.platform 非法: {plats!r}")

        if app.get("run_as") not in ("package", "root"):
            fail(f"{name}.run_as 非法: {app.get('run_as')!r}")
        if not isinstance(app.get("install_type"), str):
            fail(f"{name}.install_type 必须是字符串")
        if not isinstance(app.get("is_docker"), bool):
            fail(f"{name}.is_docker 必须是布尔值")

        check_url(app.get("icon_url"), f"{name}.icon_url")
        for idx, url in enumerate(app.get("preview_urls", [])):
            check_url(url, f"{name}.preview_urls[{idx}]")
        for key in ("readme_url", "bug_report_url", "maintainer_url"):
            if key in app:
                check_url(app[key], f"{name}.{key}")
        if len(app.get("preview_urls", [])) > 8:
            fail(f"{name}.preview_urls 最多读取 8 张")

        releases = app.get("releases")
        if not isinstance(releases, dict) or not releases:
            fail(f"{name}.releases 必须是非空对象")
            continue
        for ver, rel in releases.items():
            if ver.lower() in ("latest",):
                fail(f"{name}.releases 版本号不得用 latest")
            pkgs = rel.get("packages") if isinstance(rel, dict) else None
            if not isinstance(pkgs, dict) or not pkgs:
                fail(f"{name}.releases.{ver}.packages 缺失")
                continue
            for arch, pkg in pkgs.items():
                if arch not in ARCHES:
                    fail(f"{name}.releases.{ver}.packages 架构键非法: {arch}")
                check_url(pkg.get("download_url"), f"{name}.{ver}.{arch}.download_url")
                if "sha256" not in pkg or "size" not in pkg:
                    warn(f"{name}.{ver}.{arch} 缺少 sha256/size，客户端不会校验；发布前用 --fpk 回填")
                elif not re.fullmatch(r"[0-9a-f]{64}", str(pkg["sha256"])):
                    fail(f"{name}.{ver}.{arch}.sha256 格式错误")
                elif not isinstance(pkg["size"], int) or pkg["size"] < 0:
                    fail(f"{name}.{ver}.{arch}.size 必须是非负整数（Bytes）")
    return data


def check_assets(data: dict) -> None:
    app = next(iter((data.get("apps") or {}).values()), {})
    urls = [app.get("icon_url"), *app.get("preview_urls", [])]
    if app.get("readme_url"):
        urls.append(app["readme_url"])
    for url in urls:
        path = local_path(url or "")
        if path is None or not path.is_file():
            warn(f"本地找不到资源，发布前确认已推送到 GitHub: {url}")
            continue
        size = path.stat().st_size
        if "/previews/" in url and size > 2 * 1024 * 1024:
            fail(f"预览图超过 2MB: {path}")
        if "ICON" in url and size > 500 * 1024:
            fail(f"图标超过 500KB: {path}")

    from PIL import Image
    for path in sorted((ASSETS / "previews").glob("*.png")):
        with Image.open(path) as im:
            if im.size != (1280, 720):
                fail(f"预览图尺寸不是 1280x720: {path} ({im.size})")


def fill_fpk(data: dict, fpk: Path) -> None:
    payload = fpk.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as tf:
        manifest = tf.extractfile("manifest").read().decode("utf-8")
    fields = dict(re.findall(r"^(\w+)\s*=\s*(.*?)\s*$", manifest, re.M))

    appname = next(iter(data["apps"]))
    app = data["apps"][appname]
    version = next(reversed(app["releases"]))
    if fields.get("appname") != appname:
        fail(f"FPK appname={fields.get('appname')!r} 与 fnpack.json 键名 {appname!r} 不一致")
        return None
    if fields.get("version") != version:
        fail(f"FPK version={fields.get('version')!r} 与最新版本 {version!r} 不一致")
        return None
    arch = fields.get("platform")
    pkg = app["releases"][version]["packages"].get(arch)
    if pkg is None:
        fail(f"FPK platform={arch!r} 在 packages 中没有对应分支")
        return None
    if errors:
        # 本轮校验已有错误时不写回，避免「先改写 fnpack.json 再报错」留下脏数据
        return None

    pkg["sha256"] = digest
    pkg["size"] = len(payload)
    SRC.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已回填 {version}/{arch}: sha256={digest} size={len(payload)}")
    return f"{appname}.{version}.{arch}"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fpk", type=Path, help="FPK 路径；提供时计算 sha256/size 并回填 fnpack.json")
    args = ap.parse_args()

    data = check()
    if data:
        check_assets(data)
        if args.fpk:
            if not args.fpk.is_file():
                fail(f"FPK 不存在: {args.fpk}")
            else:
                filled = fill_fpk(data, args.fpk)
                if filled:
                    warnings[:] = [w for w in warnings
                                   if not w.startswith(f"{filled} 缺少 sha256/size")]

    for msg in warnings:
        print(f"WARN  {msg}")
    for msg in errors:
        print(f"ERROR {msg}")
    if errors:
        raise SystemExit(1)
    print("OK  fnpack.json 校验通过")


if __name__ == "__main__":
    main()
