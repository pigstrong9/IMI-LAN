#!/usr/bin/env bash
# 为桌面端 vendor 编译打过 xiaomi 补丁的 go2rtc 引擎。
# 用法: scripts/ci/build-engine.sh <goos> <goarch> <output-path>
# 可选环境变量: GO2RTC_VERSION / GO2RTC_SHA256
set -euo pipefail

GOOS=${1:?usage: build-engine.sh <goos> <goarch> <output-path>}
GOARCH=${2:?usage: build-engine.sh <goos> <goarch> <output-path>}
OUT=${3:?usage: build-engine.sh <goos> <goarch> <output-path>}

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
VERSION=${GO2RTC_VERSION:-1.10.0}
SHA256=${GO2RTC_SHA256:-b4b3dad1c46df3e470e12a73d02a0bfab1b7e90a6000081c17960faa4fdf8fb0}

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

TGZ="$TMP/go2rtc-src.tar.gz"
curl -fsSL --retry 3 -o "$TGZ" \
  "https://github.com/AlexxIT/go2rtc/archive/refs/tags/v${VERSION}.tar.gz"
if command -v sha256sum >/dev/null 2>&1; then
  echo "$SHA256  $TGZ" | sha256sum -c -
else
  echo "$SHA256  $TGZ" | shasum -a 256 -c -
fi

mkdir -p "$TMP/src"
tar -xzf "$TGZ" -C "$TMP/src"
SRC="$TMP/src/go2rtc-${VERSION}"

# 与 fpk/build.py::PATCH_ORDER / PATCH_MARKERS 一一对应（顺序敏感：xiaomi-control 依赖
# xiaomi-login 引入的凭据结构）。新增补丁必须同步这里，CI preflight 有一致性门禁。
# 注意：不用关联数组（declare -A），macOS 自带 bash 3.2 不支持。
PATCH_ORDER=(
  xiaomi-login
  android-webrtc-net
  xiaomi-control
  credential-redaction
  decode-inplace
  h265-compat
  sd-playback
  timeline-cache
  timeline-cache2
  cloud-events
  ffmpeg-timeout
  miss-read-timeout
  api-concurrency
  webrtc-ipv4-default
  xiaomi-hk-region
)
patch_marker() {
  case "$1" in
    xiaomi-login)       echo 'func NewCloudWithCredentials(' ;;
    android-webrtc-net) echo 'type androidNet struct {' ;;
    xiaomi-control)     echo 'func sendStreamCommand(' ;;
    credential-redaction) echo 'func restoreRedactedConfig(' ;;
    decode-inplace)     echo 'func DecodeInPlace(' ;;
    h265-compat)        echo 'func applyH265Tuning(' ;;
    sd-playback)        echo 'func defaultLookupPlayback(' ;;
    timeline-cache)     echo 'type timelineStore struct {' ;;
    timeline-cache2)    echo 'filepath.Base(filepath.Dir(appRoot)) == "@appcenter"' ;;
    cloud-events)       echo 'func isSmartCameraURL(' ;;
    ffmpeg-timeout)     echo 'IMI-LAN ffmpeg-timeout:' ;;
    miss-read-timeout)  echo 'IMI-LAN miss-read-timeout:' ;;
    api-concurrency)    echo 'info := make(map[string]any, len(app.Info))' ;;
    webrtc-ipv4-default) echo 'os.Getenv("IMI_ALLOW_IPV6")' ;;
    xiaomi-hk-region)   echo 'IMI-LAN: 中国香港账号归属新加坡小米云' ;;
    *) echo '' ;;
  esac
}

for name in "${PATCH_ORDER[@]}"; do
  p="$ROOT/fpk/patches/$name.patch"
  [ -f "$p" ] || { echo "::error::缺少补丁 $p"; exit 1; }
  ( cd "$SRC" && git apply -p1 --whitespace=nowarn "$p" )
done

# 与 fpk/build.py::verify_patches 等价：git apply / patch 退出 0 不等于每个 hunk 都生效，
# 按源码标记再核一遍，避免编出「只打了一半补丁」的引擎。
for name in "${PATCH_ORDER[@]}"; do
  marker="$(patch_marker "$name")"
  if [ -z "$marker" ] || ! grep -RqF -- "$marker" "$SRC"; then
    echo "::error::$name.patch 未生效（源码缺少标记：$marker）"
    exit 1
  fi
done

# 相对路径输出，避免把 POSIX 绝对路径传给 Windows 的 go.exe
(
  cd "$SRC"
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" \
    go build -trimpath -ldflags "-s -w" -o engine-out .
)

mkdir -p "$(dirname "$OUT")"
cp "$SRC/engine-out" "$OUT"
