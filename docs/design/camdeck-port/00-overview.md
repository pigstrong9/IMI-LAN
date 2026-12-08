# CamDeck 移植总览（P0–P2）

> 状态：P0、P1-2 SD 回放、P1-3 云端事件已完成并上线；P2-1 双摄前端已实现（单测/构建/verify 通过），真机验收因无设备阻塞
> 分支：详设推进在 `feat/camdeck-p2-dual-lens`；原始设计与计划分支 `docs/camdeck-p0-p2-plan`
> 参考源码：`.tmp-debug/CamDeck`（gitignored，v0.4.4，commit `8c53128`）
> 既有评估：`docs/camdeck-port-assessment.md`
> 评估日期：2026-12-07

## 1. 目标

把 CamDeck 中与 IMI-LAN 架构兼容、能补齐产品短板的部分，按 P0 → P2 拆成可独立验收的交付物：

1. **P0**：修复配置接口凭据泄露；给 H.265 增加可用的单 NALU 发包开关。
2. **P1**：MISS 解密零分配；SD 卡时间轴/回放（含 1×/4×/16× 与 PLL 节拍）；云端事件录像/门铃。
3. **P2**：双摄机型展开；设备机型数据按需补齐；WAN P2P / 云中继（产品决策后实施）。

## 2. 范围与优先级

| 编号 | 交付物 | CamDeck 源码 | 依赖 | 工作量 | 风险 |
|---|---|---|---|---|---|
| P0-1 | `/api/config` 凭据脱敏 + 回写恢复 | patch `:159-260` | 无 | 0.5 天 | 低 |
| P0-2 | H.265 单 NALU 发包开关 | patch `:898-908` | 无 | 0.5 天 | 低（需真机验证收益） |
| P1-1 | MISS 解密 `DecodeInPlace` | patch `:1106-1133`、`:1498` | P0-2 无，可与 P0 同批 | 0.5 天 | 低 |
| P1-2 | SD 卡时间轴 / 回放 / 倍速 / seek / 回实时 | patch `:647-848`、`:1178-1492`、`:2067-2440`；`producer_test.go` | P1-1、现有 `xiaomi-control.patch` | 5–8 天 | **高**：协议逆向、真机差异 |
| P1-3 | 云端事件录像 / 门铃 | `new_files/internal/xiaomi/events.go`（933 行）+ patch `:924-1070` | P0-1、现有登录凭据 | 3–5 天 | 中高：云端接口与 HEVC 兼容 |
| P2-1 | 双摄机型展开（26 款） | `server.py:125-215`、`tests/test_dual_lens.py` | P1-2 的 `channel=2` 映射 | 1–2 天 | 中：React UI 需新写 |
| P2-2 | 设备机型数据补齐 | `device_profiles.json` | P2-1 | 0.5 天 | 低；大部分字段可不需要 |
| P2-3 | WAN P2P / 云中继 | `new_files/pkg/xiaomi/miss/cs2/wan.go`（854 行）+ patch `:1533-1985` | P1-2（共用 `conn.go`） | 5–8 天 | **高**：产品承诺冲突、协议变更 |

## 3. 现有架构与集成点

### 3.1 引擎

- go2rtc **v1.10.0**（`fpk/build.py` 下载固定 tarball，sha256 `b4b3dad1…`）。
- 补丁顺序由 `fpk/build.py::PATCH_ORDER` 显式决定（不再按文件名排序）：
  `xiaomi-login` → `android-webrtc-net` → `xiaomi-control` → `credential-redaction` → `decode-inplace` → `h265-compat` → `sd-playback` → `cloud-events` → `wan-p2p-relay`。`xiaomi-control` 必须先于 SD/WAN，因为后两者依赖 `Conn()/Sources()/SendCommand`。
- 已有能力：`xiaomi-control.patch` 已提供 `Producer.Conn()`、`Stream.Sources()`、`SendCommand`、`/api/xiaomi/command`、`/ptz`、`/ptz/spec`。SD 回放应复用这套“按流名找活动连接”的机制，而不是照搬 CamDeck 的全局 DID 会话表。

### 3.2 网关

- `fpk/gateway/main.go` 把 `/api/` 反代到 go2rtc，负责登录密码、Basic Auth、WS Origin 归一。
- 新增 `/api/xiaomi/timeline|playback|events*` 会自动经过网关，不需要改路由白名单；`isStreamPath()` 只影响 flush 行为，JSON 接口无需加入。

### 3.3 前端

- React 19 + Vite 7 + HeroUI v3，产物固定为 `web/index.html|app.js|style.css`。
- 流状态：`web-app/src/state/useAppEngine.js` 轮询 `/api/config` 与 `/api/streams`，维护 `meta`（含 `did/model/name/room/src`）。
- 单画面：`web-app/src/components/Viewer.jsx`；播放器元素通过 `playerRef`/`videoStream` 管理，SD 回放和事件回放都应挂在这里。
- 流写入：`web-app/src/components/Modals.jsx::AddCameraModal.addSelected()` 调 `putStream(name, streamSources(...))`；双摄展开在这里注入 `_ch2` 流。
- 现有 H.265 兜底：`web-app/src/lib/transcode.js` 用 `ffmpeg:${name}#video=h264` 追加转码源。

### 3.4 测试与发布

- 引擎测试：新增 `fpk/build.py --prepare-only` 后，在 `fpk/.build/go2rtc-1.10.0` 里跑 Go 测试；本机 Go 用 `.tmp-debug/go-portable/go/bin/go.exe`。
- 前端单测：`cd web-app && npm test`（`node --test`）。
- 前端集成：`cd web-app && npm run build:release && npm run verify`（headless Edge + mock 引擎，固定文件名需换端口验证）。
- 发版：引擎补丁变更后不能再用 `--skip-native`，必须重编 native；按 `AGENTS.md` 走 EXE/DMG/fpk/APK 四产物与 SHA256SUMS。

## 4. 关键设计决策

### D1：新接口按“流名”寻址，而不是 DID

imi-lan 已有 `streams.Get(name)` + `Producer.Conn()` + `sendStreamCommand(src, cmd, payload)`。SD 回放/时间轴 API 统一使用 `name`（例如 `cam_1000000001`），从 `Stream.Sources()[0]` 解析 `did/model/channel/subtype`。这样：

- 与现有 `/api/xiaomi/command`、`/ptz` 一致；
- 不需要维护 CamDeck 的 `activeSessions[did]` 全局表；
- 双摄副镜头自然用 `name=cam_xxx_ch2` 区分。

CamDeck 的 `did` 参数可作为兼容参数保留，但不是主键。

### D2：H.265 开关在 CamDeck 实际未启用

已核实：CamDeck v0.4.4 只声明 `DefaultSkipAggregation` 并在 `RTPPay` 使用，**全仓库没有任何地方把它置 true**。因此 P0-2 不能照抄“默认生效”，必须自己设计启用方式：

- 新增配置 `h265.skip_aggregation: true`（或环境变量 `IMI_H265_SKIP_AGG=1`），默认关闭；
- 先做真机验证（Android Media3/WebView、桌面 MSE/WebRTC），确认收益与副作用后再考虑端上默认开启。

### D3：云端事件回放的编码策略需要先做 spike

CamDeck 的 `/clip` 返回 `{segments,duration}`，`/m3u8` 返回重写后的 HLS，`/seg` 在服务端解密成干净 MP4 分片。浏览器的 HEVC 支持差异很大，而当前 `web-app` 没有 HLS 依赖。计划先在真账号上验证小米云是否接受 `videoCodec: "H264"`：

- 若支持：默认请求 H.264，前端加 `hls.js`（或原生 HLS）播放；
- 若不支持：H.265 走服务端 ffmpeg 转 H.264（桌面/fpk 可用；Android 需确认 ffmpeg 是否随包）；
- Safari 可走原生 HLS 直出。

### D4：WAN 默认关闭，且 relay 需要显式同意

WAN P2P 即使只走直连，打洞信令也要连小米目录服务器；relay 模式媒体会经过小米云。与当前 README“仅限局域网、无公网中转”冲突。设计为：

- `xiaomi.wan: false`（默认）：行为完全不变；
- `xiaomi.wan: true`：LAN 失败后尝试 P2P 直连；
- `xiaomi.relay: false`（默认）：即使 WAN 开启也不走小米中继，除非用户显式打开；
- 同步更新 README、隐私说明和 `THIRD_PARTY_NOTICES.md`。

### D5：`device_profiles.json` 不整体移植

已核实 CamDeck 的 `device_profiles.json` 只用于它的 Python 服务端生成 UI 标签（codec 类型、是否云台），不参与 go2rtc 连接。imi-lan 已有自己的画质/云台判断。因此 P2-2 只做：

- 把 26 款双摄机型名单纳入前端/流展开逻辑；
- 按需补 `video_encoding.codec` 之类的展示提示；
- 不复制整套 35 条 profile 到引擎。

### D6：补丁合并策略

- 不整份 `git apply` CamDeck 的 92 KB 大补丁；按“新增文件整块复制 + 新增函数整块摘取 + 现有 hunk 手工合并”处理。
- 每个子系统独立补丁，便于单独回滚和二进制对比。
- 新补丁应用在现有两个补丁之后；与 `xiaomi-control.patch` 重叠的 `client.go/conn.go/producer.go` 必须逐 hunk 合并，不能覆盖已有 `SendCommand/WriteCommandFast`。

## 5. 依赖关系

```
P0-1 脱敏 ─────────────┐
P0-2 H.265 开关 ───────┤
P1-1 DecodeInPlace ────┴──> P1-2 SD 回放 ──> P2-1 双摄 ──> P2-2 机型数据
                                   │
P1-3 云端事件（独立） ─────────────┘
                                   │
P2-3 WAN（依赖 P1-2 对 conn.go 的改动，且需产品决策） ──> 隐私文档
```

## 6. 测试与发布门禁

每个子系统都必须过以下门禁：

1. **Go 单测**：新增/移植的测试全绿；`go test ./...` 不回归。
2. **前端单测**：`npm test`。
3. **前端集成**：`npm run verify`；新增场景写入 `.verify/runtime/report.md`，死控件清单为空。
4. **真机 spike**：SD 回放、云事件、WAN 各需要至少一台真实摄像头/账号验证（计划中列为独立任务，不能用 mock 代替验收）。
5. **打包**：引擎变更后重编 fpk + APK native；桌面 EXE 同步 `web/`；DMG 由 CI 出。
6. **安全检查单**：`go2rtc.yaml` 不出现真实凭据；WAN/relay 默认关闭；README/隐私说明已更新。

## 7. 风险登记

| 风险 | 影响 | 缓解 |
|---|---|---|
| CamDeck 协议代码依赖逆向的 CS2 消息号，固件可能变 | SD 回放/WAN 失效 | 保留 LAN 直播原路径；API 返回明确错误；真机回归清单 |
| H.265 `SkipAggregation` 实际收益未验证 | 可能无效果或引入兼容问题 | 默认关闭；先做 A/B 真机测试 |
| 浏览器 HEVC/HLS 支持差异 | 云事件回放黑屏 | 先验证云端 H.264；准备 ffmpeg 兜底 |
| 与现有 `xiaomi-control.patch` hunk 冲突 | 补丁无法应用 | 拆小补丁；逐 hunk 合并；CI 加 `--prepare-only` 编译检查 |
| WAN relay 与隐私承诺冲突 | 用户信任/合规 | 默认关闭；显式同意；文档区分信令与媒体 |
| SD 回放改变 producer 时间戳/状态机 | 直播回归、RTSP 消费者异常 | 移植 CamDeck `producer_test.go`；保留 live 路径开关；灰度 |

## 8. 里程碑

| 里程碑 | 内容 | 验收 | 状态 |
|---|---|---|---|
| M0 | P0-1/P0-2/P1-1 | 三项测试全绿；引擎可编译；真机直播无回归 | ✅ 2026-12-07 已上线（NAS fpk） |
| M1 | SD 回放引擎 API | 真机 timeline/seek/speed/live 可用；Go 测试全绿 | ✅ 2026-12-07 真机通过（4 台 timeline + seek/live） |
| M2 | SD 回放 UI | Viewer 时间轴可用；`npm run verify` 通过 | ✅ 2026-12-07 真机 UI 通过（seek/4×/回实时 + 缓存/进度条/自动刷新开关默认关） |
| M3 | 云端事件 | 事件列表/缩略图/片段回放可用；真账号验证 | ✅ 2026-12-07 真机通过（50 条事件/缩略图/H.264 片段播放） |
| M4 | 双摄 | 26 款机型自动展开；副镜头直播/回放可用 | 前端完成（2026-12-08）；真机验收阻塞：无设备 |
| M5 | WAN | 产品决策通过；默认关闭；P2P/relay 真机验证；隐私文档更新 | 待决策 |

## 9. 文档索引

设计文档：

- `docs/design/camdeck-port/01-engine-p0-hardening.md`
- `docs/design/camdeck-port/02-sd-playback.md`
- `docs/design/camdeck-port/03-cloud-events.md`
- `docs/design/camdeck-port/04-dual-lens.md`
- `docs/design/camdeck-port/05-wan-p2p-relay.md`

实施计划：

- `docs/superpowers/plans/2026-12-07-camdeck-p0-engine-hardening.md`
- `docs/superpowers/plans/2026-12-07-camdeck-p1-sd-playback.md`
- `docs/superpowers/plans/2026-12-07-camdeck-p1-cloud-events.md`
- `docs/superpowers/plans/2026-12-07-camdeck-p2-dual-lens.md`
- `docs/superpowers/plans/2026-12-07-camdeck-p2-wan-p2p-relay.md`
