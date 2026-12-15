#!/usr/bin/env python3
"""Build architecture-specific native Synology DSM 7 SPK packages.

The go2rtc source preparation and patch application are reused from fpk/build.py.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import importlib.util
import io
import os
import re
import shutil
import struct
import tarfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SYN = ROOT / "synology"
BUILD = SYN / ".build"
DIST = SYN / "dist"
SOURCE_DATE_EPOCH = int(os.environ.get("SOURCE_DATE_EPOCH", "1600000000"))
TARGETS = {"x86_64": ("amd64", 62), "armv8": ("arm64", 183)}


def load_fpk_builder():
    spec = importlib.util.spec_from_file_location("imi_fpk_build", ROOT / "fpk" / "build.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load fpk/build.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def add_tree_tar(tf: tarfile.TarFile, root: Path) -> None:
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        info = tf.gettarinfo(str(path), arcname=rel)
        # Set archive modes explicitly; Windows does not reliably preserve chmod bits.
        if path.is_dir():
            info.mode = 0o755
        elif rel.startswith("scripts/") or rel in ("bin/go2rtc", "bin/imi-gateway"):
            info.mode = 0o755
        else:
            info.mode = 0o644
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        info.mtime = SOURCE_DATE_EPOCH
        if path.is_file():
            with path.open("rb") as stream:
                tf.addfile(info, stream)
        else:
            tf.addfile(info)


def make_tgz(root: Path, output: Path) -> None:
    with output.open("wb") as raw:
        with gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tf:
                add_tree_tar(tf, root)


def write_info(
    path: Path, arch: str, version: str, payload_md5: str,
    extract_size_kb: int, toolkit_version: str,
) -> None:
    # Match Synology's pkg_make_spk() metadata. DSM 6+ measures extractsize
    # in KiB; Synology's own builder obtains it with du -sk.
    fields = {
        "package": "imi-lan",
        "version": version,
        "displayname": "IMI-LAN",
        "description": "米家摄像头局域网监控服务。通过浏览器访问，支持多画面、云台控制和本地 WebRTC。",
        "arch": arch,
        "os_min_ver": "7.2-64570",
        "maintainer": "FallenDawn",
        "maintainer_url": "https://github.com/pigstrong9/IMI-LAN",
        "support_url": "https://github.com/pigstrong9/IMI-LAN/issues",
        "install_dep_packages": "Node.js_v22",
        "extractsize": str(extract_size_kb),
        "toolkit_version": toolkit_version,
        "create_time": datetime.fromtimestamp(SOURCE_DATE_EPOCH, timezone.utc).strftime("%Y%m%d-%H:%M:%S"),
        "checksum": payload_md5,
        "startable": "yes",
        "ctl_stop": "yes",
    }
    path.write_text("".join(f'{key}="{value}"\n' for key, value in fields.items()), encoding="utf-8")


def verify_elf(path: Path, expected: int) -> None:
    with path.open("rb") as stream:
        head = stream.read(20)
    if len(head) < 20 or head[:4] != b"\x7fELF" or head[4] != 2 or head[5] != 1:
        raise RuntimeError(f"not a 64-bit little-endian ELF: {path}")
    machine = struct.unpack_from("<H", head, 18)[0]
    if machine != expected:
        raise RuntimeError(f"{path} has ELF machine {machine}, expected {expected}")


def build(args: argparse.Namespace) -> Path:
    goarch, machine = TARGETS[args.arch]
    fpk = load_fpk_builder()
    BUILD.mkdir(parents=True, exist_ok=True)
    DIST.mkdir(parents=True, exist_ok=True)

    go = shutil.which(args.go) if not Path(args.go).is_file() else args.go
    if not go:
        raise RuntimeError("Go not found; pass --go or put go in PATH")

    src = fpk.extract_source(fpk.download_source())
    fpk.apply_patch(src)

    work = BUILD / args.arch
    if work.exists():
        shutil.rmtree(work)
    bindir = work / "bin"
    bindir.mkdir(parents=True)
    engine = bindir / "go2rtc"
    gateway = bindir / "imi-gateway"

    fpk.build_go(go, src, engine, goos="linux", goarch=goarch)
    fpk.build_go(
        go, ROOT / "fpk" / "gateway", gateway,
        goos="linux", goarch=goarch,
        ldflags=f"-s -w -X main.version={args.app_version or args.version.split(chr(45), 1)[0]}",
    )
    verify_elf(engine, machine)
    verify_elf(gateway, machine)

    stage = work / "stage"
    (stage / "bin").mkdir(parents=True)
    (stage / "server").mkdir()
    shutil.copy2(engine, stage / "bin" / "go2rtc")
    shutil.copy2(gateway, stage / "bin" / "imi-gateway")
    shutil.copy2(ROOT / "qr-login.js", stage / "server" / "qr-login.js")
    shutil.copytree(ROOT / "web", stage / "www")
    shutil.copytree(ROOT / "fpk" / "app" / "ui", stage / "ui")
    (stage / "share").mkdir()
    shutil.copy2(SYN / "go2rtc.yaml.example", stage / "share" / "go2rtc.yaml.example")

    # resource.port-config.protocol-file is resolved relative to the installed
    # package target directory. Therefore imi-lan.sc must be in package.tgz's
    # root (the stage tree), not merely beside package.tgz in the outer SPK.
    shutil.copy2(SYN / "imi-lan.sc", stage / "imi-lan.sc")

    package_tgz = work / "package.tgz"
    make_tgz(stage, package_tgz)

    pkg = work / "spk"
    (pkg / "scripts").mkdir(parents=True)
    (pkg / "conf").mkdir()
    shutil.copy2(package_tgz, pkg / "package.tgz")
    payload_md5 = hashlib.md5(package_tgz.read_bytes()).hexdigest()
    # Mirror Synology's pkg_make_package() extractsize calculation.
    total_bytes = sum(p.stat().st_size for p in stage.rglob("*") if p.is_file())
    extract_size_kb = (total_bytes + 1023) // 1024
    toolkit_version = os.environ.get("DSM_BUILD_NUM", "64570")
    write_info(
        pkg / "INFO", args.arch, args.version, payload_md5,
        extract_size_kb, toolkit_version,
    )

    for name in ("preinst", "postinst", "preuninst", "postuninst", "start-stop-status"):
        destination = pkg / "scripts" / name
        shutil.copy2(SYN / "scripts" / name, destination)
        destination.chmod(0o755)
    shutil.copy2(SYN / "conf" / "privilege", pkg / "conf" / "privilege")
    shutil.copy2(SYN / "conf" / "resource", pkg / "conf" / "resource")
    shutil.copy2(ROOT / "LICENSE", pkg / "LICENSE")

    icon_source = ROOT / "desktop" / "assets" / "icon.png"
    try:
        from PIL import Image
    except ImportError as exc:
        raise RuntimeError("Pillow is required to generate DSM package icons") from exc
    with Image.open(icon_source) as icon:
        icon.convert("RGBA").resize((64, 64)).save(pkg / "PACKAGE_ICON.PNG")
        icon.convert("RGBA").resize((256, 256)).save(pkg / "PACKAGE_ICON_256.PNG")

    # A Synology SPK is an uncompressed tar archive; package.tgz is the compressed payload.
    output = DIST / f"imi-lan_{args.version}_{args.arch}.spk"
    with tarfile.open(output, mode="w", format=tarfile.GNU_FORMAT) as tf:
        add_tree_tar(tf, pkg)

    with tarfile.open(output, mode="r:") as tf:
        names = set(tf.getnames())
        required = {
            "INFO", "package.tgz", "scripts/preinst", "scripts/postinst",
            "scripts/preuninst", "scripts/postuninst", "scripts/start-stop-status",
            "conf/privilege", "conf/resource", "PACKAGE_ICON.PNG", "PACKAGE_ICON_256.PNG",
        }
        missing = required - names
        if missing:
            raise RuntimeError(f"SPK missing required entries: {sorted(missing)}")
        outer_members = {member.name: member for member in tf.getmembers()}
        for name in ("scripts/preinst", "scripts/postinst", "scripts/preuninst",
                     "scripts/postuninst", "scripts/start-stop-status"):
            if not (outer_members[name].mode & 0o111):
                raise RuntimeError(f"{name} is not executable in SPK")
        info_text = tf.extractfile("INFO").read().decode("utf-8")
        if f'arch="{args.arch}"' not in info_text:
            raise RuntimeError("SPK INFO architecture mismatch")
        info_values = dict(line.split("=", 1) for line in info_text.splitlines() if "=" in line)
        required_info = ("package", "version", "arch", "os_min_ver", "extractsize",
                         "toolkit_version", "create_time", "checksum")
        missing_info = [key for key in required_info if key not in info_values]
        if missing_info:
            raise RuntimeError(f"SPK INFO missing fields: {missing_info}")
        if not info_values["extractsize"].strip('"').isdigit():
            raise RuntimeError("SPK INFO extractsize must be a KiB integer")
        if info_values.get("checksum", "").strip('"') != hashlib.md5(tf.extractfile("package.tgz").read()).hexdigest():
            raise RuntimeError("SPK package.tgz checksum mismatch")
        payload = tf.extractfile("package.tgz").read()
        with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as app:
            app_names = set(app.getnames())
            for name in (
                "imi-lan.sc", "bin/go2rtc", "bin/imi-gateway",
                "server/qr-login.js", "www/index.html",
            ):
                if name not in app_names:
                    raise RuntimeError(f"package.tgz missing {name}")
            app_members = {member.name: member for member in app.getmembers()}
            for name in ("bin/go2rtc", "bin/imi-gateway"):
                if not (app_members[name].mode & 0o111):
                    raise RuntimeError(f"{name} is not executable in package.tgz")
                head = app.extractfile(name).read(20)
                if struct.unpack_from("<H", head, 18)[0] != machine:
                    raise RuntimeError(f"{name} has the wrong ELF architecture")

    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    output.with_suffix(output.suffix + ".sha256").write_text(
        f"{digest}  {output.name}\n", encoding="utf-8")
    print(f"Built {output} ({output.stat().st_size / 1024 / 1024:.1f} MiB)")
    print(f"SHA256 {digest}")
    return output


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--arch", choices=sorted(TARGETS), required=True)
    parser.add_argument("--go", default=os.environ.get("GO", "go"))
    parser.add_argument("--version", default=None, help="override DSM package version (default: manifest version plus build number)")
    parser.add_argument("--build-number", default=os.environ.get("GITHUB_RUN_NUMBER", "1"), help="Synology package build suffix; defaults to GITHUB_RUN_NUMBER or 1")
    parser.add_argument("--app-version", default=None, help="IMI-LAN application version embedded in gateway; defaults to fpk/manifest")
    args = parser.parse_args()
    manifest_text = (ROOT / "fpk" / "manifest").read_text(encoding="utf-8")
    match = re.search(r"^version\s*=\s*(\S+)\s*$", manifest_text, flags=re.M)
    if not match:
        raise RuntimeError("fpk/manifest does not define a version")
    manifest_version = match.group(1)
    if not args.build_number.isdigit():
        raise RuntimeError("--build-number must contain digits only")
    args.version = args.version or f"{manifest_version}-{int(args.build_number):04d}"
    args.app_version = args.app_version or manifest_version
    if not re.fullmatch(re.escape(manifest_version) + r"-\d+", args.version):
        raise RuntimeError(f"DSM package version must be {manifest_version}-<build-number>")
    build(args)


if __name__ == "__main__":
    main()

# Keep the DSM package builder self-validating in CI.
