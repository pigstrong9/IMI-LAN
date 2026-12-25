#!/usr/bin/env python3
"""Build the fnOS .fpk package for IMI-LAN.

Requirements:
  - Python 3.10+
  - Go toolchain (pass --go /path/to/go or set GO)
  - patch (from Git for Windows or the OS)

The script downloads a pinned go2rtc source tarball, applies
fpk/patches/xiaomi-login.patch, cross-compiles the Linux binaries, and
assembles a deterministic .fpk with explicit file modes.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import platform
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

GO2RTC_VERSION = "1.10.0"
GO2RTC_URL = f"https://github.com/AlexxIT/go2rtc/archive/refs/tags/v{GO2RTC_VERSION}.tar.gz"
GO2RTC_SHA256 = "b4b3dad1c46df3e470e12a73d02a0bfab1b7e90a6000081c17960faa4fdf8fb0"

# ffmpeg 固定日期 autobuild 的 LGPL 静态构建（录像封装与可选转码兜底）。
# 不得换成 GPL 构建；verify_ffmpeg() 会拒绝 --enable-gpl / --enable-nonfree。
FFMPEG_VERSION = "N-130365-g34cdb7c1ee"
FFMPEG_RELEASE = "autobuild-2026-12-20-12-53"
FFMPEG_BASE_URL = "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download"

# fnOS 支持的两种架构：platform 值对齐 fnpack/fnDepot 的 x86 / arm。
ARCHES = {
    "x86": {"goarch": "amd64", "elf_machine": 62, "ffmpeg": "linux64-lgpl",
            "ffmpeg_sha256": "b4841a740445c833dcf8ed5238f4d878feff220601c5be820ed10d3052415f8d"},
    "arm": {"goarch": "arm64", "elf_machine": 183, "ffmpeg": "linuxarm64-lgpl",
            "ffmpeg_sha256": "f705c01cf068043a9a624d700f9755878f62d2f7414390510a6b23412272651f"},
}

ROOT = Path(__file__).resolve().parent.parent
FPK = ROOT / "fpk"
BUILD = FPK / ".build"
DIST = FPK / "dist"
FIXED_MTIME = 1600000000
FNPACK_JSON = ROOT / "fnpack.json"


def info(msg: str) -> None:
    print(f"[build] {msg}", flush=True)


def die(msg: str) -> None:
    print(f"[build] ERROR: {msg}", file=sys.stderr, flush=True)
    raise SystemExit(1)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def download_source() -> Path:
    cache = BUILD / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / f"go2rtc-{GO2RTC_VERSION}.tar.gz"
    if not target.exists() or sha256_file(target) != GO2RTC_SHA256:
        info(f"downloading go2rtc {GO2RTC_VERSION}")
        tmp = target.with_suffix(".part")
        with urllib.request.urlopen(GO2RTC_URL, timeout=120) as res, tmp.open("wb") as f:
            shutil.copyfileobj(res, f)
        got = sha256_file(tmp)
        if got != GO2RTC_SHA256:
            tmp.unlink(missing_ok=True)
            die(f"go2rtc source sha256 mismatch: {got}")
        tmp.replace(target)
    return target


def extract_source(src_tar: Path) -> Path:
    dest = BUILD / f"go2rtc-{GO2RTC_VERSION}"
    if dest.exists():
        # Windows file watchers (and the IDE indexer) keep a handle on the old
        # tree; rmtree then fails with WinError 32. Move it aside first so a
        # fresh tree can be extracted, and best-effort clean stale trees.
        stale = dest.with_name(f"{dest.name}.stale-{os.getpid()}")
        i = 0
        while stale.exists():
            i += 1
            stale = dest.with_name(f"{dest.name}.stale-{os.getpid()}-{i}")
        try:
            dest.rename(stale)
        except OSError:
            shutil.rmtree(dest)
        for old in BUILD.glob(f"{dest.name}.stale-*"):
            shutil.rmtree(old, ignore_errors=True)
    dest.mkdir(parents=True)
    with tarfile.open(src_tar, "r:gz") as tf:
        members = []
        for m in tf.getmembers():
            parts = Path(m.name).parts
            if m.name.startswith("/") or ".." in parts:
                die(f"unsafe tar member: {m.name}")
            if m.issym() or m.islnk():
                die(f"unsafe tar member (link): {m.name}")
            members.append(m)
        try:
            tf.extractall(dest, members=members, filter="data")
        except TypeError:  # Python < 3.12
            tf.extractall(dest, members=members)
    roots = [p for p in dest.iterdir() if p.is_dir()]
    if len(roots) != 1:
        die(f"unexpected go2rtc archive layout: {roots}")
    return roots[0]


def download_ffmpeg(arch: str) -> Path:
    spec = ARCHES[arch]
    cache = BUILD / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    name = f"ffmpeg-{FFMPEG_VERSION}-{spec['ffmpeg']}.tar.xz"
    target = cache / name
    if not target.exists() or sha256_file(target) != spec["ffmpeg_sha256"]:
        url = f"{FFMPEG_BASE_URL}/{FFMPEG_RELEASE}/{name}"
        info(f"downloading ffmpeg {FFMPEG_VERSION} ({spec['ffmpeg']})")
        tmp = target.with_suffix(".part")
        with urllib.request.urlopen(url, timeout=300) as res, tmp.open("wb") as f:
            shutil.copyfileobj(res, f)
        got = sha256_file(tmp)
        if got != spec["ffmpeg_sha256"]:
            tmp.unlink(missing_ok=True)
            die(f"ffmpeg archive sha256 mismatch: {got}")
        tmp.replace(target)
    return target


def extract_ffmpeg(tar_path: Path, arch: str) -> tuple[Path, Path]:
    """从固定的 LGPL 归档中只取出 bin/ffmpeg 与 LICENSE.txt。"""
    dest = BUILD / f"ffmpeg-{FFMPEG_VERSION}-{ARCHES[arch]['ffmpeg']}"
    binary = dest / "ffmpeg"
    license_file = dest / "LICENSE.txt"
    if not (binary.is_file() and license_file.is_file()):
        shutil.rmtree(dest, ignore_errors=True)
        dest.mkdir(parents=True)
        wanted = {
            "bin/ffmpeg": binary,
            "LICENSE.txt": license_file,
        }
        found: set[str] = set()
        with tarfile.open(tar_path, "r:xz") as tf:
            for m in tf.getmembers():
                parts = Path(m.name).parts
                if m.name.startswith("/") or ".." in parts:
                    die(f"unsafe ffmpeg tar member: {m.name}")
                if m.issym() or m.islnk():
                    die(f"unsafe ffmpeg tar member (link): {m.name}")
                if not m.isfile():
                    continue
                for suffix, out in wanted.items():
                    if m.name.endswith("/" + suffix):
                        with tf.extractfile(m) as src, out.open("wb") as dst:
                            shutil.copyfileobj(src, dst)
                        found.add(suffix)
        missing = sorted(set(wanted) - found)
        if missing:
            die(f"ffmpeg archive missing: {missing}")
        binary.chmod(0o755)
    verify_ffmpeg(binary, arch)
    return binary, license_file


def verify_ffmpeg(path: Path, arch: str) -> None:
    """校验目标架构 ELF、非 GPL 配置；宿主架构匹配时实测所需格式/协议能力。"""
    want_machine = ARCHES[arch]["elf_machine"]
    if elf_machine(path) != want_machine:
        die(f"{path} is not {arch} ELF (machine={want_machine})")
    data = path.read_bytes()
    for banned in (b"--enable-gpl", b"--enable-nonfree"):
        if banned in data:
            die(f"refusing non-LGPL ffmpeg build ({banned.decode()}) in {path}")
    host_machine = {"x86_64": 62, "amd64": 62, "aarch64": 183, "arm64": 183}.get(
        platform.machine().lower())
    if not sys.platform.startswith("linux") or host_machine != want_machine:
        info(f"skip ffmpeg runtime verification for {arch} on "
             f"{sys.platform}/{platform.machine()} (ELF + license config check only)")
        return

    def run(*args: str) -> str:
        res = subprocess.run([str(path), "-hide_banner", *args],
                             capture_output=True, text=True, timeout=30)
        if res.returncode != 0:
            die(f"ffmpeg {' '.join(args)} failed: {res.stderr[-500:]}")
        return res.stdout + res.stderr

    ver = run("-version")
    first = ver.splitlines()[0] if ver.splitlines() else ""
    if "ffmpeg version" not in first.lower():
        die(f"unexpected ffmpeg -version output: {first!r}")
    if " rtsp" not in run("-demuxers"):
        die("bundled ffmpeg lacks rtsp demuxer")
    muxers = run("-muxers")
    for need in (" mp4", " segment"):
        if need not in muxers:
            die(f"bundled ffmpeg lacks muxer:{need.strip()}")
    if " tcp" not in run("-protocols"):
        die("bundled ffmpeg lacks tcp protocol")
    info(f"ffmpeg verification ok: {first}")


PATCH_ORDER = [
    "xiaomi-login.patch",      # 必须第一：认证与配置结构
    "android-webrtc-net.patch", # 保持原有顺序（webrtc，与本计划无重叠）
    "xiaomi-control.patch",    # Conn()/Sources()/SendCommand
    "credential-redaction.patch",
    "decode-inplace.patch",
    "h265-compat.patch",
    "sd-playback.patch",
    "timeline-cache.patch",
    "timeline-cache2.patch",
    "cloud-events.patch",
    # 放宽转码链路超时：ffmpeg 输入默认读超时 5s → 45s；RTSP 被动生产者 15s → 50s
    "ffmpeg-timeout.patch",
    # 放宽小米 miss 生产者读超时：10s → 40s（SD 回放保持 15s），避免 UDP 短暂停流就销毁重建
    "miss-read-timeout.patch",
    # 必须放最后：改 internal/api/api.go 的 /api 处理器，与其他补丁无重叠
    "api-concurrency.patch",
    # WebRTC 默认仅监听 IPv4（公网 IPv6 默认关闭），环境变量 IMI_ALLOW_IPV6 可开启
    "webrtc-ipv4-default.patch",
    # 中国香港账号归属新加坡小米云：引擎 GetBaseURL 与云端事件域名把 hk 归一到 sg
    "xiaomi-hk-region.patch",
]


def patch_files() -> list[Path]:
    """严格按 PATCH_ORDER 返回补丁；未列入或缺失的补丁都直接失败，防止顺序静默漂移。"""
    files = {p.name: p for p in (FPK / "patches").glob("*.patch")}
    unknown = sorted(set(files) - set(PATCH_ORDER))
    if unknown:
        die(f"fpk/patches 存在未列入 PATCH_ORDER 的补丁：{unknown}")
    missing = [name for name in PATCH_ORDER if name not in files]
    if missing:
        die(f"PATCH_ORDER 列出的补丁不存在：{missing}")
    return [files[name] for name in PATCH_ORDER]


# Marker strings that must exist in the prepared tree after each patch is
# applied. GNU patch exits 0 after skipping hunks in some cases (and git apply
# outside a real repo silently skips ignored paths), so exit codes alone are
# not proof that the engine is patched.
PATCH_MARKERS: dict[str, tuple[str, ...]] = {
    "xiaomi-login.patch": ("func NewCloudWithCredentials(",),
    "android-webrtc-net.patch": ("type androidNet struct {",),
    "xiaomi-control.patch": ("func sendStreamCommand(",),
    "credential-redaction.patch": ("func restoreRedactedConfig(",),
    "decode-inplace.patch": ("func DecodeInPlace(",),
    "h265-compat.patch": ("func applyH265Tuning(",),
    "sd-playback.patch": ("func defaultLookupPlayback(",),
    "timeline-cache.patch": ("type timelineStore struct {",),
    "timeline-cache2.patch": ('filepath.Base(filepath.Dir(appRoot)) == "@appcenter"',),
    "cloud-events.patch": ("func isSmartCameraURL(",),
    "ffmpeg-timeout.patch": ("IMI-LAN ffmpeg-timeout:", '"timeout": "45"'),
    "miss-read-timeout.patch": ("IMI-LAN miss-read-timeout:", "timeout := 40 * time.Second"),
    "api-concurrency.patch": ("info := make(map[string]any, len(app.Info))",),
    "webrtc-ipv4-default.patch": ('os.Getenv("IMI_ALLOW_IPV6")',),
    "xiaomi-hk-region.patch": ('IMI-LAN: 中国香港账号归属新加坡小米云',),
}


def find_patch_exe() -> str:
    exe = shutil.which("patch")
    if exe:
        return exe
    roots = [Path(r"C:/Program Files/Git"), Path(r"C:/Program Files (x86)/Git")]
    git = shutil.which("git")
    if git:
        roots.insert(0, Path(git).resolve().parent.parent)
    for root in roots:
        cand = root / "usr" / "bin" / ("patch.exe" if os.name == "nt" else "patch")
        if cand.is_file():
            return str(cand)
    die("patch executable not found; install Git for Windows (usr/bin/patch) "
        "or add GNU patch to PATH")


def verify_patches(src_dir: Path) -> None:
    blob = "\n".join(
        p.read_text(encoding="utf-8", errors="replace")
        for p in src_dir.rglob("*.go")
    )
    for patch_file in patch_files():
        text = patch_file.read_text(encoding="utf-8", errors="replace")
        for line in text.splitlines():
            if line.startswith("+++ b/"):
                rel = line[6:].strip()
                if not (src_dir / rel).is_file():
                    die(f"{patch_file.name} did not create {rel} (patch skipped?)")
        for marker in PATCH_MARKERS.get(patch_file.name, ()):
            if marker not in blob:
                die(f"{patch_file.name} did not apply: marker {marker!r} missing")


def apply_patch(src_dir: Path) -> None:
    files = patch_files()
    if not files:
        die(f"no patch found in {FPK / 'patches'}")
    patch_exe = find_patch_exe()
    env = os.environ.copy()
    env.setdefault("LC_ALL", "C")
    for patch_file in files:
        info(f"applying {patch_file.name} with {patch_exe}")
        res = subprocess.run(
            [patch_exe, "-p1", "--forward", "--batch", "-i", str(patch_file)],
            cwd=src_dir, env=env, capture_output=True, text=True)
        if res.returncode != 0:
            print(res.stdout, res.stderr, file=sys.stderr)
            die(f"could not apply {patch_file}")
    verify_patches(src_dir)
    info("patch verification ok")


def go_env(goos: str = "linux", goarch: str = "amd64") -> dict[str, str]:
    env = os.environ.copy()
    env.update({
        "GOOS": goos,
        "GOARCH": goarch,
        "CGO_ENABLED": "0",
        "GO111MODULE": "on",
        # go2rtc 的 go.mod 要求 go 1.26（1.10.0 起仍是 1.26），写死 local 会直接拒绝编译。
        # auto 让它按各自的 go.mod 选工具链：网关自己只要 1.21，不受影响。
        "GOTOOLCHAIN": os.environ.get("GOTOOLCHAIN", "auto"),
        "GOCACHE": str(BUILD / "gocache"),
        "GOMODCACHE": str(BUILD / "gomodcache"),
    })
    env.setdefault("GOPROXY", "https://goproxy.cn,direct")
    return env


def build_go(go: str, cwd: Path, out: Path,
             goos: str = "linux", goarch: str = "amd64",
             ldflags: str = "-s -w") -> None:
    info(f"building {out.name} ({goos}/{goarch})")
    cmd = [go, "build", "-trimpath", "-ldflags", ldflags, "-o", str(out), "."]
    res = subprocess.run(cmd, cwd=cwd, env=go_env(goos, goarch))
    if res.returncode != 0:
        die(f"go build failed in {cwd}")


def copy_tree(src: Path, dst: Path) -> None:
    for p in src.rglob("*"):
        if p.name == ".DS_Store":
            continue
        rel = p.relative_to(src)
        target = dst / rel
        if p.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, target)


def stage_app(engine: Path, gateway: Path, ffmpeg: Path | None,
              ffmpeg_license: Path | None = None) -> Path:
    stage = BUILD / "stage"
    if stage.exists():
        shutil.rmtree(stage)
    app = stage / "app"
    (app / "server").mkdir(parents=True)
    (app / "www").mkdir(parents=True)

    copy_tree(ROOT / "web", app / "www")
    copy_tree(FPK / "app" / "ui", app / "ui")
    shutil.copy2(ROOT / "qr-login.js", app / "server" / "qr-login.js")
    shutil.copy2(engine, app / "server" / "go2rtc")
    shutil.copy2(gateway, app / "server" / "imi-gateway")

    if ffmpeg is not None:
        (app / "bin").mkdir()
        shutil.copy2(ffmpeg, app / "bin" / "ffmpeg")
        if ffmpeg_license is not None:
            shutil.copy2(ffmpeg_license, app / "bin" / "ffmpeg.LICENSE.txt")
        info(f"bundled ffmpeg: {ffmpeg}")
    return app


def mode_for(rel: str) -> int:
    if rel in ("server/go2rtc", "server/imi-gateway", "bin/ffmpeg"):
        return 0o755
    return 0o644


def add_path(tf: tarfile.TarFile, base: Path, arc: str, mode: int,
             data: bytes | None = None, mtime: int = FIXED_MTIME) -> None:
    ti = tarfile.TarInfo(arc)
    ti.mode = mode
    ti.uid = ti.gid = 0
    ti.uname = ti.gname = ""
    ti.mtime = mtime
    if data is not None:
        ti.size = len(data)
        tf.addfile(ti, io.BytesIO(data))
        return
    src = base / arc
    if src.is_dir():
        ti.type = tarfile.DIRTYPE
        ti.size = 0
        tf.addfile(ti)
    else:
        with src.open("rb") as f:
            ti.size = src.stat().st_size
            tf.addfile(ti, f)


def write_tgz(out: Path, entries: list[tuple[str, Path, bytes | None, int]]) -> None:
    with out.open("wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tf:
            for arc, base, data, mode in entries:
                add_path(tf, base, arc, mode, data)


def app_tgz(app: Path) -> bytes:
    entries: list[tuple[str, Path, bytes | None, int]] = []
    for dirpath, dirnames, filenames in os.walk(app):
        dirnames.sort()
        filenames.sort()
        d = Path(dirpath)
        rel_dir = d.relative_to(app).as_posix()
        if rel_dir != ".":
            entries.append((rel_dir, app, None, 0o755))
        for name in filenames:
            rel = (d / name).relative_to(app).as_posix()
            entries.append((rel, app, None, mode_for(rel)))
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tf:
            for arc, base, data, mode in entries:
                add_path(tf, base, arc, mode, data)
    return buf.getvalue()


def changelog_for_version(version: str) -> str:
    """Read this version's changelog from fnpack.json (single source of truth).

    fnOS App Center reads `changelog` from the FPK's internal manifest, NOT
    from fnpack.json. Inject it at build time so every package carries it.
    Local debug builds may pass an arbitrary --version; fall back to the
    newest version's changelog in that case rather than shipping an empty one.
    """
    try:
        data = json.loads(FNPACK_JSON.read_text(encoding="utf-8"))
    except Exception as exc:
        die(f"cannot parse fnpack.json: {exc}")
    app = next(iter(data["apps"].values()))
    releases = app.get("releases", {})
    rel = releases.get(version)
    if not rel or not rel.get("changelog"):
        if releases:
            newest = next(reversed(releases))
            info(f"warning: no changelog for {version}, "
                 f"falling back to {newest}")
            rel = releases[newest]
        else:
            die("fnpack.json has no releases with changelog")
    raw = str(rel["changelog"])
    # manifest is a single-line `key = value` format: flatten and strip
    # characters whose parsing behaviour is undefined (fnpack wraps values
    # containing backticks in triple quotes; double quotes are untested).
    raw = raw.replace("`", "").replace('"', "")
    value = re.sub(r"\s+", " ", raw).strip()
    if not value:
        die("changelog is empty after cleanup")
    return value


def manifest_text(version: str, checksum: str, changelog: str, arch: str) -> bytes:
    text = (FPK / "manifest").read_text(encoding="utf-8")
    text = re.sub(r"^version\s*=.*$", f"version               = {version}",
                  text, count=1, flags=re.M)
    text = re.sub(r"^platform\s*=.*$", f"platform              = {arch}",
                  text, count=1, flags=re.M)
    if re.search(r"^checksum\s*=.*$", text, flags=re.M):
        text = re.sub(r"^checksum\s*=.*$", f"checksum              = {checksum}",
                      text, count=1, flags=re.M)
    else:
        text = text.rstrip("\n") + f"\nchecksum              = {checksum}\n"
    if re.search(r"^changelog\s*=.*$", text, flags=re.M):
        # changelog 可含字面 `\n`（fnOS App Center 用它表达换行，见 fnpack/manifest
        # 规范：changelog 为单行 INI 值、换行用转义而非真实换行）。re.sub 的替换串
        # 会把 `\n` 解释成真实换行，破坏该约定；用 callable 替换值原样写入。
        text = re.sub(r"^changelog\s*=.*$",
                      lambda _m: f"changelog             = {changelog}",
                      text, count=1, flags=re.M)
    else:
        text = text.rstrip("\n") + f"\nchangelog             = {changelog}\n"
    return text.encode("utf-8")


def outer_entries(version: str, payload: bytes,
                  changelog: str, arch: str) -> list[tuple[str, Path, bytes | None, int]]:
    entries: list[tuple[str, Path, bytes | None, int]] = []
    checksum = hashlib.md5(payload).hexdigest()
    entries.append(("manifest", FPK,
                    manifest_text(version, checksum, changelog, arch), 0o644))
    entries.append(("app.tgz", FPK, payload, 0o644))

    for sub, mode in (("cmd", 0o755), ("config", 0o644), ("wizard", 0o644)):
        d = FPK / sub
        for p in sorted(d.rglob("*")):
            rel = p.relative_to(FPK).as_posix()
            if p.is_dir():
                entries.append((rel, FPK, None, 0o755))
            else:
                entries.append((rel, FPK, None, mode))

    for name in ("ICON.PNG", "ICON_256.PNG", "imi-lan.sc"):
        entries.append((name, FPK, None, 0o644))
    return entries


def elf_machine(path: Path) -> int:
    with path.open("rb") as f:
        head = f.read(20)
    if len(head) < 20 or head[:4] != b"\x7fELF":
        die(f"{path} is not an ELF file")
    if head[4] != 2 or head[5] != 1:
        die(f"{path} is not a 64-bit little-endian ELF")
    return struct.unpack_from("<H", head, 18)[0]


def verify(fpk_path: Path, version: str, changelog: str,
           expect_ffmpeg: bool = True, arch: str = "x86") -> None:
    info("verifying package")
    want_machine = ARCHES[arch]["elf_machine"]
    with tarfile.open(fpk_path, "r:gz") as tf:
        names = set(tf.getnames())
        for need in ("manifest", "app.tgz", "cmd/main", "config/privilege",
                     "config/resource", "ICON.PNG", "ICON_256.PNG",
                     "wizard/install", "imi-lan.sc"):
            if need not in names:
                die(f"missing {need} in fpk")
        manifest = tf.extractfile("manifest").read().decode("utf-8")
        if f"version               = {version}" not in manifest:
            die("manifest version mismatch")
        if f"platform              = {arch}" not in manifest:
            die(f"manifest platform mismatch (want {arch})")
        m = re.search(r"^changelog\s*=\s*(.*?)\s*$", manifest, flags=re.M)
        if not m or m.group(1) != changelog:
            die("manifest changelog missing or mismatch "
                "(App Center 更新说明 would be empty)")
        payload = tf.extractfile("app.tgz").read()
        m = re.search(r"^checksum\s*=\s*([0-9a-f]{32})\s*$", manifest, flags=re.M)
        if not m or m.group(1) != hashlib.md5(payload).hexdigest():
            die("app.tgz checksum mismatch")

    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as tf:
        names = set(tf.getnames())
        need_bins = ("server/go2rtc", "server/imi-gateway", "server/qr-login.js",
                     "www/index.html", "www/app.js", "ui/config")
        if expect_ffmpeg:
            need_bins = need_bins + ("bin/ffmpeg",)
        for need in need_bins:
            if need not in names:
                die(f"missing {need} in app.tgz")
        for p in tf.getmembers():
            if p.name in ("server/go2rtc", "server/imi-gateway", "bin/ffmpeg"):
                if elf_machine_from_member(tf, p) != want_machine:
                    die(f"{p.name} is not {arch} ELF (machine={want_machine})")
    info("verification ok")


def elf_machine_from_member(tf: tarfile.TarFile, member: tarfile.TarInfo) -> int:
    f = tf.extractfile(member)
    head = f.read(20)
    if head[:4] != b"\x7fELF":
        die(f"{member.name} is not ELF")
    return struct.unpack_from("<H", head, 18)[0]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--go", default=os.environ.get("GO", "go"),
                    help="Go executable (default: $GO or go in PATH)")
    ap.add_argument("--version", default=None, help="override manifest version")
    ap.add_argument("--arch", choices=sorted(ARCHES), default="x86",
                    help="fnOS architecture: x86 (amd64, default) or arm (arm64)")
    ap.add_argument("--ffmpeg", default=None,
                    help="override Linux ffmpeg binary to bundle (default: pinned LGPL build)")
    ap.add_argument("--no-ffmpeg", action="store_true",
                    help="debug only: do not bundle ffmpeg (recording disabled)")
    ap.add_argument("--prepare-only", action="store_true",
                    help="only download/extract/apply patches, then exit (for go test)")
    ap.add_argument("--reuse-source", action="store_true",
                    help="skip extract/patch and compile the already prepared source tree")
    args = ap.parse_args()

    if args.no_ffmpeg and args.ffmpeg:
        die("--ffmpeg and --no-ffmpeg are mutually exclusive")

    go = shutil.which(args.go) if not Path(args.go).is_file() else args.go
    if not go:
        die("Go not found; pass --go /path/to/go or set GO")
    info(f"using Go: {go}")

    arch = args.arch
    spec = ARCHES[arch]
    text = (FPK / "manifest").read_text(encoding="utf-8")
    version = args.version or re.search(r"^version\s*=\s*(\S+)", text, flags=re.M).group(1)
    BUILD.mkdir(parents=True, exist_ok=True)
    DIST.mkdir(parents=True, exist_ok=True)

    if args.reuse_source:
        src = BUILD / f"go2rtc-{GO2RTC_VERSION}" / f"go2rtc-{GO2RTC_VERSION}"
        if not src.is_dir():
            die(f"prepared source not found: {src} (run --prepare-only first)")
        verify_patches(src)
        info(f"reusing {src}")
    else:
        # --reuse-source doesn't need the tarball at all (useful offline).
        src_tar = download_source()
        src = extract_source(src_tar)
        apply_patch(src)
    if args.prepare_only:
        info(f"prepared {src}")
        return

    # x86 保留旧的 fpk/.build/bin 路径（历史热部署脚本依赖），arm 放独立子目录
    bin_dir = BUILD / "bin" if arch == "x86" else BUILD / "bin" / arch
    bin_dir.mkdir(parents=True, exist_ok=True)
    engine = bin_dir / "go2rtc"
    gateway = bin_dir / "imi-gateway"
    build_go(go, src, engine, goarch=spec["goarch"])
    # 网关自报版本：/__imi/health 的 version 字段，前端据此比对更新
    build_go(go, FPK / "gateway", gateway, goarch=spec["goarch"],
             ldflags=f"-s -w -X main.version={version}")

    if elf_machine(engine) != spec["elf_machine"] or elf_machine(gateway) != spec["elf_machine"]:
        die(f"compiled binary is not {arch} ELF (machine={spec['elf_machine']})")

    ffmpeg: Path | None = None
    ffmpeg_license: Path | None = None
    if not args.no_ffmpeg:
        if args.ffmpeg:
            ffmpeg = Path(args.ffmpeg).resolve()
            if not ffmpeg.is_file():
                die(f"ffmpeg not found: {ffmpeg}")
            verify_ffmpeg(ffmpeg, arch)
        else:
            ffmpeg, ffmpeg_license = extract_ffmpeg(download_ffmpeg(arch), arch)
    else:
        info("warning: --no-ffmpeg set; package will not include recording ffmpeg")

    changelog = changelog_for_version(version)
    info(f"changelog ({len(changelog)} chars): {changelog[:60]}...")
    app = stage_app(engine, gateway, ffmpeg, ffmpeg_license)
    payload = app_tgz(app)
    entries = outer_entries(version, payload, changelog, arch)

    out = DIST / f"imi-lan_{version}_{arch}.fpk"
    write_tgz(out, entries)
    digest = sha256_file(out)
    (out.with_suffix(out.suffix + ".sha256")).write_text(
        f"{digest}  {out.name}\n", encoding="utf-8")
    verify(out, version, changelog, expect_ffmpeg=not args.no_ffmpeg, arch=arch)
    info(f"built {out} ({out.stat().st_size / 1024 / 1024:.1f} MB)")
    info(f"sha256 {digest}")


if __name__ == "__main__":
    main()
