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

# 顺序固定：xiaomi-control 依赖 xiaomi-login 引入的凭据结构
(
  cd "$SRC"
  git apply -p1 --whitespace=nowarn "$ROOT/fpk/patches/xiaomi-login.patch"
  git apply -p1 --whitespace=nowarn "$ROOT/fpk/patches/xiaomi-control.patch"
  # 相对路径输出，避免把 POSIX 绝对路径传给 Windows 的 go.exe
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" \
    go build -trimpath -ldflags "-s -w" -o engine-out .
)

mkdir -p "$(dirname "$OUT")"
cp "$SRC/engine-out" "$OUT"

# 补丁没进去就直接失败，避免发出行为不一致的包
if ! grep -qa 'xiaomi-credentials' "$OUT"; then
  echo "::error::go2rtc 没有打上 fpk/patches/xiaomi-login.patch"
  exit 1
fi
if ! grep -qa 'api/xiaomi/command' "$OUT"; then
  echo "::error::go2rtc 没有打上 fpk/patches/xiaomi-control.patch"
  exit 1
fi
