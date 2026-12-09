# CamDeck 可移植代码评估

> 评估对象：[lovemelong1/CamDeck](https://github.com/lovemelong1/CamDeck) v0.4.4（2026-12-07，MIT）
> 参考源码副本：`.tmp-debug/CamDeck/`（gitignored，commit `8c53128`）
> 评估日期：2026-12-07
> ⚠️ **时点声明**：本文为 2026-12-07 的初步评估，部分数值与方案落点随后被设计定稿和实现修正。凡本文与设计文档或源码不一致处，**一律以 `docs/design/camdeck-port/` 与实际实现为准**；已知差异见文末「评估修正记录」。
> 后续设计：[`docs/design/camdeck-port/00-overview.md`](design/camdeck-port/00-overview.md)（设计依据，按 P0/P1/P2 分篇）
> 执行记录：[`docs/superpowers/plans/`](superpowers/plans/)（各阶段实施计划，含任务清单与验收结果）；两者按主题对应，设计变更以设计文档为准，执行状态以计划文档为准。

## 结论

两个项目的技术底座高度重合，**CamDeck 的引擎侧改动可以直接参考**，桌面 UI 与登录链路则不要动。

关键前提：**双方 go2rtc 基线完全一致**——均为 v1.10.0 / commit `e220416fd477324be6d4e85491b1b2903a8bf4ee`；许可证同为 MIT。因此 CamDeck 的 Go 补丁可以逐函数融合进 `fpk/patches/`，不存在跨版本 rebase 问题。

优先级建议：先做 3 项低风险引擎改动（凭据脱敏、H.265 兼容、解密零分配），再评估 SD 卡回放这个功能增量最大的模块；WAN 远程与当前「仅局域网」定位冲突，暂缓。

## 对比基线

| 维度 | IMI-LAN | CamDeck |
|---|---|---|
| 引擎 | go2rtc v1.10.0 | go2rtc v1.10.0（同一 commit） |
| 引擎补丁 | `xiaomi-login.patch` + `xiaomi-control.patch`（约 25 KB） | `go2rtc_camdeck.patch` 92 KB + `new_files/` 104 KB |
| 前端 | React 19 + Vite + WebRTC（`web-app/`） | PySide6 + libmpv 硬解（`desktop_app.py` 9954 行） |
| 登录 | `qr-login.js`（Node，RC4 签名 + 房间分组 + 凭据持久化） | `micloud.py`（Python，同类实现，功能重叠） |
| 已有 | 多宫格 / 墙模式 / 本地云台 / 截图 / WebM 录像 / TV 适配 / fnOS & Android | SD 卡时间轴回放 / 云端事件录像 / 双摄 / WAN P2P 中继 / 门铃 / iOS 端 |

## 移植优先级

| 优先级 | 可移植项 | 源码位置（均在参考副本内） | 成本 | 说明 |
|---|---|---|---|---|
| **P0** | 配置接口凭据脱敏 | `engine_patch/go2rtc_camdeck.patch:156-246` | 低 | 独立 hunk，前端只解析 `streams` 段，不受影响 |
| **P0** | H.265 单 NALU 发包 | 同上 `:890-911` | 极低 | 新增 1 个全局变量 + 1 行赋值；**需 opt-in + 真机 A/B 验证收益**（见设计 `00-overview.md` D2），并非移植即修复 |
| **P1** | MISS 解密零分配 | 同上 `:1071-1133` | 低 | 新增 `DecodeInPlace`，加长度校验，独立可搬 |
| **P1** | SD 卡时间轴 + 回放 | 同上 `:647-848`、`:1178-1492`、`:2067-2440` | 高 | 功能增量最大，需与现有 control patch 逐函数合并 |
| **P1** | 云端事件录像 / 门铃 | `engine_patch/new_files/internal/xiaomi/events.go`（实测 933 行）+ patch `:924-1070` | 中高 | 含 HEVC MP4 box 修补、缩略图解密、M3U8 分段缓存 |
| **P2** | 双摄机型展开 | `server.py::is_dual_lens_camera` / `expand_dual_lens_cameras` + `tests/test_dual_lens.py` | 中 | 纯逻辑可搬；React UI（`Viewer.jsx` 镜头胶囊）需重写 |
| **P2** | 设备机型库 | `device_profiles.json`（35 款，含 `miss_version` / 音频参数 / `ptz_direction`） | 低 | 先与 v1.10.0 内置 profiles 去重，再补缺口 |
| **P2** | WAN P2P / 云中继 | `new_files/pkg/xiaomi/miss/cs2/wan.go`（实测 854 行）+ patch `:1533-1985`、`:189-222` | 高 | 协议链路完整，但与「不提供公网中转」的产品承诺冲突，需先定产品口径 |
| — | 引擎测试 | `new_files/**/*_test.go`（实测 1188 行 / 5 文件） | 低 | `events_test.go` / `api_race_test.go` / `cs2/wan_test.go` 可直接纳入 |

## 逐项说明

### P0-1 配置接口凭据脱敏（建议最先做）

`qr-login.js` 会把 `passToken` / `serviceToken` / `ssecurity` 写入 `go2rtc.yaml`，而 go2rtc 的 `GET /api/config` 目前会**完整返回 xiaomi 段**。imi-lan 前端在 `web-app/src/state/useAppEngine.js:119` 调用了该接口。虽然引擎绑定回环、fnOS 侧有网关密码，但任何能访问网关的用户都能拿到完整云端凭据。

CamDeck 的做法：

- `internal/api/config.go` 的 GET 分支：把 `xiaomi` 段所有值替换为 `***REDACTED***` 再输出；
- `restoreRedactedXiaomiTokens()`：POST 回来时若见到占位符，从磁盘旧配置恢复原值，避免覆盖真实 token；
- `app.WriteConfigFile0600()`：**imi-lan 的 `xiaomi-login.patch` 已实现原子写 + 0600，这项不用单独搬**。注：后续 `credential-redaction.patch` 仍抽出了独立的 `WriteConfigFile0600()` 供 config API 写盘复用（含 Windows 下收紧既有 0644 文件），实际实现以该补丁为准。

实际实现为新增独立补丁 `fpk/patches/credential-redaction.patch`（**不改 `xiaomi-login.patch`**，避免影响既有补丁上下文），详见设计 `01-engine-p0-hardening.md`。注意导入 `yaml` 已存在，无需额外依赖。

### P0-2 H.265 单 NALU 发包（Android 收益最直接）

`pkg/h265/rtp.go` 新增：

```go
// DefaultSkipAggregation disables RFC 7798 AP (type 48) packetization when true,
// emitting single-NALU RTP packets for maximum compatibility (e.g. Android Media3 RtpH265Reader).
var DefaultSkipAggregation bool
```

`RTPPay` 里把 `&Payloader{}` 改成 `&Payloader{SkipAggregation: DefaultSkipAggregation}`，再在配置初始化处按需置 true。上游 v1.10.0 的 `Payloader` 已有 `SkipAggregation` 字段，所以改动只有 2 行，无需改协议栈。

imi-lan 目前靠 `web-app/src/lib/transcode.js` 的 `ffmpeg:${name}#video=h264` 做 H.265 兜底（转码有 CPU 成本）。这个补丁允许在支持的客户端上直接走原始 H.265，减少转码依赖。

### P1-1 SD 卡回放（功能增量最大）

CamDeck 在 `internal/xiaomi/xiaomi.go` 注册了 9 个新路由，核心链路：

- `apiTimeline` → `miss.GetActiveSDTimeline()` 复用直播 RDT 通道（约 60 ms，不占额外摄像头连接），否则新建 MISS 客户端；合并相邻片段（gap ≤ 2s），返回 `segments` + `days`；
- `apiPlayback` / `SetPlaybackSpeed()` → 支持 `1× / 4× / 16×` 与秒级 seek；
- `miss/producer.go` 的 `SeekActive` / `LiveActive` / `GetPlaybackPos` / `CacheAudioCodec` 管理回放会话，含快进保活与音频缓存；
- `pkg/xiaomi/miss/client.go` 的 `GetSDTimeline` / `StartPlayback` / `WriteRDT` / `ReadRDTTimeout`。

移植要点：imi-lan 的 `xiaomi-control.patch` 已改过 `xiaomi.go`、`client.go`、`producer.go`、`cs2/conn.go`（但只改了 7 个文件、少量 hunk），CamDeck 的改动是**同一批文件的超集**。不能直接 `git apply` 整份 patch，必须把新增函数按块摘出来加进现有补丁。建议单独拆成 `fpk/patches/sd-playback.patch`，放在 `xiaomi-login` 之后应用。

前端部分（桌面端 `desktop_app.py` 有 266 处 timeline/playback 引用）不可直接复用，需在 `web-app/src/components/Viewer.jsx` 里重写时间轴组件；好消息是引擎 API 已经是 HTTP JSON，React 侧只加一个 drawer + 拖拽条即可。

### P1-2 云端事件录像

`new_files/internal/xiaomi/events.go` 是**独立文件，可直接整文件复制**（依赖 `internal/api` 与 `pkg/xiaomi`，并需在 `xiaomi.go::Init()` 加 4 行路由注册）。包含：

- `apiCloudEvents`：按天分页拉事件（最多 4 页 × 50 条），事件类型本地化；
- `apiCloudEventImg` / `apiCloudEventClip`：AES-CBC 缩略图与视频解密，带 LRU 缓存（128 段 / 64 图）；
- `apiCloudEventM3U8` / `apiCloudEventSeg`：本地切片转 M3U8，解决 HEVC 播放兼容；
- `patchMP4HEV1ToHVC1()`：把 MP4 里的 HEV1 box 改成 HVC1，让 Apple 平台能播。

依赖 `pkg/xiaomi/cloud.go` 新增的 `Ssecurity()` / `Cookies()` / `SmartCameraSignedURL()` 等方法（patch `:924-1070`），这部分要与 imi-lan 的 `xiaomi-login.patch` 对 `cloud.go` 的 2 处改动合并。

### P2 WAN P2P / 云中继（需产品决策）

`new_files/pkg/xiaomi/miss/cs2/wan.go` 实现了 CS2 的 P2P 打洞与云中继：`DecodeInitString` 解析目录服务器、`propEncrypt/propDecrypt` 处理混淆、`handshakeWAN` 走 hello → P2P → list → relay 流程，并支持 NAT64 切换。配套 `xiaomi.go` 解析 `init_string` / `crc_key` 字段，`cs2/conn.go` 增加 `DialOptions` / RDT 可靠通道。

这是完整协议链路，单拷 `wan.go` 无法工作。更关键的是：imi-lan README 明确承诺「仅限局域网内使用、不含任何公网中转或云端服务」。若移植，需要重新定义隐私说明与用户预期，建议先单独评估。

## 不建议移植

- **PySide6 / libmpv 桌面 UI**：imi-lan 已统一 Electron + React，重写一遍 UI 没有收益。可借鉴的只有交互设计（空格播放/待机、Ctrl+滚轮按指针缩放、拖动交换宫格位置），这些在 `Viewer.jsx` 里已有部分实现。
- **`micloud.py` 的登录部分**：`QRLoginSession` / RC4 签名 / `get_devices` 与 `qr-login.js` 完全重叠，且后者已处理完整 location 链与 token 轮换。
- **`ios_native/`**：除非要做 iOS 端。
- **`EnsureListener()`（API 监听自愈）**：为 iOS 后台挂起回收 socket 设计，imi-lan 无此场景。
- **`middlewareLoopbackHost`**：防 DNS rebinding 是好思路，但 imi-lan 的 `go2rtc.yaml.example` 明确用 `origin: "*"` 支持 fnOS 网关反代，直接加 Host 校验会破坏网关访问。若要启用，需限定「仅本机直连模式」。

## 落地注意事项

1. **补丁合并方式**：双方基线同为 v1.10.0，但都改了 `xiaomi.go` / `client.go` / `producer.go` / `cs2/conn.go` / `config.go`。按「新增函数整块摘取 + 现有 hunk 手工合并」处理，不要整份 apply。`fpk/build.py::patch_files()` 现按显式 `PATCH_ORDER`（2026-12-08 实测 11 项），`xiaomi-login.patch` 仍为第一，新补丁须登记进该清单；未列出的补丁按文件名追加。
2. **验证**：CamDeck 的 `engine_patch/new_files/` 实测带 1188 行 Go 测试（5 个文件：`producer_test.go` 689、`wan_test.go` 228、`api_loopback_test.go` 86、`api_race_test.go` 90、`events_test.go` 95），可按需纳入引擎测试。本地 Go 用 `.tmp-debug/go-portable/go/`。
3. **许可合规**：CamDeck 为 MIT（Copyright (c) 2026 CamDeck Contributors），与 imi-lan MIT 兼容。复制的文件头需保留版权声明，并在 `THIRD_PARTY_NOTICES.md` 追加 CamDeck 条目。
4. **发版联动**：引擎补丁变更需要重编 native（fpk / APK 的 `--skip-native` 不再可用），按 `AGENTS.md` 的 4 项产物流程走。

## 建议执行顺序

1. 脱敏 + H.265 单 NALU + `DecodeInPlace`：三个独立小改动，一次编译验证。
2. 拆出 SD 回放补丁 → 编译 → 用一台现有摄像头验证 timeline / playback API → 再做 React 时间轴 UI。
3. 根据产品对「外网访问」的态度，决定是否评估云端事件录像与 WAN 中继。

## 评估修正记录（2026-12-09 校订）

本文为 2026-12-07 时点评估，以下断言已由后续设计/实现修正，正文已按实测更新：

| 位置 | 原始断言 | 修正后 / 权威来源 |
|---|---|---|
| H.265 单 NALU | "直接解决 Android H.265 兼容" | 需 opt-in + 真机 A/B，见设计 `00-overview.md` D2 |
| 云端事件 `events.go` | 845 行 | 实测 933 行 |
| WAN `wan.go` | 约 700 行 | 实测 854 行 |
| 引擎测试 | 271 行 | 实测 1188 行 / 5 文件 |
| 凭据接口调用 | `useAppEngine.js:117` | 实测 119 行 |
| 脱敏补丁落点 | 融合到 `xiaomi-login.patch` | 实际独立补丁 `credential-redaction.patch`，见设计 `01-engine-p0-hardening.md` |
| 补丁排序 | `patch_files()` 按文件名排序 | 实际显式 `PATCH_ORDER`（2026-12-08 实测 11 项） |
| WriteConfigFile0600 | "不用搬" | `credential-redaction.patch` 抽出独立函数供 config API 复用 |

基线 commit `e220416fd477324be6d4e85491b1b2903a8bf4ee` 已核实：CamDeck 参考副本 `engine_patch/BASE_COMMIT` 即该值，go2rtc v1.10.0 tarball SHA256 与 `fpk/build.py::GO2RTC_SHA256` 一致，"双方基线一致"结论成立。
