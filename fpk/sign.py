#!/usr/bin/env python3
"""用飞牛开发者中心签发的证书，对已有的 IMI-LAN .fpk 重新签名打包。

背景：
  fpk/build.py 自研 tar.gz 打包，产物不含 META-INF/ 签名块，
  开发者中心会拒绝（"安装文件缺少可信签名信息"）。
  官方要求用 fnpack 签名打包。本脚本把 build.py 的产物解包成
  fnpack 标准项目目录，再调用 fnpack 签名，避免重写编译/归档逻辑。

用法：
  py -3.12 fpk/sign.py \
    --key C:/Users/pigstrong/.fnos-signing/developer.key \
    --cert C:/Users/pigstrong/.fnos-signing/developer.crt

默认读取 fpk/dist/imi-lan_<manifest版本>_<arch>.fpk（--arch 默认 x86），
输出覆盖同名的 .fpk（原包备份为 .unsigned.bak）。
"""

from __future__ import annotations

import argparse
import hashlib
import io
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FPK = ROOT / "fpk"
DIST = FPK / "dist"


def die(msg: str) -> None:
    print(f"[sign] ERROR: {msg}", file=sys.stderr, flush=True)
    raise SystemExit(1)


def verify_signed(path: Path, version: str) -> None:
    """签名后回读校验：签名块齐全、manifest 版本正确，拒绝把错包覆盖进 dist。

    注意：fnpack 产出的 .fpk 是 **tar.gz**（与 build.py 一致），不是 zip/SPK。
    """
    names: set[str] = set()
    manifest = ""
    try:
        with tarfile.open(path, "r:gz") as tf:
            names = {m.name.lstrip("./") for m in tf.getmembers() if m.isfile()}
            try:
                fh = tf.extractfile("manifest")
                if fh:
                    manifest = fh.read().decode("utf-8", errors="replace")
            except KeyError:
                die(f"signed package missing manifest: {path.name}")
    except tarfile.TarError as exc:
        die(f"signed package is not a valid tar.gz: {exc}")

    # fnpack 的签名材料位置（存在即校验；不同版本命名略有差异，按前缀匹配）
    signed_markers = [n for n in names if "sign" in n.lower() or "cert" in n.lower()]
    if not signed_markers:
        die(f"signed package has no signature material: {path.name} (files: {sorted(names)[:8]})")

    m = re.search(r"^version\s*=\s*(\S+)\s*$", manifest, flags=re.M)
    if not m or m.group(1) != version:
        die(f"signed manifest version {m.group(1) if m else '?'} != expected {version}")
    if path.stat().st_size == 0:
        die("signed package is empty")
    print(f"[sign] verify ok: {len(names)} files, signature={signed_markers[:3]}", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--key", required=True, help="Developer private key (developer.key)")
    ap.add_argument("--cert", required=True, help="Platform-issued certificate (developer.crt)")
    ap.add_argument("--version", default=None, help="Override package version")
    ap.add_argument("--arch", choices=("x86", "arm"), default="x86",
                    help="fnOS package architecture (default: x86)")
    ap.add_argument("--fnpack", default=None, help="Path to fnpack 1.3.4+ executable")
    args = ap.parse_args()

    key = Path(args.key).resolve()
    cert = Path(args.cert).resolve()
    for name, p in (("key", key), ("cert", cert)):
        if not p.is_file():
            die(f"{name} not found: {p}")

    fnpack = (args.fnpack
              or shutil.which("fnpack")
              or str(ROOT / ".tmp-debug" / "fnpack-1.3.4-windows-amd64.exe"))
    if not Path(fnpack).is_file():
        die(f"fnpack not found: {fnpack}")

    text = (FPK / "manifest").read_text(encoding="utf-8")
    m = re.search(r"^version\s*=\s*(\S+)", text, flags=re.M)
    if not m:
        die("cannot read version from manifest")
    version = args.version or m.group(1)

    src = DIST / f"imi-lan_{version}_{args.arch}.fpk"
    if not src.is_file():
        die(f"unsigned package not found: {src}")

    with tempfile.TemporaryDirectory(prefix="imi-lan-sign-") as td:
        proj = Path(td)
        (proj / "app").mkdir()

        with tarfile.open(src, "r:gz") as tf:
            payload = tf.extractfile("app.tgz").read()
            for name in ("manifest", "ICON.PNG", "ICON_256.PNG"):
                (proj / name).write_bytes(tf.extractfile(name).read())
            for sub in ("cmd", "config", "wizard"):
                for member in tf.getmembers():
                    if member.name.startswith(sub + "/") and not member.isdir():
                        target = proj / member.name
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(tf.extractfile(member).read())

        with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as tf:
            members = []
            for member in tf.getmembers():
                parts = Path(member.name).parts
                if member.name.startswith("/") or ".." in parts:
                    die(f"unsafe app.tgz member: {member.name}")
                members.append(member)
            try:
                tf.extractall(proj / "app", members=members, filter="data")
            except TypeError:
                tf.extractall(proj / "app", members=members)

        print(f"[sign] signing {src.name} with {cert.name}", flush=True)
        signed = ROOT / "imi-lan.fpk"
        # 先清掉根目录可能残留的旧产物，避免 fnpack 失败/未产出时误拿旧文件覆盖 dist
        if signed.exists():
            signed.unlink()
        res = subprocess.run(
            [fnpack, "build", "--directory", str(proj), "--key", str(key), "--cert", str(cert)],
            cwd=ROOT,
        )
        if res.returncode != 0:
            die("fnpack build failed")

        if not signed.is_file():
            die(f"fnpack output not found: {signed}")

        verify_signed(signed, version)

        backup = src.with_suffix(".fpk.unsigned.bak")
        if not backup.exists():
            shutil.copy2(src, backup)
            print(f"[sign] backup: {backup}", flush=True)
        shutil.move(str(signed), str(src))

    digest = hashlib.sha256(src.read_bytes()).hexdigest()
    (src.with_suffix(src.suffix + ".sha256")).write_text(
        f"{digest}  {src.name}\n", encoding="utf-8")
    print(f"[sign] signed package: {src}", flush=True)
    print(f"[sign] sha256: {digest}", flush=True)


if __name__ == "__main__":
    main()
