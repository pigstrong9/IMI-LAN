# CamDeck P0 引擎加固 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 go2rtc v1.10.0 上完成凭据脱敏、H.265 单 NALU 开关、MISS 零分配解密三项 P0 改动，并建立可重复的引擎测试流程。

**Architecture:** 每个改动一个独立补丁，按 `PATCH_ORDER` 顺序应用到固定版本 go2rtc 源码；测试写在补丁内，`fpk/build.py --prepare-only` 负责下载/解压/打补丁，之后直接用 Go 测试。

**Tech Stack:** Go 1.26（`.tmp-debug/go-portable/go/bin/go.exe`）、go2rtc v1.10.0、Python 3.12（`fpk/build.py`）、Git Bash（Windows）。

**Spec:** `docs/design/camdeck-port/01-engine-p0-hardening.md`

## Global Constraints

- 引擎基线固定为 go2rtc **v1.10.0**，不得升级。
- `xiaomi-login.patch` 必须第一个应用；其后顺序由下方 `PATCH_ORDER` 固定。
- 不把任何真实 token / ssecurity / serviceToken 写入仓库、测试或日志。
- 所有 Go 测试在 `fpk/.build/go2rtc-1.10.0` 目录执行。
- 提交消息使用现有风格：`feat(engine): ...` / `fix(engine): ...` / `chore(engine): ...`。
- 改动引擎后 native 必须重编；本计划只做 x86 fpk 编译验证，APK native 在发版门禁时重编。
- **路径说明**：`--prepare-only` 的实际源码根是 `fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0`（tarball 内还有一层同名目录）。`cd`/`ls`/`git -C`/`go test` 用这个路径；`rm -rf fpk/.build/go2rtc-1.10.0` 仍删外层缓存目录。
- **Windows 说明**：`os.Chmod(0600)` 在 Windows 语义不同，`TestWriteConfigFile0600TightensExisting0644` 在 Windows `t.Skip`，由 Linux CI 验证权限。

## File Structure

- Modify: `fpk/build.py` — 显式补丁顺序、`--prepare-only`
- Create: `fpk/patches/credential-redaction.patch` — 配置脱敏 + `WriteConfigFile0600` + 测试
- Create: `fpk/patches/h265-compat.patch` — `DefaultSkipAggregation` + 配置开关 + 测试
- Create: `fpk/patches/decode-inplace.patch` — `DecodeInPlace` + 调用点 + 测试

---

### Task 0: 引擎准备/测试脚手架

**Files:**
- Modify: `fpk/build.py:97-105`（`patch_files`）
- Modify: `fpk/build.py:329-350`（argparse 与 main 早退）

**Interfaces:**
- Produces: `python fpk/build.py --prepare-only`，把补丁应用到 `fpk/.build/go2rtc-1.10.0` 后退出。
- Produces: `PATCH_ORDER` 常量，后续任务按名字把补丁加入顺序。

- [x] **Step 1: 用显式顺序替换文件名排序**

> 注：以下为 Task 0 实施时点的快照（9 项，已含 `wan-p2p-relay.patch`）。当前 `fpk/build.py::PATCH_ORDER` 已扩展为 11 项，新增 `timeline-cache.patch`、`timeline-cache2.patch`（SD 回放缓存）两项；实际顺序以 `fpk/build.py` 为准。

```python
PATCH_ORDER = [
    "xiaomi-login.patch",
    "android-webrtc-net.patch",
    "xiaomi-control.patch",
    "credential-redaction.patch",
    "decode-inplace.patch",
    "h265-compat.patch",
    "sd-playback.patch",
    "cloud-events.patch",
    "wan-p2p-relay.patch",
]

def patch_files() -> list[Path]:
    files = {p.name: p for p in (FPK / "patches").glob("*.patch")}
    ordered = [files.pop(name) for name in PATCH_ORDER if name in files]
    ordered.extend(sorted(files.values(), key=lambda p: p.name))
    return ordered
```

- [x] **Step 2: 增加 `--prepare-only`**

```python
    ap.add_argument("--prepare-only", action="store_true",
                    help="only download/extract/apply patches, then exit (for go test)")
    args = ap.parse_args()

    # 原有 go/manifest 检查保持不变
    go = shutil.which(args.go) if not Path(args.go).is_file() else args.go
    if not go:
        die("Go not found; pass --go /path/to/go or set GO")
    text = (FPK / "manifest").read_text(encoding="utf-8")
    version = args.version or re.search(r"^version\s*=\s*(\S+)", text, flags=re.M).group(1)
    BUILD.mkdir(parents=True, exist_ok=True)
    DIST.mkdir(parents=True, exist_ok=True)

    src_tar = download_source()
    src = extract_source(src_tar)
    apply_patch(src)
    if args.prepare_only:
        info(f"prepared {src}")
        return
```

- [x] **Step 3: 运行准备并验证**

Run:

```bash
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
ls fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0/internal/api/config.go
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 && ../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/h265 ./pkg/xiaomi/crypto
```

Expected: 目录存在；上游测试 PASS。

- [x] **Step 4: Commit**

```bash
git add fpk/build.py
git commit -m "chore(engine): add explicit patch order and prepare-only mode"
```

---

### Task 1: 配置接口凭据脱敏

**Files:**
- Create: `fpk/patches/credential-redaction.patch`
- Patch touches: `internal/api/config.go`, `internal/app/config.go`, new `internal/api/config_redact_test.go`

**Interfaces:**
- Produces: `app.WriteConfigFile0600(path string, data []byte) error`
- Produces: `redactConfig(data []byte) []byte`、`restoreRedactedConfig(existingPath string, incoming []byte) []byte`（package `api`，测试可见）

- [x] **Step 1: 准备源码并建立 patch 基线**

```bash
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 init -q
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 add -A
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 commit -qm base
```

- [x] **Step 2: 先写失败测试**

创建 `internal/api/config_redact_test.go`：

```go
package api

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/AlexxIT/go2rtc/internal/app"
)

const redacted = "***REDACTED***"

func writeCfg(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "go2rtc.yaml")
	if err := os.WriteFile(path, []byte(body), 0644); err != nil {
		t.Fatal(err)
	}
	old := app.ConfigPath
	app.ConfigPath = path
	t.Cleanup(func() { app.ConfigPath = old })
	return path
}

func TestConfigGETRedactsBothSections(t *testing.T) {
	writeCfg(t, "xiaomi:\n  u1: pass-secret\nxiaomi-credentials:\n  u1:\n    serviceToken: svc-secret\n    ssecurity: c3NlY3JldA==\nstreams:\n")
	rec := httptest.NewRecorder()
	configHandler(rec, httptest.NewRequest("GET", "/api/config", nil))
	body := rec.Body.String()
	for _, secret := range []string{"pass-secret", "svc-secret", "c3NlY3JldA=="} {
		if strings.Contains(body, secret) {
			t.Fatalf("leaked %q in %s", secret, body)
		}
	}
	if strings.Count(body, redacted) != 3 {
		t.Fatalf("want 3 redactions, got %s", body)
	}
}

func TestConfigPOSTRestoresSecrets(t *testing.T) {
	path := writeCfg(t, "xiaomi:\n  u1: pass-secret\nxiaomi-credentials:\n  u1:\n    serviceToken: svc-secret\n    ssecurity: c3NlY3JldA==\nstreams:\n")
	rec := httptest.NewRecorder()
	configHandler(rec, httptest.NewRequest("GET", "/api/config", nil))

	post := httptest.NewRequest("POST", "/api/config", strings.NewReader(rec.Body.String()))
	post.Header.Set("Content-Type", "application/yaml")
	rec2 := httptest.NewRecorder()
	configHandler(rec2, post)

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"pass-secret", "svc-secret", "c3NlY3JldA=="} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("lost %q: %s", want, data)
		}
	}
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0600 {
		t.Fatalf("mode = %o, want 0600", info.Mode().Perm())
	}
}

func TestWriteConfigFile0600TightensExisting0644(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cfg.yaml")
	if err := os.WriteFile(path, []byte("old"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := app.WriteConfigFile0600(path, []byte("new")); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0600 {
		t.Fatalf("mode = %o", info.Mode().Perm())
	}
}
```

- [x] **Step 3: 运行测试确认失败**

Run:

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/api -run 'TestConfig|TestWriteConfig' -v
```

Expected: FAIL（`app.WriteConfigFile0600` / `redactConfig` 未定义）。

- [x] **Step 4: 实现脱敏与写盘**

按 `docs/design/camdeck-port/01-engine-p0-hardening.md` §3.1 实现：

- `internal/app/config.go` 新增 `WriteConfigFile0600`（CamDeck patch `:247-275`）。
- `internal/api/config.go`：
  - GET 调 `redactConfig(data)`；
  - POST/PATCH 在 merge/validate 之后调 `restoreRedactedConfig(app.ConfigPath, data)`；
  - 写盘改用 `app.WriteConfigFile0600`。

- [x] **Step 5: 运行测试确认通过**

Run:

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/api -run 'TestConfig|TestWriteConfig' -v
```

Expected: PASS。

- [x] **Step 6: 生成补丁并验证可重复应用**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git add -N internal/api/config_redact_test.go
git diff > ../../../patches/credential-redaction.patch
cd ../../../..
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/api -run 'TestConfig|TestWriteConfig' -v
```

Expected: 新补丁被 `PATCH_ORDER` 应用，测试 PASS。

- [x] **Step 7: Commit**

```bash
git add fpk/patches/credential-redaction.patch
git commit -m "feat(engine): redact xiaomi credentials from config API"
```

---

### Task 2: H.265 单 NALU 开关

**Files:**
- Create: `fpk/patches/h265-compat.patch`
- Patch touches: `pkg/h265/rtp.go`, `internal/xiaomi/xiaomi.go`, new `pkg/h265/skip_aggregation_test.go`, new `internal/xiaomi/h265_test.go`
- Modify: `go2rtc.yaml.example`（新增 `h265.skip_aggregation` 说明）

**Interfaces:**
- Produces: `h265.DefaultSkipAggregation bool`
- Produces: YAML `h265.skip_aggregation` 与 env `IMI_H265_SKIP_AGG=1`

- [x] **Step 1: 准备源码（已含 redaction）并建立基线**

```bash
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 init -q
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 add -A
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 commit -qm base
```

- [x] **Step 2: 先写失败测试**

创建 `pkg/h265/skip_aggregation_test.go`：

```go
package h265

import (
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/stretchr/testify/require"
)

func TestPayloaderSkipAggregation(t *testing.T) {
	vps := []byte{byte(NALUTypeVPS << 1), 1, 0xAA}
	sps := []byte{byte(NALUTypeSPS << 1), 1, 0xBB}
	avcc := h264.JoinNALU(vps, sps)

	normal := (&Payloader{}).Payload(1200, avcc)
	require.Len(t, normal, 1)
	require.Equal(t, byte(h265NaluAggregationPacketType<<1), normal[0][0])

	skip := (&Payloader{SkipAggregation: true}).Payload(1200, avcc)
	require.Len(t, skip, 2)
	require.Equal(t, byte(NALUTypeVPS<<1), skip[0][0])
	require.Equal(t, byte(NALUTypeSPS<<1), skip[1][0])
}
```

- [x] **Step 3: 运行测试确认失败**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/h265 -run TestPayloaderSkipAggregation -v
```

Expected: FAIL（`SkipAggregation` 行为未生效或断言不满足）。

- [x] **Step 4: 实现开关**

- `pkg/h265/rtp.go` 增加 `DefaultSkipAggregation` 并用于 `Payloader`。
- `internal/xiaomi/xiaomi.go::Init()` 读取 `h265.skip_aggregation` + env，覆盖 `DefaultSkipAggregation`（见设计 §3.2.2）。
- `go2rtc.yaml.example` 增加 `h265.skip_aggregation: false` 注释块。

- [x] **Step 5: 运行测试确认通过**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/h265 -v
```

Expected: PASS。

- [x] **Step 6: 生成补丁并验证**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git add -N pkg/h265/skip_aggregation_test.go
git diff > ../../../patches/h265-compat.patch
cd ../../../..
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/h265 -v
```

- [x] **Step 7: Commit**

```bash
git add fpk/patches/h265-compat.patch
git commit -m "feat(engine): add opt-in h265 single NALU payloading"
```

---

### Task 3: MISS 零分配解密

**Files:**
- Create: `fpk/patches/decode-inplace.patch`
- Patch touches: `pkg/xiaomi/crypto/crypto.go`, `pkg/xiaomi/miss/client.go`, new `pkg/xiaomi/crypto/crypto_test.go`

**Interfaces:**
- Produces: `crypto.DecodeInPlace(src, key32 []byte) ([]byte, error)`

- [x] **Step 1: 准备源码并建立基线**

```bash
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 init -q
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 add -A
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 commit -qm base
```

- [x] **Step 2: 先写失败测试**

创建 `pkg/xiaomi/crypto/crypto_test.go`（若已存在则追加）：

```go
package crypto

import (
	"bytes"
	"testing"
)

func TestDecodeInPlaceRoundTrip(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	plain := []byte("miss-payload")
	enc, err := Encode(plain, key)
	if err != nil {
		t.Fatal(err)
	}
	origNonce := append([]byte(nil), enc[:8]...)
	got, err := DecodeInPlace(enc, key)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, plain) {
		t.Fatalf("got %q want %q", got, plain)
	}
	if !bytes.Equal(enc[:8], origNonce) {
		t.Fatal("nonce prefix was modified")
	}
	if _, err := DecodeInPlace([]byte{1, 2, 3}, key); err == nil {
		t.Fatal("short payload should fail")
	}
}
```

- [x] **Step 3: 运行测试确认失败**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/crypto -run TestDecodeInPlace -v
```

Expected: FAIL（函数未定义）。

- [x] **Step 4: 实现 `DecodeInPlace` 并替换调用点**

按设计 §3.3 实现；`ReadPacket` 改调 `crypto.DecodeInPlace`。

- [x] **Step 5: 运行测试确认通过**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/crypto ./pkg/xiaomi/miss -v
```

Expected: PASS。

- [x] **Step 6: 生成补丁并验证**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git add -N pkg/xiaomi/crypto/crypto_test.go
git diff > ../../../patches/decode-inplace.patch
cd ../../../..
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/crypto ./pkg/xiaomi/miss
```

- [x] **Step 7: Commit**

```bash
git add fpk/patches/decode-inplace.patch
git commit -m "perf(engine): decrypt MISS payloads in place"
```

---

### Task 4: 全量编译与直播回归门禁

**Files:**
- No new files; uses the three patches.

- [x] **Step 1: 全量 Go 测试**

```bash
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./...
```

Expected: PASS。

- [x] **Step 2: fpk 编译**

```bash
cd /d/workspace/imi-lan
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe
```

Expected: `fpk/dist/imi-lan_<版本>_x86.fpk` 生成。

- [x] **Step 3: 真机直播回归**

用一台 H.264、一台 H.265 摄像头分别验证：

- 桌面版（Electron）直播 5 分钟；
- 手机 APK 直播 5 分钟（APK 仍用旧 native 时，只验证默认关闭行为；`h265.skip_aggregation` 的收益需要重编 native 后再测）；
- `GET /api/config` 看不到 token；改画质、删流后 `xiaomi-credentials` 仍在。

- [x] **Step 4: Commit（如有测试/文档微调）**

```bash
git add docs/design/camdeck-port/01-engine-p0-hardening.md fpk/patches/*.patch fpk/build.py
git commit -m "test(engine): verify P0 hardening on live streams"
```

---

## 实施结果（2026-12-07）

提交：`caa8303`（引擎 P0）、`1fad4f0`（gateway PWA）、`592506d`（web 播放器）。

- 三个补丁在干净 1.10.0 源码上可重复应用；`--prepare-only` + 全量 Go 测试通过。
- 线上 fpk 已整包热部署到目标 NAS（地址见仓库外 `fnos.local.md`）：`GET /api/config` 未登录返回 401，登录后脱敏字段 5 处；引擎版本 1.10.0。
- gateway 放行 `manifest.json`/图标后，PWA 静态请求全部 200。
- 真机直播发现并修复了前端黑屏的两个独立问题：
  1. Edge MSE 不支持 H.265（`hvc1/hev1=false`），而摄像头是 H.265+OPUS；
  2. 新版 `video-rtc.js` 在 SourceBuffer 被移除后仍写入，抛 `SourceBuffer removed`。
- 处理方式：服务端对 4 路流启用 ffmpeg H.264 转码；`transcodeOn()` 为真时前端只上报 AVC（`window.IMI_FORCE_H264`），并给 MSE 写入加生命周期保护。
- headless Edge 单画面实测 1280×720、`readyState=4`、无 Console 错误；4 宫格因新 profile 只有 1 台设备数据而无法在无头环境完整复现，用户真实浏览器 4 路已正常。
- 未完成：`h265.skip_aggregation` 的真机 A/B（收益需重编 Android/EXE native 后再测）；桌面 EXE 与 APK 尚未带本轮 web/引擎改动（仅 NAS fpk 已上线）。
