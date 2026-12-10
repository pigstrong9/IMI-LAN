# CamDeck P1-3 云端事件录像 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 增加云端事件列表、缩略图、片段回放能力，覆盖普通/移动/告警与门铃事件；凭据只留在引擎侧。

**Architecture:** 新增 `cloud-events.patch`：先补齐 `pkg/xiaomi/cloud.go` 的 SmartCamera 签名 GET，再整文件引入 `internal/xiaomi/events.go`，最后在 `internal/xiaomi/xiaomi.go` 注册路由。浏览器回放先做编码 spike，再决定 HLS/转码方案。

**Tech Stack:** Go 1.26、go2rtc v1.10.0、React 19、headless Edge。（无 hls.js 依赖：spike 后采用方案 B 轻量变体，见 `docs/design/camdeck-port/03-cloud-events.md` §4。）

**Spec:** `docs/design/camdeck-port/03-cloud-events.md`

## Global Constraints

- 云端凭据（passToken/serviceToken/ssecurity/cUserId）不得出现在任何 HTTP 响应或前端代码。
- 事件缓存只在内存，进程退出即清空；不写磁盘。
- 所有云请求必须有超时；401 只重试一次。
- 默认请求 `codec=H264`（若 spike 证明云端支持）；否则按设计降级并明示。
- 新依赖只在 spike 通过后添加；不得为了事件回放破坏现有播放器。

## File Structure

- Modify: `fpk/patches/cloud-events.patch`
  - `pkg/xiaomi/cloud.go` — `serviceToken`、getters、`SmartCameraSignedURL/GET`、`CloseIdleConnections`
  - `internal/xiaomi/events.go` — 新文件（从 CamDeck 移植）
  - `internal/xiaomi/xiaomi.go` — 5 条路由注册
  - 测试：`pkg/xiaomi/cloud_test.go`、`internal/xiaomi/events_test.go`
- Create: `web-app/src/lib/events.js`
- Create: `web-app/src/components/EventDrawer.jsx`
- Modify: `web-app/src/components/Viewer.jsx`
- 不新增前端依赖（方案 B 轻量变体，无 hls.js；见设计 §4）

---

## 进展记录

- 2026-12-07 Task 1-3 完成：Cloud serviceToken/签名 GET、事件列表/缩略图/片段、5 条路由；真机 `events` 返回 50 条、缩略图 JPEG、clip 3 段 MP4。
- 2026-12-07 Task 4 spike：云端忽略 `codec=H264`，始终返回 HEVC；Edge 不支持 HEVC；引擎 `seg?codec=h264` ffmpeg 转码返回 `avc1`，Edge 可播。
- 2026-12-07 Task 5 完成：`events.js` + HeroUI `EventDrawer` + Viewer 事件入口；Edge 真机事件列表/缩略图/H.264 片段播放通过（640×360，readyState=4）。
- 2026-12-07 1 窗口卡片入口：回看/云端事件按钮加入 1x1 卡片工具栏（4 宫格/墙模式隐藏）；真机验证卡片上直接打开抽屉，无需进全屏（Viewer=false）。
- 2026-12-07 全量 `go test ./...` 通过；最终 fpk sha256 `19223117…`。普通摄像头真机通过。
- 2026-12-08 用户确认：P1-3 全部真机场景验收完毕，计划收尾完成。

---

### Task 1: Cloud SmartCamera 签名 GET

**Files:**
- Patch: `pkg/xiaomi/cloud.go`
- Patch 测试: `pkg/xiaomi/cloud_test.go`

**Interfaces:**
- Produces: `func (c *Cloud) Ssecurity() []byte`
- Produces: `func (c *Cloud) Cookies() string`
- Produces: `func (c *Cloud) HTTPClient() *http.Client`
- Produces: `func (c *Cloud) CloseIdleConnections()`
- Produces: `func (c *Cloud) SmartCameraSignedURL(fullURL, dataJSON string, includeToken bool) (string, []byte, error)`
- Produces: `func (c *Cloud) SmartCameraGET(fullURL, dataJSON string) ([]byte, error)`

- [x] **Step 1: 准备源码并建立基线**

```bash
rm -rf fpk/.build/go2rtc-1.10.0
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --prepare-only
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 init -q
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 add -A
git -C fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0 commit -qm base
```

- [x] **Step 2: 写失败测试**

`pkg/xiaomi/cloud_test.go` 追加一个不联网的签名测试：

```go
func TestSmartCameraSignedURL(t *testing.T) {
	c := NewCloudWithCredentials("xiaomiio", "1001", "c1", "svc", bytes.Repeat([]byte{1}, 16))
	c.serviceToken = "svc"
	u, nonce, err := c.SmartCameraSignedURL("https://business.example/common/app/get/eventlist", `{"did":"1"}`, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"signature=", "ssecurity=", "_nonce=", "yetAnotherServiceToken=svc"} {
		if !strings.Contains(u, want) {
			t.Fatalf("missing %q in %s", want, u)
		}
	}
	if len(nonce) == 0 {
		t.Fatal("empty nonce")
	}
}
```

- [x] **Step 3: 运行测试确认失败**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi -run TestSmartCameraSignedURL -v
```

Expected: FAIL（方法未定义）。

- [x] **Step 4: 实现**

从 CamDeck patch `:928-1066` 摘取并合并到已有 `xiaomi-login.patch` 改动之上：

- `serviceToken` 字段；`NewCloudWithCredentials` 里补 `c.serviceToken = serviceToken`；
- `finishAuth` 里补 `c.serviceToken = serviceToken`；
- `CloseIdleConnections` / transport clone；
- 三个 getter；
- `SmartCameraSignedURL`、`SmartCameraGET`。

注意：`NewCloudWithCredentials` 是 `xiaomi-login.patch` 新增的函数，补丁上下文要包含它。

- [x] **Step 5: 运行测试确认通过**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./pkg/xiaomi -run TestSmartCameraSignedURL -v
```

- [x] **Step 6: Commit**

```bash
git add fpk/patches/cloud-events.patch
git commit -m "feat(engine): add SmartCamera signed GET helpers"
```

---

### Task 2: 事件核心逻辑（列表 / 图片 / 片段）

**Files:**
- Patch: `internal/xiaomi/events.go`（新文件，整文件移植）
- Patch 测试: `internal/xiaomi/events_test.go`

**Interfaces:**
- Produces: `apiCloudEvents`、`apiCloudEventImg`、`apiCloudEventClip`、`apiCloudEventM3U8`、`apiCloudEventSeg`
- Produces: `patchMP4HEV1ToHVC1(data []byte) int`
- Produces: `aesCBCDecryptPKCS7(key, iv, ciphertext []byte) ([]byte, error)`
- Produces: `var getCloudFn = getCloud`（测试注入点）

- [x] **Step 1: 移植测试并运行**

```bash
cd fpk/.build/go2rtc-1.10.0/go2rtc-1.10.0
cp /d/workspace/imi-lan/.tmp-debug/CamDeck/engine_patch/new_files/internal/xiaomi/events_test.go internal/xiaomi/events_camdeck_test.go
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/xiaomi -run 'TestTranslateEventType|TestIsDoorbellModel|TestAESCBC|TestPatchMP4' -v
```

Expected: FAIL（被测函数不存在）。

- [x] **Step 2: 移植 `events.go`**

把 CamDeck `new_files/internal/xiaomi/events.go` 整文件复制到源码树，然后做最小适配：

```bash
cp /d/workspace/imi-lan/.tmp-debug/CamDeck/engine_patch/new_files/internal/xiaomi/events.go \
   fpk/.build/go2rtc-1.10.0/internal/xiaomi/events.go
```

适配点：

- 包名保持 `xiaomi`；
- 把所有 `getCloud(userID)` 改成 `getCloudFn(userID)`（变量在文件内声明）；
- 保留 `cloudEventItem/cloudSegEntry`、LRU 常量；
- 确认 `smartCameraHost`、`translateEventType`、`isDoorbellModel` 在文件中自带（CamDeck 同文件）。

- [x] **Step 3: 运行测试确认通过**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/xiaomi -run 'TestTranslateEventType|TestIsDoorbellModel|TestAESCBC|TestPatchMP4' -v
```

- [x] **Step 4: Commit**

```bash
git add fpk/patches/cloud-events.patch
git commit -m "feat(engine): port cloud event list, thumbnails and clips"
```

---

### Task 3: 路由注册与 API 契约

**Files:**
- Patch: `internal/xiaomi/xiaomi.go`
- Patch 测试: `internal/xiaomi/events_api_test.go`

- [x] **Step 1: 写失败测试**

```go
func TestCloudEventsRoutesRegistered(t *testing.T) {
	// Init() 后检查 http.DefaultServeMux 能匹配这些路径：
	// /api/xiaomi/events
	// /api/xiaomi/events/img
	// /api/xiaomi/events/clip
	// /api/xiaomi/events/m3u8
	// /api/xiaomi/events/seg
}
```

（用 `httptest.NewServer(http.DefaultServeMux)` + 请求不存在参数，断言不是 404。）

- [x] **Step 2: 注册路由**

在 `Init()` 的 `api.HandleFunc("api/xiaomi", apiXiaomi)` 附近加：

```go
api.HandleFunc("api/xiaomi/events", apiCloudEvents)
api.HandleFunc("api/xiaomi/events/img", apiCloudEventImg)
api.HandleFunc("api/xiaomi/events/clip", apiCloudEventClip)
api.HandleFunc("api/xiaomi/events/m3u8", apiCloudEventM3U8)
api.HandleFunc("api/xiaomi/events/seg", apiCloudEventSeg)
```

- [x] **Step 3: 运行测试**

```bash
../../../../.tmp-debug/go-portable/go/bin/go.exe test ./internal/xiaomi -run 'TestCloudEventsRoutes' -v
```

- [x] **Step 4: Commit**

```bash
git add fpk/patches/cloud-events.patch
git commit -m "feat(engine): register cloud event API routes"
```

---

### Task 4: 编码 spike（方案 A/B/C 决策）

**Files:** 无代码改动；产出记录写入 `docs/design/camdeck-port/03-cloud-events.md` 的“spike 结果”小节。

- [x] **Step 1: 用真实账号拉事件列表**

```bash
# 浏览器 localStorage 里的 imi.user / imi.region，或 /api/xiaomi 返回的账号
curl -s 'http://127.0.0.1:19840/api/xiaomi/events?id=<uid>&region=cn&did=<did>&model=<model>&days=7' | head -c 2000
```

Expected: `events` 非空；无凭据泄露。

- [x] **Step 2: 对比 H.264 / H.265 播放列表**

```bash
curl -s 'http://127.0.0.1:19840/api/xiaomi/events/m3u8?id=<uid>&region=cn&did=<did>&model=<model>&fileId=<fileId>&codec=H264' > /tmp/h264.m3u8
curl -s 'http://127.0.0.1:19840/api/xiaomi/events/m3u8?id=<uid>&region=cn&did=<did>&model=<model>&fileId=<fileId>&codec=H265' > /tmp/h265.m3u8
diff -u /tmp/h264.m3u8 /tmp/h265.m3u8 | head -40
```

Expected: 两份 playlist 都能返回分片；记录 H.264 是否可用、分片容器（fMP4/TS）。

- [x] **Step 3: 在 Chrome/Edge/Android WebView/Safari 各试播一次**

- H.264 + hls.js：能播 → 采用方案 A；
- 只有 HEVC 能播：记录支持矩阵 → 方案 B/C；
- 全部失败：检查 Cookie/签名/分段解密。

- [x] **Step 4: 记录决策**

在 `docs/design/camdeck-port/03-cloud-events.md` 增加：

```markdown
## spike 结果（2026-12-XX）

| 平台 | H.264 m3u8 | H.265 m3u8 | 结论 |
|---|---|---|---|
| Chrome/Win | ✅/❌ | ✅/❌ | ... |
...
```

- [x] **Step 5: Commit**

```bash
git add docs/design/camdeck-port/03-cloud-events.md
git commit -m "docs: record cloud event codec spike"
```

---

### Task 5: 前端事件抽屉

**Files:**
- Create: `web-app/src/lib/events.js`
- Create: `web-app/src/components/EventDrawer.jsx`
- Modify: `web-app/src/components/Viewer.jsx`
- 无依赖变更（方案 B：逐段 `codec=h264` 追加，不引入 hls.js）

**Interfaces:**
- Produces: `fetchEvents({id, region, did, model, days})`
- Produces: `eventLabel(type)`、`eventDayList(events)`
- Produces: `EventDrawer({ camera, meta, onClose })`

- [x] **Step 1: 纯逻辑测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { eventDayList, eventLabel } from '../src/lib/events.js';

test('dedupes days newest first', () => {
  assert.deepEqual(
    eventDayList([{ day: '2026-12-06' }, { day: '2026-12-07' }, { day: '2026-12-06' }]),
    ['2026-12-07', '2026-12-06'],
  );
});

test('labels known event types', () => {
  assert.equal(eventLabel('motion'), '移动侦测');
  assert.equal(eventLabel('unknown'), 'unknown');
});
```

- [x] **Step 2: 运行测试确认失败**

```bash
cd web-app && node --test scripts/events.test.mjs
```

- [x] **Step 3: 实现 `events.js`**

- `fetchEvents` 带 60s 内存缓存；
- 统一错误：401/502；
- `img_url`/`clip_url` 直接使用引擎返回值，不在前端拼凭据。

- [x] **Step 4: 实现 `EventDrawer`**

- 日期 chips、缩略图网格、时间/时长/类型；
- 点击事件打开播放器（以设计 §4 spike 结论的方案 B 轻量变体为准）：
  - 前端探测 HEVC 支持；支持则直接按段顺序播放云端原片段；
  - 不支持 HEVC（如 Edge/Windows）则给每个片段 URL 追加 `codec=h264`，由引擎 `seg` 逐段 ffmpeg 转码为 `avc1` 后播放；
  - **不引入 hls.js**（方案 A 已废弃）；不使用 `<video src={m3u8}>`（方案 C 已废弃）。
- 切换/关闭时清空片段列表与 `<video>` 源；错误提示“云端暂不可用/当前设备不支持”。

- [x] **Step 5: 接入 Viewer**

- 顶部“事件”按钮；
- 使用 `state.user/region` 与 `meta[name].did/model`；
- 切换摄像头时清空事件列表并关闭播放器。

- [x] **Step 6: 构建与 verify**

```bash
cd web-app
npm run build
npm run build:release
npm run verify
```

Expected: 新 mock 场景（事件列表→缩略图→播放→关闭）通过。

- [x] **Step 7: Commit**

```bash
git add web-app/src/lib/events.js web-app/src/components/EventDrawer.jsx web-app/src/components/Viewer.jsx
git commit -m "feat(web): add cloud event drawer"
```

---

### Task 6: 构建与真机验收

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

- [x] **Step 3: 自动化验证（headless Edge + mock 云端）**

`web-app/scripts/verify/mock-server.mjs` 提供确定性的 `/api/xiaomi/events` 列表、缩略图、片段清单与分段响应；
`run.mjs` 的 `cloud events` 场景覆盖：1 窗口卡片入口、事件页打开、列表渲染、点击事件读取片段清单、关闭页面。
`npm run verify` 截至 2026-12-07 为 **135/135 通过，0 失败**；后续随双摄等场景扩充，当前以 `web-app/.verify/runtime/report.md` 为准（2026-12-08 实测 148/148）。

- [x] **Step 3b: 真机（需在有一台普通摄像头 + 门铃/猫眼的环境执行）**

- 普通摄像头：事件列表、缩略图、片段播放；
- 门铃/猫眼（如有）：`doorBell=true` 分支；
- 断网/切 4G 后重试；
- 检查响应不含凭据（自动化 mock 无法覆盖真实云端返回的字段）。

> 自动化场景证明 UI 链路可用；真机上真实云端凭据与 HEVC 片段的验收已于 2026-12-08 由用户确认完成（含门铃/断网 4G 场景与凭据检查）。

- [x] **Step 4: 文档与提交**

- 按设计 §11 验收标准，README 已补「云端事件需联网、片段来自小米云；直播仍为局域网直连」的限定，与「不含云端服务」的直播承诺区分（见 README 首屏警示与「在外面能看吗」问答）。

```bash
git add docs/design/camdeck-port/03-cloud-events.md README.md
git commit -m "docs: record cloud events verification and clarify privacy scope"
```

- 验证：`grep -n '云端事件' README.md` 应命中首屏警示与问答两处，且均明确与直播链路区分。
