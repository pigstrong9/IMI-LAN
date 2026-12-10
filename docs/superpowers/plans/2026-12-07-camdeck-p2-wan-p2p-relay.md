# CamDeck P2-3 WAN P2P / 云中继 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在默认关闭的前提下，为 CS2 摄像头增加 WAN UDP 打洞直连与小米云中继兜底；开关、隐私说明、真机验证都到位后才允许进 Release。

**Architecture:** 新增 `wan-p2p-relay.patch`（最后应用）：`cs2/wan.go` 整文件移植，`conn.go` 增加 `DialOptions/mode/strictAddr`，`client.go` 传递 `init_string/crc_key`，`internal/xiaomi` 解析 `vendor_params` 并按配置门禁启用。

**Tech Stack:** Go 1.26、go2rtc v1.10.0、Windows/Linux/Android 交叉编译、真机 4G/5G。

**Spec:** `docs/design/camdeck-port/05-wan-p2p-relay.md`

## Global Constraints

- **默认关闭**：`xiaomi.wan=false`、`xiaomi.relay=false` 时不得发起任何新的云请求。
- `relay=true` 必须显式设置；设置项/文档必须说明媒体会经过小米服务器。
- 与 `sd-playback.patch` 共享 `conn.go`，本补丁必须最后应用并逐 hunk 合并。
- 不得默认把 `transport=wan/relay` 写进用户已有流；只能由配置或用户显式操作。
- 真机验证前不得合并到 `main` 或发版。

## File Structure

- Patch: `fpk/patches/wan-p2p-relay.patch`
  - `pkg/xiaomi/miss/cs2/wan.go`（新文件）
  - `pkg/xiaomi/miss/cs2/wan_test.go`（新文件）
  - `pkg/xiaomi/miss/cs2/conn.go`
  - `pkg/xiaomi/miss/client.go`
  - `internal/xiaomi/xiaomi.go`
- Modify: `go2rtc.yaml.example`（新增配置说明）
- Modify: `README.md`、`THIRD_PARTY_NOTICES.md`

---

### Task 0: 产品决策门禁（不做代码）

**Files:** 无

- [ ] **Step 1: 确认产品口径**

在开始任何代码前，回答并记录：

1. 是否提供外网观看？
2. 是否允许小米云中继，还是只允许 P2P 直连？
3. README 首屏“仅限局域网”如何改写？
4. relay 开启时是否需要二次确认弹窗？

若第 1 条为“否”，本计划归档，不实施。

- [ ] **Step 2: 记录决策**

在 `docs/design/camdeck-port/05-wan-p2p-relay.md` 增加“产品决策”小节并提交：

```bash
git add docs/design/camdeck-port/05-wan-p2p-relay.md
git commit -m "docs: record WAN product decision"
```

---

### Task 1: 移植 `wan.go` 与测试

**Files:**
- Patch: `pkg/xiaomi/miss/cs2/wan.go`
- Patch: `pkg/xiaomi/miss/cs2/wan_test.go`

**Interfaces:**
- Produces: `type Options struct { Host, Transport, UID, InitString, CRCKey string }`
- Produces: `func DecodeInitString(encoded string) ([]string, string)`
- Produces: `func handshakeWAN(opts Options) (net.Conn, string, error)`
- Produces: `func handshakeWANWithServers(servers []string, uidBytes []byte, initKey, crcKey, transport string, directoryPort uint16) (net.Conn, string, error)`

- [ ] **Step 1: 准备源码并建立基线**

```bash
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 init -q
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 add -A
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 commit -qm base
```

- [ ] **Step 2: 复制文件并移植测试**

```bash
cp /d/workspace/imi-lan/.tmp-debug/CamDeck/engine_patch/new_files/pkg/xiaomi/miss/cs2/wan.go \
   fpk/.build/go2rtc-1.10.0/pkg/xiaomi/miss/cs2/wan.go
cp /d/workspace/imi-lan/.tmp-debug/CamDeck/engine_patch/new_files/pkg/xiaomi/miss/cs2/wan_test.go \
   fpk/.build/go2rtc-1.10.0/pkg/xiaomi/miss/cs2/wan_test.go
```

保留 CamDeck 版权头；确认 `syscall.ENETUNREACH/EHOSTUNREACH/EAFNOSUPPORT` 在 Windows 下存在。

- [ ] **Step 3: 运行测试**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss/cs2 -run 'TestDecodeInitString|TestPropCipher|TestPackUID|TestHandshakeWAN' -v
```

Expected: PASS（`wan.go` 已自包含；若 `Options` 与后续 `conn.go` 未定义冲突，先在 `wan.go` 内保留类型并在 Task 2 合并）。

- [ ] **Step 4: 生成补丁基线**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git add -N pkg/xiaomi/miss/cs2/wan.go pkg/xiaomi/miss/cs2/wan_test.go
git diff > ../../../patches/wan-p2p-relay.patch
```

- [ ] **Step 5: Commit**

```bash
git add fpk/patches/wan-p2p-relay.patch
git commit -m "feat(engine): port CS2 WAN handshake and relay"
```

---

### Task 2: `DialOptions` 与连接模式

**Files:**
- Patch: `pkg/xiaomi/miss/cs2/conn.go`

**Interfaces:**
- Produces: `func DialOptions(opts Options) (*Conn, error)`
- Produces: `Conn.mode`，`Protocol()` 返回 `cs2+p2p` / `cs2+relay`
- Produces: `udpConn.strictAddr`

- [ ] **Step 1: 写失败测试**

在 `conn_test.go` 增加：

```go
func TestProtocolReportsWANMode(t *testing.T) {
	c := &Conn{mode: "p2p"}
	if c.Protocol() != "cs2+p2p" {
		t.Fatalf("got %s", c.Protocol())
	}
	c.mode = "relay"
	if c.Protocol() != "cs2+relay" {
		t.Fatalf("got %s", c.Protocol())
	}
}
```

- [ ] **Step 2: 运行测试确认失败**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss/cs2 -run TestProtocolReportsWANMode -v
```

- [ ] **Step 3: 实现**

从 CamDeck patch `:1533-1600`、`:1720-1800` 摘取：

- `DialOptions`：LAN 快速探测 → WAN 自动降级；
- `Conn.mode`、`Protocol()` 分支；
- worker 跳过 `msgPunchPkt/msgRlyPkt/msgRlyRdy/msgRlyByteCount/msgReportSessionRdy/msgSessionInfo`；
- `udpConn.strictAddr` 过滤；
- 保留 imi-lan 的 `WriteCommandFast` 与 SD 回放的 RDT 通道。

- [ ] **Step 4: 运行测试**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss/cs2 -v
```

- [ ] **Step 5: 更新补丁**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git diff > ../../../patches/wan-p2p-relay.patch
```

- [ ] **Step 6: Commit**

```bash
git add fpk/patches/wan-p2p-relay.patch
git commit -m "feat(engine): add WAN dial options and mode reporting"
```

---

### Task 3: 凭据解析与客户端传参

**Files:**
- Patch: `internal/xiaomi/xiaomi.go`
- Patch: `pkg/xiaomi/miss/client.go`

**Interfaces:**
- Produces: miss URL query `uid/init_string/crc_key/transport`
- Produces: `cloudRequest` 网络切换重试

- [ ] **Step 1: 写失败测试**

先把 `getMissURL` 的云端调用抽成可替换变量：

```go
// internal/xiaomi/xiaomi.go
var cloudUserRequestFn = cloudUserRequest
// getMissURL 内把 cloudUserRequest(url.User, ...) 改成 cloudUserRequestFn(url.User, ...)
```

测试（无需网络）：

```go
func TestGetMissURLIncludesWANParams(t *testing.T) {
	old := cloudUserRequestFn
	cloudUserRequestFn = func(*url.Userinfo, string, string) ([]byte, error) {
		return []byte(`{
			"vendor":{"vendor":4,"vendor_params":{
				"p2p_id":"XMCNAO-123456-ABCDE",
				"init_string":"EBGAEKBK",
				"crc_key":"MYKEY"
			}},
			"public_key":"cHVibGlj",
			"sign":"c2lnbg=="
		}`), nil
	}
	t.Cleanup(func() { cloudUserRequestFn = old })

	u, err := url.Parse("xiaomi://1001:cn@192.0.2.10?did=1000000001&model=isa.camera.hlmax")
	if err != nil {
		t.Fatal(err)
	}
	got, err := getMissURL(u)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"vendor=cs2",
		"uid=XMCNAO-123456-ABCDE",
		"init_string=EBGAEKBK",
		"crc_key=MYKEY",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in %s", want, got)
		}
	}
}
```

- [ ] **Step 2: 实现**

- `vendor_params` 增加 `InitString/CRCKey`；
- `vendor.id == 1 || vendor.id == 4` 设置 `uid`；
- `vendor.id == 4` 设置 `init_string/crc_key`；
- `cloudRequest` 失败且非 `xiaomi:` 前缀时 `CloseIdleConnections()` 重试一次；
- `client.go` 的 `case "cs2"` 改 `DialOptions` 并传四个参数。

- [ ] **Step 3: 运行测试**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/xiaomi ./pkg/xiaomi/miss -v
```

- [ ] **Step 4: 更新补丁 + Commit**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git diff > ../../../patches/wan-p2p-relay.patch
cd ../../../..
git add fpk/patches/wan-p2p-relay.patch
git commit -m "feat(engine): pass WAN credentials from Xiaomi cloud"
```

---

### Task 4: 配置门禁（默认关闭）

**Files:**
- Patch: `internal/xiaomi/xiaomi.go`（或 `client.go`）
- Modify: `go2rtc.yaml.example`

**Interfaces:**
- Produces: YAML `xiaomi.wan`、`xiaomi.relay`
- Produces: `cs2.Options.AllowWAN/AllowRelay`

- [ ] **Step 1: 写测试**

```go
func TestWANDefaultsOff(t *testing.T) {
	// 空配置/仅 xiaomi token 时，AllowWAN=false、AllowRelay=false
}
func TestRelayRequiresWAN(t *testing.T) {
	// wan=false, relay=true → relay 仍为 false 或启动报错
}
```

- [ ] **Step 2: 实现**

```go
type wanCfg struct {
	Xiaomi struct {
		WAN   bool `yaml:"wan"`
		Relay bool `yaml:"relay"`
	} `yaml:"xiaomi"`
}
```

- `AllowWAN = cfg.Xiaomi.WAN`；
- `AllowRelay = cfg.Xiaomi.WAN && cfg.Xiaomi.Relay`；
- URL `transport=p2p|relay` 只作为调试覆盖，不写入用户默认流；
- `go2rtc.yaml.example` 增加注释与默认 `false`。

- [ ] **Step 3: 运行测试**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/xiaomi ./pkg/xiaomi/miss/cs2 -v
```

- [ ] **Step 4: 更新补丁 + Commit**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git diff > ../../../patches/wan-p2p-relay.patch
cd ../../../..
git add fpk/patches/wan-p2p-relay.patch go2rtc.yaml.example
git commit -m "feat(engine): gate WAN and relay behind default-off config"
```

---

### Task 5: 真机与隐私验收

- [ ] **Step 1: 全量测试 + 编译**

```bash
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./...
cd /d/workspace/imi-lan
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe
```

- [ ] **Step 2: 默认关闭回归**

- 不配 `xiaomi.wan`：抓包确认没有目录服务器请求；直播/云台正常。

- [ ] **Step 3: P2P 真机**

- 手机 4G/5G 热点，摄像头在家庭 LAN；
- 配 `xiaomi.wan: true`，`relay: false`；
- 记录握手耗时、首帧延迟、10 分钟稳定性。

- [ ] **Step 4: Relay 真机**

- 配 `relay: true`；
- 抓包确认媒体经过小米中继；
- 确认退出后连接释放。

- [ ] **Step 5: 文档**

更新 `README.md` 首屏与隐私段落、`THIRD_PARTY_NOTICES.md`（CamDeck MIT）：

```bash
git add README.md THIRD_PARTY_NOTICES.md go2rtc.yaml.example
git commit -m "docs: document optional WAN and relay behavior"
```

- [ ] **Step 6: 最终提交**

```bash
git add fpk/patches/wan-p2p-relay.patch docs/design/camdeck-port/05-wan-p2p-relay.md
git commit -m "feat(engine): add opt-in WAN P2P and Xiaomi relay"
```
