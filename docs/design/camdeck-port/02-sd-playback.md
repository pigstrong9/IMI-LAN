# P1-2 SD 卡时间轴与回放设计

> 状态：已完成并在真机 UI 验证（2026-12-07）
> 对应计划：`docs/superpowers/plans/2026-12-07-camdeck-p1-sd-playback.md`
> 参考：CamDeck patch `:535-848`、`:1178-1492`、`:2067-2440`；`new_files/pkg/xiaomi/miss/producer_test.go`

## 0. 实施进展

- 2026-12-07：`fpk/patches/sd-playback.patch` 已建立（提交 `dc1edf7`）。内容仅 RDT 通道部分，未引入 CamDeck 的 WAN 改动：
  - Channel 1 RDT 队列 + `seqCh1`，`ReadRDT/ReadRDTTimeout/DrainRDT/WriteRDT`；
  - ACK 改为 `ackCh` 通道；媒体通道批量 ACK（≤8/包），控制/RDT 立即 ACK；
  - `writeReliable` 复用 `cmdMu`，保留 `WriteCommandFast` 云台快路径；
  - `dataChannel.Push` 出队克隆 + 尾部保留，避免切片复用竞争。
- 验证：干净源码 `--prepare-only` 可重复应用；`go test ./pkg/xiaomi/... ./internal/xiaomi/...` 全绿。
- 2026-12-07：Task 2（MISS 时间轴读取）完成（提交 `52d68d6`）：
  - `RDTConn/RDTTimeoutConn/RDTDrainConn`、`SDRecordSegment`；
  - `GetSDTimeline` 支持主摄 channel 0 与双摄 storage channel 10；
  - 32/24 字节索引自动回退、20s 总超时、16MB 上限、删除记录过滤与事件类型映射；
  - `Client.rdtMu` 串行 + `DrainRDT` 清理超时残留。
- 2026-12-07：Task 3-5（引擎回放命令/状态机/API）完成（提交 `ca7acb7`）：
  - `StartPlayback/SetPlaybackSpeed`、Producer seek/回实时/`PlaybackPos`、4×/16× 墙钟 PLL；
  - `GET /api/xiaomi/timeline` 与 `GET/POST /api/xiaomi/playback`（404/409/502）。
- 2026-12-07：Task 6a（前端纯逻辑/API 封装）完成（提交 `799db74`），22 项 node:test。
- 实现取舍：未移植 CamDeck 的 audio codec 缓存、initPkts 握手与 fast-forward keepalive；4×/16× 依赖摄像机连续送帧 + PLL。时间轴缓存键为 `did+channel`，HTTP 层按流名定位 producer。
- 真机验证（2026-12-07，NAS 新引擎）：4 台相机时间轴全部 200（raw 1399–6760，0.45–0.64s）；`cam_448549397` seek 后 `ts` 正常前进，`live` 成功切回。
- 部署注意：SD 分支必须基于 main 2.1.4（含 WS Origin、默认全部+四窗口、E-206 修复）；曾用旧 base 整包部署导致网关回退、WS 不建连。2026-12-07 已合并 `hotfix/issue-4-5` 后重建。
- 2026-12-07 关键修复：视频 `core.Packet` 误设 `Version=2`（go2rtc 用 0 表示 AVCC 负载），RTSP consumer 因此跳过 H.265 RTP 打包，ffmpeg 报 `Illegal temporal ID` 且转码源每 30s timeout；同时不应设置 `Marker=true`。两者移除后直播/转码恢复。
- 2026-12-07 时间轴缓存：持久化到 `/vol1/@appdata/imi-lan/timeline-cache.json`；默认只读缓存，`refresh=1` 才回源；单飞 + 20s 冷却；后台拉取 202 + 进度；**自动刷新开关放在「设置 → 其他」**（默认关），回看抽屉只保留手动刷新；抽屉打开时抽屉刷新，关闭后 Viewer 继续按开关刷新；前端进度条/禁用重复点击。真机：缓存 65ms，重启后 275ms，并发只拉一次。
- 相机协议只提供全量索引，因此新增日期仍需一次全量刷新；本项目选择“缓存 + 低频/手动刷新”，不做 7 天窗口。
- 2026-12-07 UI 优化：时间轴 thumb 16px 圆点、轨道 28px、日期 chips 36px、抽屉 h-auto；回看入口只留时钟图标；自动刷新开关在「设置 → 其他」（默认关）。
- 下一步：Task 6b（HeroUI 时间轴抽屉）。

## 1. 目标

在现有直播流上增加：

- 读取摄像头 MicroSD 录像索引（按天、按事件类型）；
- 在**同一条已连接的 MISS 会话**上切换到 SD 回放，支持 seek、1×/4×/16×、暂停式切换回实时；
- 前端在单画面 Viewer 里提供底部时间轴抽屉；
- 双摄机型支持副镜头（`channel=2`）的独立时间轴与回放。

不改变直播默认路径：没有打开回放时，producer 行为与现在完全一致。

## 2. 现有可复用能力

`xiaomi-control.patch` 已经提供：

- `Producer.Conn() core.Producer`：拿到活动的厂商连接；
- `Stream.Sources() []string`：拿到流的源 URL；
- `Stream.Conns() []core.Producer`：遍历活动 producer；
- `sendStreamCommand(src, cmd, payload)`：按流名找活动连接并发送 MISS 命令；
- `POST /api/xiaomi/command`：网关和桌面版共用的命令入口。

SD 回放应新增一个与 `commandSender` 平行的接口，按流名查找 producer，而不是照搬 CamDeck 的 `activeSessions[did]` 全局表。

## 3. 协议与数据格式

### 3.1 RDT 通道

- CS2 连接里 **channel 1 = RDT**（时间轴/元数据），channel 2 = 媒体；部分 hub 的音频在 channel 3。
- 需要给 `cs2.Conn` 增加：
  - 独立的 RDT 发送/接收缓冲（`newDataChannel(512, 2048)`）；
  - `ReadRDT()`、`ReadRDTTimeout(timeout)`、`WriteRDT(data)`、`DrainRDT()`；
  - 控制消息 `PUNCH/RDY/RLY_*` 的跳过逻辑（直播路径已有，需确认不破坏）。
- RDT 数据仍走 MISS 加密：`Client.WriteRDT` 调 `crypto.Encode`，`ReadRDT` 调 `crypto.Decode`。

### 3.2 时间轴请求

```go
const rdtCmdGetTimeline = 6

// 主镜头：4 字节请求
[]byte{6, 0, 0, 0}

// 副镜头（storage channel 10）：24 或 32 字节请求
// [0:4]  = 6
// [4:8]  = 0（官方 SDK 的 declared length）
// [16:20]= storageCh（小端）
```

- `sdStorageChannel("2") == 10`；`""/0/1` 映射到 0。
- 部分机型（`xiaomi.camera.082ac1/082ae2/odc302/odg301`）优先 24 字节，失败再试 32 字节；其余先 32 再 24。

### 3.3 时间轴响应

- 首块前 12 字节是头：`totalLen = LE32(chunk[4:8])`；`totalLen == 0` 表示空卡。
- 后续是 8 字节记录：
  - `start = LE32(e[0:4])`（Unix 秒）
  - `duration = e[4]`（秒；部分记录用 e[5]/e[6] 表示事件并默认 60 秒）
  - `e[7] == 1` 表示删除/无效
  - `e[5] == 1` → motion，`e[6] == 1` → alarm/person
- 合并规则：同类型且 `start <= lastEnd + 2` 的相邻片段合并；返回 `segments` 与 `days`。

### 3.4 回放命令

- `cmdPlaybackReq = 0x10D`，JSON：
  - 单镜头：`{"sessionid":TS,"starttime":TS,"endtime":0,"autoswitchtolive":1,"offset":OFF,"speed":SPD}`
  - 双摄：`starttime/endtime/offset/speed/channel` 全部为**整数数组**，并带 `avchannelmerge:1`。
- `cmdPlaybackSetSpeed = 0x10F`：`{"sessionid":TS,"speed":SPD}`。
- 回实时：`StopMedia()` → 40ms → `StartMedia(channel, quality, audio)`。
- seek 前需要用缓存的时间轴把任意时间戳映射到 `(fileStart, offset)`；边界外按最近片段吸附。

### 3.5 4×/16× 的 PLL 节拍

小米/创米在 4×/16× 时按 GOP 跳段，但输出帧仍按实时节奏（10–25fps）。如果把原始录像 PTS 直接除以 speed，会在每个 GOP 跳变处产生 500–1000ms 的 PTS 冻结。CamDeck 的做法：

- 快进时不再使用原始 PTS/speed；
- 用 `lastVideoWall`、`lastEmitWall`、`ffAnchorWall`、`ffAnchorOutMS` 计算墙钟步长；
- 对步长做 EMA + PLL 平滑，输出 PTS 以 1.00× 漂移跟随墙钟；
- 首帧或 >600ms 的 I 帧间隔直接按实际墙钟步进（夹在 20–2000ms）。

移植时把这段逻辑抽成纯函数 `nextFastForwardStep(state, now, rawTS) (outMS, newState)`，便于单测。

## 4. 引擎设计

### 4.1 新增接口（`internal/xiaomi`）

```go
type playbackController interface {
	GetSDTimeline() ([]miss.SDRecordSegment, error)
	SeekPlayback(targetTS, speed int) (fileStart, offset int, err error)
	SwitchToLive() error
	PlaybackPos() miss.PlaybackPos
}

var errNoPlaybackStream = errors.New("no active playback-capable stream")
```

`miss.Producer` 实现该接口（方法内部使用自己的 `p.channel`、`p.quality`、`p.audio`）。查找逻辑复用 `streams.Get(name)` + `stream.Conns()`：

```go
func withPlaybackStream(name string, fn func(playbackController) error) error {
	stream := streams.Get(name)
	if stream == nil {
		return errStreamNotFound
	}
	for _, conn := range stream.Conns() {
		if pc, ok := conn.(playbackController); ok {
			return fn(pc)
		}
	}
	return errNoPlaybackStream
}
```

### 4.2 流 URL 解析

时间轴在“流未播放”时也能用：从 `stream.Sources()[0]` 解析 `did/model/channel/subtype/audio`，必要时创建临时 `miss.Client`，拉完时间轴后关闭。活动流优先复用现有会话（约 60–100ms，且不占额外 P2P 槽位）。

```go
func playbackSource(name string) (src, did, model, channel string, err error)
```

`channel` 从 URL query 读取：`""/0/1` → 主镜头，`2` → 副镜头。

### 4.3 Producer 状态机

新增字段（参考 CamDeck `pkg/xiaomi/miss/producer.go`）：

```go
isPlayback atomic.Bool
speed      atomic.Int32
startTime  atomic.Int64
currentTS  atomic.Uint32
seeking    atomic.Bool
prevPlaybackTS atomic.Uint32
liveSwitchWall atomic.Int64

ctrlMu     sync.Mutex
rdtMu      sync.Mutex
dispatchMu sync.Mutex
ffWake     chan struct{}
// PLL: lastRawVTS, hasRawVTS, ffSmoothStepMS, ffAnchorWall, ffAnchorOutMS,
//      lastVideoWall, lastEmitWall, outVideoMS
```

关键行为：

1. `SeekPlayback`：解析目标 → 更新状态 → `StartPlayback` → 唤醒快进协程；失败回滚状态。
2. `SwitchToLive`：记录旧状态 → `StopMedia` → 40ms → `StartMedia` → 失败回滚。
3. `dispatchPacket`：直播路径不变；回放路径按 `speed` 和 PLL 改写 `Timestamp`；`seeking` 时等待第一个关键帧（区分当前 epoch 与旧回放包）。
4. `GetSDTimeline`：`rdtMu` 串行化，避免与 seek 并发；`DrainRDT` 清掉超时残留。
5. 音频：首次探测到的 codec 按流名缓存，避免回放/回实时时等 1.2s 音频包。
6. `Ready`：可移植 CamDeck 对 `pkg/core/node.go`、`pkg/rtsp/consumer.go` 的 `Ready` 支持，避免 RTSP PLAY 前消费缓存 IDR；若短期不做，至少保证 WebRTC/MSE 路径正确。

### 4.4 时间轴缓存

按流名缓存原始 8 字节记录（不是合并后的 runs），用于 seek 吸附：

```go
var timelineCache = map[string][]miss.SDRecordSegment{} // key: stream name
```

- 拉取成功后写入；
- 空卡写入空切片（区分“未拉取”和“已知为空”）；
- seek 时若未缓存，先拉一次。

## 5. HTTP API 契约

所有接口经网关 `/api/` 反代，桌面版直连 go2rtc 同一路径。

### 5.1 `GET /api/xiaomi/timeline`

Query：

| 参数 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 流名，例如 `cam_1000000001` / `cam_1000000001_ch2` |
| `merge` | 否 | `0` 关闭合并，默认开启 |
| `channel` | 否 | 覆盖 URL 里的 channel（调试用） |

响应：

```json
{
  "name": "cam_1000000001",
  "did": "1000000001",
  "channel": "0",
  "segments": [
    { "start": 1765000000, "end": 1765000600, "duration": 600, "type": 0 }
  ],
  "days": ["2026-12-06"],
  "raw_count": 720,
  "elapsed_ms": 87,
  "protocol": "cs2+udp+reuse"
}
```

错误：`404` 流不存在；`409` 流存在但没有可回放的 MISS 连接且临时连接失败；`502` 摄像头/云错误。

### 5.2 `GET /api/xiaomi/playback`

响应：

```json
{
  "name": "cam_1000000001",
  "did": "1000000001",
  "channel": "0",
  "start_time": 1765000300,
  "ts": 1765000450,
  "speed": 4,
  "active": true,
  "is_playback": true,
  "seeking": false
}
```

### 5.3 `POST /api/xiaomi/playback`

`action=seek`：

| 参数 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 流名 |
| `action` | 是 | `seek` |
| `ts` | 是 | Unix 秒 |
| `speed` | 否 | 1/4/16，默认 1 |

响应：

```json
{ "ok": true, "name": "cam_1000000001", "file_start": 1765000300, "offset": 150, "speed": 4 }
```

`action=live`：

```json
{ "ok": true, "name": "cam_1000000001", "mode": "live" }
```

错误：`404` 流不存在；`409` 没有活动会话（画面尚未播放）；`400` 参数错误；`502` 摄像头拒绝。

## 6. 前端设计

### 6.1 纯逻辑 `web-app/src/lib/playback.js`

- `mergeTimelineRuns(rawSegments)`、`clampSeek(segments, ts)`、`formatClock(ts/day)`、`positionToPercent`。
- 用 `node --test` 写 `scripts/playback.test.mjs`，覆盖合并边界（gap=2s）、空卡、跨天、吸附。
- API 封装：`fetchTimeline(name)`、`fetchPos(name)`、`seek(name, ts, speed)`、`goLive(name)`，统一处理 404/409。

### 6.2 组件 `web-app/src/components/TimelineDrawer.jsx`

**UI 技术约束（2026-12-07 用户要求）：必须使用 HeroUI v3（`@heroui/react` 3.2.8）组件实现，不手写裸 div 模拟抽屉/滑块/chips。**

- 只在 `Viewer` 内渲染；优先用 HeroUI 抽屉/弹层组件，底部半高、可收起。
- 顶部：日期选择用 HeroUI `Tabs`/`Chip`/`ButtonGroup` 一类组件 + 「实时」`Button`。
- 中部：24h 时间轴优先用 HeroUI `Slider`（在其 track 上叠加片段着色层）；片段按 `type` 着色（普通/移动/告警）；拖拽或点击 seek；当前播放头按 `GET playback` 每秒更新。
- 底部：`1× / 4× / 16×` 用 HeroUI 选择/分段控件；加载/错误用 `Spinner`/`Alert`；空卡提示。
- 写组件前先读 `web-app/node_modules/@heroui/react` 当前版本的导出与类型（v3 无 Provider、compound 组件、用 `onPress`），以实际 API 为准。
- 交互约束：
  - 拖动期间不发请求，松手才 seek；
  - seek 进行中禁用重复提交；
  - 关闭抽屉或切换摄像头时调用 `action=live`，避免摄像头一直停在回放模式。
- 移动端/平板：抽屉全宽，按钮 ≥44px；TV 模式使用焦点环与方向键。

### 6.3 Viewer 集成

- 新增状态：`timelineOpen`、`timeline`、`playbackPos`、`playbackMode`、`seekBusy`。
- 打开抽屉时拉时间轴；如果当前没有活动流，提示“先播放画面再回看”。
- 播放器不变：引擎在同一个 WebRTC/MSE 流上切换 PTS，前端只更新 UI。
- 切换摄像头/关闭 Viewer 时 `goLive` 并清理轮询。

### 6.4 双摄

- 副镜头流名 `cam_<did>_ch2`，URL 带 `channel=2`；
- `timeline`/`playback` 自动从流 URL 读取 `channel=2`，引擎映射到 storage channel 10；
- Viewer 的镜头胶囊切换流名时，时间轴自动指向对应镜头。

## 7. 实施阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| A | CS2 RDT 通道 + `miss.Client.GetSDTimeline` | Go 单测 + curl 能拉到真实时间轴 |
| B | producer seek/live/speed + PLL | 真机 seek/倍速/回实时；直播无回归 |
| C | HTTP API | `curl` 契约测试；网关/桌面两路径一致 |
| D | 前端时间轴 | `npm test` + `npm run verify` + 真机 |
| E | 双摄副镜头 | 副镜头时间轴/回放 |

## 8. 测试计划

- **Go 单测**：
  - 移植 CamDeck `producer_test.go`（689 行）中的 `TestResolvePlaybackTargetEmptyCardAndBoundarySemantics`、`TestFastForwardWallClockPacingEliminatesGopFreezes`、`TestDualChannelSDTimelineAndPlaybackPayloads`、`TestDualChannelSessionIsolation`、`TestLiveSwitch*`、`TestPlaybackWaitsForTransportReadiness`。
  - 新增 `sdStorageChannel`、`buildSDTimelineRequest`、时间轴解析、seek 吸附的纯函数测试。
- **API 测试**：为 `streams.Get` 增加可注入的 `var getStream = streams.Get`（仅测试替换），用 `httptest` 覆盖 404/409/400/200。
- **前端**：`playback.test.mjs` 纯逻辑；`npm run verify` 新增场景（mock `/api/xiaomi/timeline|playback`）：打开抽屉 → 选日期 → seek → 倍速 → 回实时 → 关闭。
- **真机**：至少一台有 SD 卡录像的云台机 + 一台双摄（如 CW500 双摄）；记录时间轴耗时、seek 延迟、4×/16× 是否冻结、回实时耗时。

## 9. 验收标准

- [ ] 有录像的卡：时间轴天数/片段正确，活动流复用耗时 < 300ms，冷拉取 < 5s。
- [ ] seek 到任意时间点：1s 内出画面，位置持续前进。
- [ ] 4×/16× 连续播放 60s 无明显冻结/跳帧（肉眼 + 日志 PTS）。
- [ ] 回实时：1s 内恢复直播，后续直播正常。
- [ ] 双摄副镜头：独立时间轴与回放，互不影响主镜头。
- [ ] 未打开回放时，直播 CPU/内存/延迟无回归。
- [ ] `npm test`、`npm run verify`、Go 测试全绿。

## 10. 风险

| 风险 | 缓解 |
|---|---|
| 不同固件时间轴请求长度/字段差异 | 24/32 双长度回退；记录机型矩阵；失败返回明确错误 |
| seek 边界与删除记录 | 用原始记录 + 2s 容差；空卡单独处理 |
| PLL 参数不适配某些机型 | 参数可配置；保留 `speed=1` 的原始路径；真机回归 |
| 与现有 control patch 的 `conn.go/producer.go` 冲突 | 拆独立 `sd-playback.patch`；逐 hunk 合并；`--prepare-only` 编译门禁 |
| 音频在回放/回实时切换时丢失 | codec 缓存 + 首次关键帧前不阻塞 SDP；真机验证 |
| 频繁 seek 导致 RDT 残留 | `rdtMu` 串行 + `DrainRDT`；前端 seek 去抖 |
