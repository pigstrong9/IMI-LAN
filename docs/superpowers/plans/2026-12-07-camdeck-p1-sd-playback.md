# CamDeck P1-2 SD 卡回放 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有 go2rtc 直播链路上实现 SD 卡时间轴、seek、1×/4×/16×、回实时，并在 Viewer 提供底部时间轴抽屉；双摄副镜头可独立回放。

**Architecture:** 新增独立 `sd-playback.patch`，在 `xiaomi-control.patch` 之后应用。引擎侧按“流名 → 活动 producer”查找，复用 `Stream.Conns()/Sources()`；时间轴走 CS2 Channel 1（RDT），回放复用同一条 MISS 会话。

**Tech Stack:** Go 1.26、go2rtc v1.10.0、React 19、Vite 7、node:test、headless Edge（`npm run verify`）。

**Spec:** `docs/design/camdeck-port/02-sd-playback.md`

## Global Constraints

- 默认直播路径不得改变；只有打开回放时 producer 才切换模式。
- 新 API 一律按 `name`（流名）寻址；`did` 只作为响应字段/兼容参数。
- 所有时间戳使用 Unix 秒；时间轴记录时长单位秒。
- 不得在日志中打印完整视频帧或凭据。
- 引擎改动后 native 必须重编（fpk/APK）；本计划先用 Go 测试与 fpk 编译验证。
- 前端文件名约束：产物仍是 `app.js/style.css/index.html`，不引入 hash 文件名。

## File Structure

- Modify: `fpk/patches/sd-playback.patch`（新补丁，包含以下源码改动与测试）
  - `pkg/xiaomi/miss/cs2/conn.go` — RDT 通道、批量 ACK、可靠写
  - `pkg/xiaomi/miss/client.go` — 时间轴/回放命令
  - `pkg/xiaomi/miss/producer.go` — 回放状态机、PLL、缓存
  - `internal/xiaomi/xiaomi.go` 或新 `internal/xiaomi/playback.go` — HTTP 路由
- Create: `web-app/src/lib/playback.js`
- Create: `web-app/scripts/playback.test.mjs`
- Create: `web-app/src/components/TimelineDrawer.jsx`
- Modify: `web-app/src/components/Viewer.jsx`（挂载抽屉/状态）
- Modify: `web-app/src/components/viewer.css`

---

## 进展记录

- 2026-12-07 Task 1 完成（提交 `dc1edf7`）：只摘取 CamDeck 的 RDT/ACK/可靠写，不含 WAN；`conn.go` + `conn_test.go`。
  - 注意：实际源码根是 `fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0`（tarball 多一层），生成补丁路径需用 `../../../patches/`。
  - 验证：`go test ./pkg/xiaomi/miss/cs2` 与 `./pkg/xiaomi/... ./internal/xiaomi/...` 全绿；干净源码重放补丁通过。
- 2026-12-07 Task 2 完成（提交 `52d68d6`）：`client.go` 时间轴读取 + `producer_test.go`。
  - 新增 `RDTConn/RDTTimeoutConn/RDTDrainConn`、`SDRecordSegment`、`GetSDTimeline`。
  - 支持 channel 0 与双摄 storage channel 10；32/24 字节回退、20s/16MB 限制、删除过滤、事件类型映射。
  - 验证：`go test ./pkg/xiaomi/miss` 与全量 xiaomi 测试通过；干净源码重放累积补丁通过。
- 2026-12-07 Task 3-5 完成（提交 `ca7acb7`）：回放命令、Producer 状态机、HTTP API。
  - `StartPlayback/SetPlaybackSpeed`；Producer 加 seek/live/pos/PLL；新增 `internal/xiaomi/playback.go`。
  - 验证：干净源码重放累积补丁；`go test -count=1 ./pkg/xiaomi/... ./internal/xiaomi/...` 与 `go build ./...` 全绿。
- 2026-12-07 Task 6a 完成（提交 `799db74`）：`playback.js` + 22 项 node:test。
- 2026-12-07 真机验证（目标 NAS，地址见仓库外 `fnos.local.md`，新引擎已热部署）：
  - 4 台相机 `GET /api/xiaomi/timeline` 全部 200，`raw_count` 1399–6760，耗时 0.45–0.64s；
  - `cam_448549397`：`seek` 200（file_start/offset 正确），4s 后 `ts` 前进约 4s，`action=live` 200。
- 2026-12-07 Task 6b 完成（提交 `8d9d71b`）：TimelineDrawer + Viewer 集成，HeroUI v3；`npm test` 42/42、`node --test` 22/22、`build:release` 通过。
- 2026-12-07 部署教训：旧 base 整包部署会回退 main 2.1.4 的网关 WS Origin/默认四窗口/E-206 修复；已合并 `hotfix/issue-4-5`（合并提交 `06f0b3e`）后重建。
- 2026-12-07 热修：视频 `core.Packet` 误设 `Version=2`（AVCC 应为 0）且 `Marker=true`，导致 ffmpeg 报 `Illegal temporal ID`、转码源每 30s timeout、直播黑屏；移除后恢复。补丁提交 `8f2ae17`。
- 2026-12-07 最终部署（目标 NAS）：引擎 `b88b5c96`、gateway `cd8f40e1`、web `app.js` `287556cd`，基于 main 2.1.4 + `hotfix/issue-4-5`（合并 `06f0b3e`）。
- 真机 UI（headless Edge）最终通过：直播 2304×1296 readyState=4；时间轴 19 段；鼠标点击 seek 200；4× 重新定位（`speed=4`）；实时按钮回切（`action=live`），无 Console 错误。
- 真机 API：4 台相机 timeline 全部 200（raw 1399–6760，0.45–0.64s）；`cam_448549397` seek/4×/16×/live 均验证。
- 2026-12-07 时间轴缓存增强（提交 `519be2d`、`d6acde5` + 前端）：持久缓存 `/vol1/@appdata/imi-lan/timeline-cache.json`；默认只读缓存，手动刷新才回源；单飞 + 20s 冷却；后台拉取返回 202 + 字节进度；自动刷新开关默认关，放在「设置 → 其他」，回看抽屉只保留手动刷新；不做 7 天窗口。
- 2026-12-07 UI 优化：滑块 thumb 改为 16px 圆点、轨道 28px、日期 chips 36px、抽屉高度自适应；回看入口改为纯图标（与画质按钮字号不一致问题消除）；自动刷新开关移到「设置 → 其他」；设置新增「关于」Tab，搬移检查更新/应用版本/GitHub/问题反馈/引擎状态/问题诊断/引擎版本。
- 真机缓存验证：缓存命中 65ms（raw 6750）；引擎重启后 275ms（raw 6745）；并发两次刷新只产生一次拉取；冷却期内再刷新返回缓存（cooldown 17s）；UI 连点刷新仅 1 次请求，进度条出现，自动刷新默认关。
- 至此 P1-2 SD 回放完成；下一步按优先级进入 P1-3 云端事件。

---

### Task 1: CS2 RDT 通道与可靠写

**Files:**
- Patch: `pkg/xiaomi/miss/cs2/conn.go`
- Patch: `pkg/xiaomi/miss/cs2/conn_test.go`

**Interfaces:**
- Produces: `func (c *Conn) ReadRDT() ([]byte, error)`
- Produces: `func (c *Conn) ReadRDTTimeout(timeout time.Duration) ([]byte, error)`
- Produces: `func (c *Conn) DrainRDT() int`
- Produces: `func (c *Conn) WriteRDT(payload []byte) error`
- Produces: `writeReliable(req []byte, desc string) error`

- [x] **Step 1: 准备源码并建立基线**

```bash
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 init -q
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 add -A
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 commit -qm base
```

- [x] **Step 2: 写失败测试**

把 CamDeck `conn_test.go` 的 `TestWorkerSharedAudioQueueShutdown` 及现有 worker 测试加入/追加到 `pkg/xiaomi/miss/cs2/conn_test.go`，并新增：

```go
func TestWriteRDTFrame(t *testing.T) {
	c, conn := newTestConn(t, true)
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 64)
		n, _ := conn.Read(buf)
		if n < 14 || buf[0] != magic || buf[1] != msgDrw || buf[5] != 1 {
			t.Errorf("bad RDT frame: %x", buf[:n])
			return
		}
		if binary.BigEndian.Uint32(buf[8:12]) != 3 || string(buf[12:15]) != "abc" {
			t.Errorf("bad RDT payload: %x", buf[:n])
		}
	}()
	if err := c.WriteRDT([]byte("abc")); err != nil {
		t.Fatal(err)
	}
	<-done
}
```

（`newTestConn` 为 CamDeck/上游已有测试助手；如上游没有，按 `net.Pipe()` 构造。）

- [x] **Step 3: 运行测试确认失败**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss/cs2 -run 'TestWriteRDT|TestWorker' -v
```

Expected: FAIL（`WriteRDT` 未定义）。

- [x] **Step 4: 实现 RDT 通道**

从 CamDeck patch 摘取并合并：

- `conn.go:1595-1633`：`rdt := newDataChannel(512,2048)`、`channels[1] = rdt`、`seqCh1`、`ackCh`、`mode`；
- `conn.go:1636-1770`：worker 批量 ACK、控制/RDT 立即 ACK、跳过 `msgPunchPkt/msgRly*`；
- `conn.go:1780-1830`：`writeReliable`（与现有 `WriteCommandFast` 共用 `cmdMu`，不要覆盖）；
- `conn.go:1832-1890`：`ReadRDT/ReadRDTTimeout/DrainRDT/WriteRDT`；
- `conn.go:1930-1985`：`readHdr [8]byte`、`dataChannel.Push` 的 `bytes.Clone` 与尾部数据保留。

保留 imi-lan 现有的 `WriteCommandFast`，`WriteCommand` 改为调用 `writeReliable` 时要确保云台快写路径不被阻塞。

- [x] **Step 5: 运行测试确认通过**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss/cs2 -v
```

Expected: PASS。

- [x] **Step 6: 生成补丁并验证**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
git add -N pkg/xiaomi/miss/cs2/conn_test.go
git diff > ../../../patches/sd-playback.patch
cd ../../../..
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss/cs2 -v
```

- [x] **Step 7: Commit**

```bash
git add fpk/patches/sd-playback.patch
git commit -m "feat(engine): add CS2 RDT channel for SD timeline"
```

---

### Task 2: MISS 时间轴读取

**Files:**
- Patch: `pkg/xiaomi/miss/client.go`
- Patch 测试：`pkg/xiaomi/miss/producer_test.go`（时间轴/双摄 payload 相关）

**Interfaces:**
- Produces: `type SDRecordSegment struct { Start, Duration uint32; Type uint8 }`
- Produces: `func (c *Client) GetSDTimeline(channel ...string) ([]SDRecordSegment, error)`
- Produces: `func sdStorageChannel(channel string) uint32`
- Produces: `func buildSDTimelineRequest(storageCh uint32, totalLen int) []byte`

- [x] **Step 1: 写失败测试**

新增/移植：

```go
func TestSDStorageChannel(t *testing.T) {
	for in, want := range map[string]uint32{"": 0, "0": 0, "1": 0, "2": 10, "10": 10} {
		if got := sdStorageChannel(in); got != want {
			t.Fatalf("sdStorageChannel(%q)=%d want %d", in, got, want)
		}
	}
}

func TestBuildSDTimelineRequestDual(t *testing.T) {
	req := buildSDTimelineRequest(10, 24)
	if binary.LittleEndian.Uint32(req[0:4]) != 6 {
		t.Fatal("cmd")
	}
	if binary.LittleEndian.Uint32(req[16:20]) != 10 {
		t.Fatal("storage channel")
	}
}
```

- [x] **Step 2: 运行测试确认失败**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss -run 'TestSDStorageChannel|TestBuildSDTimeline' -v
```

Expected: FAIL（未定义）。

- [x] **Step 3: 实现**

从 CamDeck patch `:1182-1389` 摘取：

- `RDTConn/RDTTimeoutConn/RDTDrainConn` 接口；
- `SDRecordSegment`；
- `WriteRDT/ReadRDT/ReadRDTTimeout`；
- `sdStorageChannel`、`buildSDTimelineRequest`、`prefers24ByteSDIndex`；
- `GetSDTimeline`、`getSDTimelineWithReq`（含 20s 总超时、16MB 上限、删除记录过滤、事件类型映射）；
- `Client.rdtMu`。

- [x] **Step 4: 运行测试确认通过**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss -run 'TestSDStorageChannel|TestBuildSDTimeline|TestDualChannelSDTimeline' -v
```

Expected: PASS。

- [x] **Step 5: Commit**

```bash
git add fpk/patches/sd-playback.patch
git commit -m "feat(engine): read MicroSD timeline over MISS RDT"
```

---

### Task 3: 回放命令（seek / speed / live）

**Files:**
- Patch: `pkg/xiaomi/miss/client.go`

**Interfaces:**
- Produces: `func (c *Client) StartPlayback(startTime, endTime, offset, speed int, channel ...string) error`
- Produces: `func (c *Client) SetPlaybackSpeed(sessionID, speed int) error`

- [x] **Step 1: 写失败测试**

移植 CamDeck `producer_test.go::TestDualChannelSDTimelineAndPlaybackPayloads` 中针对 payload 的断言：

```go
func TestPlaybackRequestPayloads(t *testing.T) {
	// 单镜头 JSON
	// {"sessionid":100,"starttime":100,"endtime":0,"autoswitchtolive":1,"offset":3,"speed":4}
	// 双镜头 channel 必须为整数数组
}
```

（用 fake `Conn` 捕获 `WriteCommand` 的 data，断言 JSON 字符串/字段。）

- [x] **Step 2: 运行测试确认失败**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss -run TestPlaybackRequestPayloads -v
```

Expected: FAIL。

- [x] **Step 3: 实现**

从 CamDeck patch `:1391-1434` 摘取 `StartPlayback`、`SetPlaybackSpeed`，并增加 `cmdPlaybackSetSpeed = 0x10F` 常量。双镜头分支必须使用整数数组。

- [x] **Step 4: 运行测试确认通过**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss -run TestPlaybackRequestPayloads -v
```

- [x] **Step 5: Commit**

```bash
git add fpk/patches/sd-playback.patch
git commit -m "feat(engine): add MISS playback seek and speed commands"
```

---

### Task 4: Producer 回放状态机与 PLL

**Files:**
- Patch: `pkg/xiaomi/miss/producer.go`
- Patch 测试：`pkg/xiaomi/miss/producer_test.go`（整文件移植）

**Interfaces:**
- Produces: `func (p *Producer) GetSDTimeline() ([]SDRecordSegment, error)`
- Produces: `func (p *Producer) SeekPlayback(targetTS, speed int) (fileStart, offset int, err error)`
- Produces: `func (p *Producer) SwitchToLive() error`
- Produces: `func (p *Producer) PlaybackPos() PlaybackPos`
- Produces: `func resolvePlaybackTarget(did string, target int, channel ...string) (fileStart, offset int, cachedEmpty, ok bool)`
- Produces: `func nextFastForwardStep(st *ffState, now time.Time, rawTS uint32) uint64`（从 dispatch 中抽出的纯函数）

- [x] **Step 1: 准备并移植测试**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
cp ../../CamDeck/engine_patch/new_files/pkg/xiaomi/miss/producer_test.go pkg/xiaomi/miss/producer_camdeck_test.go
# 如在 .tmp-debug 克隆里：cp /d/workspace/imi-lan/.tmp-debug/CamDeck/engine_patch/new_files/pkg/xiaomi/miss/producer_test.go ...
```

把测试里的 `p.did` 等字段按 imi-lan Producer 字段改名（若已存在则保留）；先运行看编译错误。

- [x] **Step 2: 运行测试确认失败/编译失败**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss -run 'Playback|ResolvePlayback|FastForward|DualChannel|LiveSwitch' -v
```

Expected: FAIL（字段/方法不存在）。

- [x] **Step 3: 实现**

从 CamDeck patch `:2006-2440` 摘取：

- Producer 字段：`isPlayback/speed/startTime/currentTS/seeking/prevPlaybackTS/liveSwitchWall/ctrlMu/dispatchMu/ffWake` 与 PLL 字段；
- `PlaybackPos`、时间轴缓存、`resolvePlaybackTarget`、`sessionKey`（改用流名）；
- `GetActiveSDTimeline`、`SeekActive`、`LiveActive`、`GetPlaybackPos`（改为按流名查找，或由 `withPlaybackStream` 调用 producer 方法）；
- `SeekPlayback`、`SwitchToLive`、`MovePTZ`（可选）；
- `dispatchPacket` 中的回放分支、关键帧门禁、PLL 快进；
- `Dial` 支持 `playback=` 查询（可选，先不做也可）；
- 音频 codec 缓存与 `Ready` 支持按设计 §4.3 处理。

- [x] **Step 4: 运行测试确认通过**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi/miss -v
```

Expected: PASS（包括移植的 689 行测试）。

- [x] **Step 5: Commit**

```bash
git add fpk/patches/sd-playback.patch
git commit -m "feat(engine): add playback state machine with wall-clock PLL"
```

---

### Task 5: HTTP API（timeline / playback）

**Files:**
- Patch: `internal/xiaomi/playback.go`（新文件）或 `internal/xiaomi/xiaomi.go`
- Patch 测试：`internal/xiaomi/playback_test.go`

**Interfaces:**
- Produces: `GET /api/xiaomi/timeline?name=`
- Produces: `GET /api/xiaomi/playback?name=`
- Produces: `POST /api/xiaomi/playback?name=&action=seek|live&ts=&speed=`
- Produces: `var lookupPlayback = defaultLookupPlayback`（测试注入点）

- [x] **Step 1: 写失败测试**

先定义接口与假实现（测试文件需 import `github.com/AlexxIT/go2rtc/pkg/xiaomi/miss`）：

```go
type playbackController interface {
	GetSDTimeline() ([]miss.SDRecordSegment, error)
	SeekPlayback(targetTS, speed int) (fileStart, offset int, err error)
	SwitchToLive() error
	PlaybackPos() miss.PlaybackPos
}

type fakePlayback struct {
	seek func(ts, speed int) (int, int, error)
	live func() error
	pos  miss.PlaybackPos
}

func (f fakePlayback) GetSDTimeline() ([]miss.SDRecordSegment, error) { return nil, nil }
func (f fakePlayback) SeekPlayback(ts, speed int) (int, int, error) {
	if f.seek == nil {
		return 0, 0, nil
	}
	return f.seek(ts, speed)
}
func (f fakePlayback) SwitchToLive() error {
	if f.live == nil {
		return nil
	}
	return f.live()
}
func (f fakePlayback) PlaybackPos() miss.PlaybackPos { return f.pos }

func TestTimelineMissingName(t *testing.T) {
	rec := httptest.NewRecorder()
	apiTimeline(rec, httptest.NewRequest("GET", "/api/xiaomi/timeline", nil))
	if rec.Code != 400 {
		t.Fatalf("code=%d", rec.Code)
	}
}

func TestPlaybackSeekForwards(t *testing.T) {
	var gotTS, gotSpeed int
	old := lookupPlayback
	lookupPlayback = func(name string) (playbackController, error) {
		return fakePlayback{seek: func(ts, speed int) (int, int, error) {
			gotTS, gotSpeed = ts, speed
			return 100, 5, nil
		}}, nil
	}
	t.Cleanup(func() { lookupPlayback = old })
	rec := httptest.NewRecorder()
	apiPlayback(rec, httptest.NewRequest("POST", "/api/xiaomi/playback?name=cam_1&action=seek&ts=100&speed=4", nil))
	if rec.Code != 200 || gotTS != 100 || gotSpeed != 4 {
		t.Fatalf("code=%d ts=%d speed=%d", rec.Code, gotTS, gotSpeed)
	}
}
```

- [x] **Step 2: 运行测试确认失败**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/xiaomi -run 'TestTimeline|TestPlayback' -v
```

- [x] **Step 3: 实现**

- `playbackController` 接口 + `withPlaybackStream` / `lookupPlayback`；
- `apiTimeline`：先查活动流 → 失败则从 `Stream.Sources()[0]` 建临时 `miss.Client` → 合并 runs/days → JSON；
- `apiPlayback`：GET 返回位置；POST seek/live；
- 在 `Init()` 注册路由；
- 错误码按设计 §5：404/409/400/502。

- [x] **Step 4: 运行测试确认通过**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/xiaomi -v
```

- [x] **Step 5: Commit**

```bash
git add fpk/patches/sd-playback.patch
git commit -m "feat(engine): expose SD timeline and playback HTTP API"
```

---

### Task 6: 前端时间轴（分两步）

**UI 约束（2026-12-07 用户要求）：时间轴必须使用 HeroUI v3（`@heroui/react` 3.2.8）组件实现，不手写裸 div 模拟抽屉/滑块/chips。写组件前先确认安装版本的导出与 API（v3 无 Provider、compound 组件、`onPress`）。**

#### 6a: 纯逻辑与 API

**Files:**
- Create: `web-app/src/lib/playback.js`
- Create: `web-app/scripts/playback.test.mjs`

**Interfaces:**
- Produces: `mergeTimelineRuns(segments)`、`clampSeek(segments, ts)`、`fetchTimeline(name)`、`fetchPlaybackPos(name)`、`seekPlayback(name, ts, speed)`、`goLive(name)`

- [x] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeTimelineRuns, clampSeek } from '../src/lib/playback.js';

test('merges contiguous segments', () => {
  const runs = mergeTimelineRuns([
    { start: 100, duration: 60, type: 0 },
    { start: 162, duration: 60, type: 0 },
    { start: 300, duration: 60, type: 1 },
  ]);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].end, 222);
});

test('clamps seek into nearest segment', () => {
  const seg = [{ start: 100, end: 200, duration: 100, type: 0 }];
  assert.deepEqual(clampSeek(seg, 50), { start: 100, offset: 0 });
  assert.deepEqual(clampSeek(seg, 150), { start: 100, offset: 50 });
});
```

- [x] **Step 2: 运行测试确认失败**

```bash
cd web-app && node --test scripts/playback.test.mjs
```

Expected: FAIL（模块不存在）。

- [x] **Step 3: 实现**

按设计 §6.1 实现纯函数与 API 封装；所有 fetch 走相对路径 `/api/xiaomi/...`。

- [x] **Step 4: 运行测试确认通过**

```bash
cd web-app && node --test scripts/playback.test.mjs
```

- [x] **Step 5: Commit**

```bash
git add web-app/src/lib/playback.js web-app/scripts/playback.test.mjs
git commit -m "feat(web): add playback timeline helpers"
```

#### 6b: TimelineDrawer 与 Viewer 集成

**Files:**
- Create: `web-app/src/components/TimelineDrawer.jsx`
- Modify: `web-app/src/components/Viewer.jsx`
- Modify: `web-app/src/components/viewer.css`

- [x] **Step 1: 实现组件**

- 日期 chips、24h 时间轴、片段着色、拖拽/点击 seek、速度 chips、实时按钮、空卡/错误状态；
- 拖动期间不发请求；seek 进行中禁用；关闭时 `goLive`；
- 轮询 `fetchPlaybackPos` 1s，仅抽屉打开且 `is_playback` 时；
- TV/平板：按钮 ≥44px，焦点环。

- [x] **Step 2: Viewer 集成**

- 新增 `timelineOpen/timeline/playbackPos/seekBusy`；
- 顶部/底部“回看”按钮；
- 切换摄像头/关闭 Viewer 时 `goLive` + 清理轮询；
- `state.meta[name].did/model` 传给抽屉。

- [x] **Step 3: 构建与集成验证**

```bash
cd web-app
npm run build
npm run build:release
npm run verify
```

Expected: 新 mock 场景（时间轴打开/seek/倍速/回实时）通过，截图写入 `.verify/runtime/`。

- [x] **Step 4: Commit**

```bash
git add web-app/src/components/TimelineDrawer.jsx web-app/src/components/Viewer.jsx web-app/src/components/viewer.css web-app/scripts/verify/
git commit -m "feat(web): add SD timeline drawer to viewer"
```

---

### Task 7: 真机验收与构建门禁

- [x] **Step 1: 全量 Go 测试**

```bash
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./...
```

- [x] **Step 2: fpk 编译**

```bash
cd /d/workspace/imi-lan
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe
```

- [x] **Step 3: 真机 - 单摄（已完成）**

- `curl 'http://127.0.0.1:19840/api/xiaomi/timeline?name=cam_xxx'` 返回 days/segments；
- `curl -X POST '.../playback?name=cam_xxx&action=seek&ts=...&speed=4'` 后画面跳转；
- 16× 播放 60s 无冻结；
- `action=live` 回实时。

- [ ] **Step 3b: 真机 - 双摄副镜头（阻塞：当前环境无双摄机型）**

- 双摄 `_ch2` 独立时间轴/回放；
- 状态：环境阻塞，见 `2026-12-07-camdeck-p2-dual-lens.md` Task 5，待有双摄设备后补验。

- [x] **Step 4: 更新文档与提交**

```bash
git add docs/design/camdeck-port/02-sd-playback.md docs/superpowers/plans/2026-12-07-camdeck-p1-sd-playback.md
git commit -m "docs: record SD playback verification"
```
