# NAS 录像（方案 A：ffmpeg 分段封装）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

## 后续需求变更（覆盖本计划部分章节）

> 2026-12-21 追加。本计划写于 2026-12-20，后续迭代对范围与契约做了调整；**以本节及当前代码/CHANGELOG 为准**，下文对应章节仅作历史设计参考。

- **Part B（桌面端）未实现**：2.2.0 仅交付 fnOS（Part A）。桌面 Electron 不拉起网关侧车，桌面端无录像入口（见 `desktop/main.js` 与 `desktop/package.json`）。§「范围」「Architecture」中桌面侧车、`-recording-only` / `-port-file` / `-cors-origin` 等参数不在本版本范围。
- **录像目录不再有应用数据兜底**：§3 的 `$TRIM_PKGVAR/recordings` 兜底与「应用数据目录」候选已移除；候选仅来自 data-share / 已授权目录，一个都没有时返回错误并由前端引导到飞牛应用中心授权。`-recording-dir` 仅作桌面 `allowAny` 模式的默认目录（本版本未接入）。
- **新增 `/recording/play` 转码回放端点**：§5 的 API 契约未包含此端点；实现为 HEVC → H.264 按需转码（libopenh264，限宽 1280、faststart、结果缓存 `.transcode/`、同名并发去重、Range），删除分片时同步清缓存。回看页对 HEVC 自动回退到该端点。
- **`/recording/status` 增加 `dir_error` / `allow_any_dir` 字段**，`dirs` 结构为 `{path, label}`（见 §5 旧契约的差异）。
- **回看 UI 从「列表抽屉」改为「全屏页」**：24 小时时间轴 + 顶栏摄像头/日期导航（见 §8 的 `RecordingPanel` / `RecordingDrawer` 旧描述）。
- **「H.265 服务端转码回放」不再是「非目标」**：§9 将其列为非目标，现已实现（见上）。
- **进展记录**：本计划 Task 8-9 之后的提交 `7d59187` / `cef62a6` / `d39ba58` / `7625e2b` 完成了上述变更与文档/修复，未回写进下方「进展记录」。

**Goal:** 提供「摄像头录像保存到本机 / NAS」能力，分两阶段交付：
- **Part A（fnOS 优先）：** 录像落到飞牛 NAS，用户可在飞牛「文件管理 → 应用文件」看到独立的录像共享目录；网页内可设置、浏览、播放、下载、删除，带保留策略与磁盘保护。
- **Part B（Windows / macOS 桌面端适配）：** 同一套 Go 录制管理器以回环侧车运行，录像存到本机「视频（影片）/IMI-LAN」或用户自选目录；安卓 / TV 端不做。

**Architecture:**
- 不新增独立守护进程。`fpk/gateway`（Go，fnOS 1984 单端口、带密码；桌面端以 `-recording-only` 侧车形态运行在另一回环端口）内新增录制管理器：按流名维护每路 `ffmpeg -c copy -f segment` 子进程，输入为 `rtsp://127.0.0.1:8554/<name>`（go2rtc 已监听回环 RTSP，与直播共享同一条摄像头上游连接）。
- **fnOS 存储遵循官方权限模型**：应用以专用包用户 `imi_lan` 运行，默认无用户文件权限。通过 `fpk/config/resource` 声明 `data-share`，由系统创建并授权的共享目录作为默认录像位置（路径经 `TRIM_DATA_SHARE_PATHS` 下发）；「授权目录」（`TRIM_DATA_ACCESSIBLE_PATHS`）作为可选位置；应用自有的 `$TRIM_PKGVAR/recordings` 仅作兜底。**不再允许任意手填路径。**
- **桌面端（Part B）**：Electron 额外拉起同源 Go 二进制 `imi-gateway` 的 `-recording-only` 侧车（仅注册 `/recording/*` 与 `/__imi/health`，不代理 go2rtc、不注册 `/api/*`、`/ptz`、`/qr`），避免改动既有 19840 入口和云台实现；网页仍由 go2rtc 提供，通过 `?recBase=http://127.0.0.1:<port>&recording=1` 与 `imi_app` Cookie 访问侧车。

**Tech Stack:** Go 1.21（`fpk/gateway`，标准库；Windows 子进程隔离引入 `golang.org/x/sys/windows`，仅 windows build tag）、ffmpeg（LGPL 构建，按平台随包分发，独立进程调用）、React 19 + HeroUI v3、node:test、headless Edge（`npm run verify`）、Python 3.13（`fpk/build.py`）、Electron。

**Spec:** 本文件「§ 设计稿」节（2026-12-20 两轮设计：先方案 A 细化，后按飞牛应用开放平台权限模型与 PC/Mac 适配要求修订）。

**范围：**
- Part A：fnOS fpk（x86）。群晖 DSM 不在此次；网关代码保持可移植，后续只需补 ffmpeg 与启动参数即可另开计划。
- Part B：Windows x64 EXE、macOS arm64 DMG。
- 明确不做：安卓 APK / Android TV（不打包 ffmpeg、不显示录像入口；手机浏览器打开 fnOS 网页仍可浏览/下载已有录像，属响应式 UI 自然结果）。

## 官方依据（飞牛应用开放平台，核对日期 2026-12-20）

> 来源：飞牛应用开放平台开发指南/开放 API（developer.fnnas.com/docs/guide/ 等）及公开整理。实现前以真机行为为准，下列要点决定存储与权限设计。

1. **运行身份**：`config/privilege` 默认 `run-as: package`，本应用用户 `imi_lan`；**应用默认没有用户文件权限**，访问用户目录必须由用户/管理员授权目录，或声明共享目录。
2. **`config/resource` → `data-share`**：官方推荐把应用数据暴露给用户的机制。`data-share.shares[].name`（建议以应用名作顶级目录）在安装时由系统创建目录并自动授予应用运行用户 ACL（Windows ACL）；路径通过环境变量 `TRIM_DATA_SHARE_PATHS` 下发（多路径为冒号分隔，`${TRIM_DATA_SHARE_PATHS%%:*}` 取第一个），也可经 `/var/apps/{appname}/share/<子目录>`（包内 `share/` 链接）访问；在飞牛「文件管理 → 应用文件」可见。`permission` 的 `rw` 用户名必须与 `privilege.username` 完全一致（`imi_lan`）。
3. **授权目录**：manifest 字段 `disable_authorization_path` 为 `true` 才隐藏应用设置里的「授权目录」；本应用未设置该字段（默认可授权）。用户添加的授权目录经环境变量 `TRIM_DATA_ACCESSIBLE_PATHS` 提供。应用也可调用开放 API 查询/删除（Scope `trim.file.sharedAccess` / `trim.file.userAccess`，Unix Socket `/var/run/trim_open_gateway_apiscope.socket`，Bearer `TRIM_API_TOKEN`），或前端用 `@trimjs/web-app` 的 `pickSharedFile` / `pickUserFile`（要求 `micro_app=true`、系统 ≥1.2.0401、App ≥1.34.0，并通过 `openAppAuth` 回调）。
4. **生命周期目录**：`TRIM_APPDEST` 程序；`TRIM_PKGETC` 配置；`TRIM_PKGVAR` 持久运行数据（`/volN/@appdata/imi-lan`，系统托管、不可见）；`TRIM_PKGHOME` 用户数据；`TRIM_PKGTMP` 临时；脚本不得硬编码 `/vol1` 等卷号。
5. **服务模型**：`cmd/main start|stop|status` 幂等；服务端口模式不继承 NAS 登录态，因此本应用自建 Basic/Cookie 密码网关。端口放行由 manifest `service_port` + `checkport` 表达。
6. **页面路径展示**：官方建议应用页面不要把 `/vol1/...` 内部路径直接呈现给用户（可用 `trim.file.convertPath` 转语义路径，需要 Scope `trim.file.path`）。本应用自托管、不接入统一网关，V1 设置页用「应用文件 · 录像 / 已授权目录 / 应用数据目录」标签 + 末尾目录名展示，不展示内部卷路径；下载/说明文档里给出「文件管理 → 应用文件」入口。
7. **桌面端/手机端不在飞牛体系内**：PC/Mac 无上述 ACL 约束（单机单用户），但仍沿用同一路径校验与写探测代码路径（由 `allowAnyDir` 选项控制）。

## Global Constraints

- 不修改 go2rtc 及其 10 个补丁；录制只消费本机 `127.0.0.1:8554` 的 RTSP。
- 不新增对摄像头的直连：一路摄像头只由 go2rtc 维持上游连接，直播 / 录像 / 多端观看共享。
- 不随包分发 GPL 组件：ffmpeg 必须是 LGPL 构建（`-version` 输出的 configuration 不得含 `--enable-gpl`），并更新 `THIRD_PARTY_NOTICES.md`；ffmpeg 仅作为独立可执行文件被 exec 调用（非链接）。
- 录像接口一律挂在已有鉴权之后（fnOS：Cookie/Basic 密码；桌面 sidecar：`-app-token`）；不得直接把录像目录交给 `http.FileServer`；所有路径参数做白名单 + 前缀校验，禁止符号链接逃逸。
- **fnOS 下录像目录只能取自已授权的候选集合**（`data-share` / `TRIM_DATA_ACCESSIBLE_PATHS` / `TRIM_PKGVAR/recordings`），不接受手填任意路径；桌面端由 `-recording-allow-any-dir` 放开为「绝对路径 + 写探测 + 系统目录黑名单」。
- 同源写操作（PUT/DELETE）必须过 `sameOrigin(r)`；请求体 `MaxBytesReader` 限制；桌面 sidecar 跨源调用仅放行配置的精确回环源（`-cors-origin`）并携带凭据。
- 日志与错误响应禁止输出含凭据的流 URL（`xiaomi://user:token@...`）；go2rtc `/api/streams` 的源地址只做哈希/变更判断。
- 不得误删用户已有文件：清理只针对 `<dir>/<camera>/` 下符合 `^\d{8}-\d{6}\.mp4$` 的分片，且永不删除正在写入的当前分片；卸载 / 升级默认保留录像。
- `web/` 是构建产物，只改 `web-app/src/`，发布走 `npm run build:release`；产物文件名约束不变（`index.html` / `app.js` / `style.css`）。
- HeroUI v3：无 Provider、compound 组件、`onPress`；修改组件前按 `heroui-react` skill 核对已安装版本的 API。
- 真机地址 / 账号 / 密码只存在于仓库外 `C:\Users\pigstrong\.qoder\imi-lan\fnos.local.md`，禁止写入仓库（含本计划、提交信息、测试夹具）。
- 本地构建命令：`python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe`；网关测试：`cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./...`；前端：`cd web-app && npm test`；端到端验证必须换高位 CDP 端口（`VERIFY_CDP_PORT=19555 npm run verify`，先 `npm run build:release` 且 19841 空闲）。

---

## 设计稿

### 1. 数据流与进程边界

```text
摄像头 ──MISS──> go2rtc（既有，单连接）──RTSP 127.0.0.1:8554/<name>──> ffmpeg(每路一个子进程, -c copy)
                      │                                                      │
                      └── WebRTC/WS ──> 浏览器直播                              └─> <dir>/<name>/YYYYMMDD-HHMMSS.mp4
                                                                                       │（不经静态文件路由，只走鉴权 API）
浏览器 UI ── GET/PUT/DELETE /recording/* ──> imi-gateway（录制管理器：监督、索引、保留、鉴权下载）
```

- fnOS：网关常驻，录制管理器随 1984 网关启动；网关退出则全部录制停止。
- 桌面：Electron 额外拉起 `imi-gateway -recording-only` 侧车（仅录制 API + health），与 go2rtc（19840）并列；Go 二进制 Windows / macOS 交叉编译复用同一代码（平台差异封装在 `recording_proc_<os>.go`）。
- ffmpeg 只做封装不转码（`-c:v copy`），CPU 占用可忽略；H.264 / H.265 都能落 mp4。
- 音频 V1 不录（`-an`）：小米流音轨多为 G.711/PCMA，mp4 容器不直接支持，转码会引入 CPU 与复杂度，留到后续里程碑。

### 2. 录制链路

- 输入：`rtsp://127.0.0.1:8554/<url.PathEscape(name)>`，`-rtsp_transport tcp`，加 RTSP 超时选项（具体选项名以实现时的固定 ffmpeg 实测为准：`-timeout` 微秒）。
- 输出：每路一个独立目录，按 `-strftime 1` 命名 `%Y%m%d-%H%M%S.mp4`（本地时区）；`-reset_timestamps 1`；`-f segment -segment_time <segment_secs>`，默认 300 秒。
- 分片在关闭时才写完整 `moov`；进程被强杀时最后一片可能不可播放（已知限制，其他分片不受影响）。下载走 `http.ServeContent` 支持 Range，可播放已关闭的分片；`+faststart` 是否在 segment muxer 下生效在真机任务中实测，不生效则接受 moov 在尾部（Range 已可播）。
- 画质切换（前端 `PUT /api/streams` 改子码流 `subtype`）会让 go2rtc 重启 producer，录制随之断流。监督器每 5s 轮询 `/api/streams`：源地址变化 → 对当前 ffmpeg 发 SIGINT（优雅收尾当前分片）→ 用新源重新拉起；不看 URL 内容，只比较摘要。若 `/api/streams` 暂不可达则保持录制，不主动杀进程。
- 断流 / 异常退出：指数退避重启 `2s → 5s → 10s → 30s`，稳定运行 ≥60s 后重置；连续失败在状态里暴露 `last_error` 与 `restarts`。
- 录制源与转码共存：若用户在直播里开启服务端转码，`PUT /api/streams` 会写入两条 producer；Task 1 必须确认从 RTSP 拉到的仍是原码流而不是转码流。若实测命中转码流，按顺序采用退路：① RTSP URL 加 go2rtc 的编码过滤查询参数（实测可用写法）；② 网关在 go2rtc 注册隐藏流 `_rec_<name>` 指向原始 `xiaomi://` 源（代价是摄像头多一条连接，仅在①不可行时采用，并记录机型限制）。

### 3. 存储、权限与 fnOS 落盘（按官方资源模型修订）

**目录布局**

```text
<dir>/<camera>/YYYYMMDD-HHMMSS.mp4
$TRIM_PKGETC/recording.json            # 设置，0600，tmp+rename 原子写
```

**fnOS 候选目录（网关启动时解析，`dir` 设置只能是其中之一，空 = 第一个）**

| 优先级 | 来源 | 典型位置 / 展示 | 权限来源 | 说明 |
| --- | --- | --- | --- | --- |
| 1 | `data-share` 声明的共享目录（`TRIM_DATA_SHARE_PATHS`） | `/volN/@appshare/imi-lan/recordings`（「文件管理 → 应用文件」可见） | 系统安装时创建并自动授予 `imi_lan` ACL | **默认录像位置**；`fpk/config/resource` 新增声明；卸载/升级保留 |
| 2 | 用户/管理员在应用设置添加的「授权目录」（`TRIM_DATA_ACCESSIBLE_PATHS`） | 用户选定目录 | 用户授权后系统授予应用 ACL | 可选，用于放到已有共享文件夹；只读/不可写目录由写探测拒绝 |
| 3 | 应用数据目录（`$TRIM_PKGVAR/recordings`） | `/volN/@appdata/imi-lan/recordings`（系统托管、文件管理不可见） | 应用用户自有 | 仅当 1/2 均不存在时兜底（旧系统 / data-share 未生效） |

- 解析规则（Go，可单测）：读取 `TRIM_DATA_SHARE_PATHS`、`TRIM_DATA_ACCESSIBLE_PATHS`（冒号分隔，去空、`filepath.Clean`、去重、必须为已存在目录）；加上 `-recording-dir` 值（fnOS 传 `$TRIM_PKGVAR/recordings`）；加上 flag `-recording-candidate`（桌面端传入）。设置页只展示标签 + 目录 basename，不展示 `/volN/...` 内部路径；保存时后端按候选集合规范化比对，非候选一律 400。
- `config/resource` 变更（`fpk/config/resource`）：

```json
{
  "port-config": { "protocol-file": "imi-lan.sc" },
  "systemd-unit": {},
  "data-share": {
    "shares": [
      { "name": "imi-lan/recordings", "permission": { "rw": ["imi_lan"] } }
    ]
  }
}
```

  （`permission.rw` 用户名必须与 `fpk/config/privilege` 的 `username: imi_lan` 完全一致；若真机确认省略 `permission` 也会自动授权应用用户，则以实测为准并记录。）`data-share` 由 fnOS 在**安装时**创建；现有安装升级后是否补建需真机确认——未生效时自动回退到 `$TRIM_PKGVAR/recordings`，功能仍可用。`cmd/main` 不硬编码 `/vol1`，全部取自环境变量。

- **不使用**以下方式（记录理由，避免后续返工）：
  - 手填任意 `/vol` 路径：应用包用户无权限，且违背最小授权原则；
  - V1 不接入 `@trimjs/web-app` 目录选择器：需 manifest `micro_app=true`、系统 ≥1.2.0401、App ≥1.34.0，且同一份 web 构建要同时服务桌面/安卓/网关，引入宿主检测与授权回调复杂度；官方「应用设置 → 授权目录」+ `data-share` 已满足需求。作为后续增强（M2+）单列。
  - 不通过开放 API（`trim.file.*`）做 ACL 复核：本应用页面不代理其他 NAS 用户的文件访问，录制定位在应用自己可写的目录，权限边界由系统安装授权 + 进程身份决定。

**保留与保护**

- 保留策略：`retention_days`（默认 7，范围 1–90）+ `max_bytes`（0 = 不设上限）。每 5 分钟与启动时清理：先按时间删旧分片，再按容量从最旧删到上限以下；跳过当前正在写的文件（`activeName`）。
- 磁盘保护：录制目录所在文件系统剩余 < 1 GiB 时停掉全部录制并置全局低空间状态，剩余回升到 > 2 GiB 后自动恢复（滞回）。每 60s 检查。写探测 / 目录失效（离线、只读）时状态报错并停止该目录下的录制，待恢复后重新探测。
- 存储估算（写入 fpk/README 与设置页提示）：子码流 0.5–1 Mbps ≈ 5–11 GB/天/路，主码流 2–4 Mbps ≈ 22–43 GB/天/路。

### 4. 容量 / 并发模型

- 每路一个 ffmpeg 子进程；同一路不论几端观看，go2rtc 只维持一条摄像机连接（与只有一端观看时相同）。
- 录制不限制路数，由 `enabled` 总开关 + 每路 `cameras[name].enabled` 控制；开关变更即时生效（无需重启网关 / go2rtc）。
- 摄像头流列表来自 go2rtc `/api/streams`（双摄副镜头 `*_ch2` 也是独立流名，可各自开关）。

### 5. API 契约（均要求已登录；写在 `/recording/*` 而非 `/api/*`，避免与 go2rtc 反代前缀冲突）

| 方法与路径 | 说明 | 成功响应 |
| --- | --- | --- |
| `GET /__imi/health` | fnOS：扩展 `"recording": true/false`；桌面 sidecar：`{ok,service:"imi-gateway",recording:true,auth:false}` | 200 JSON |
| `GET /recording/status` | `{available, ffmpeg_version, enabled, dir, dir_label, dirs:[{id,label,path,supported}], dir_writable, free_bytes, total_bytes, usage_bytes, disk_low, cameras:[{name, enabled, state, since, last_error, restarts, active_file}]}`；`state ∈ recording/idle/backoff/error/disabled` | 200 |
| `GET /recording/settings` | 持久化设置 + 解析后的有效 `dir` | 200 |
| `PUT /recording/settings` | body（JSON，≤64KB）：`{enabled?, dir?, segment_secs?, retention_days?, max_bytes?, cameras?:{name:bool}}`；`dir` 必须是候选之一（fnOS）或合法可写绝对路径（桌面）；非法 400；不可写 409 | 200 `{ok:true}` |
| `GET /recording/files?camera=<name>&date=YYYYMMDD?` | 不带 camera 返回各摄像头汇总 `{cameras:[{name,count,bytes}]}`；带 camera 返回 `{files:[{name,start,size,duration?}]}` 按 start 倒序；`duration` 为相邻分片时间差（最后一片可缺省） | 200 |
| `GET /recording/file?camera=&name=[&inline=1]` | 下载（`attachment`）或内联播放（`inline=1`）；`http.ServeContent` 支持 Range / If-Modified-Since | 200 / 206 |
| `DELETE /recording/file?camera=&name=` | 删除单个分片（仅已关闭文件；当前活动分片 409） | 204 |

- 错误统一 JSON `{"error":"..."}`；方法不符 405。`camera` 白名单 `^[A-Za-z0-9_.-]{1,64}$`（拒绝 `.` 开头），`name` 严格 `^(\d{8})-(\d{6})\.mp4$`。
- 桌面 sidecar 额外：`OPTIONS` 预检在 token 校验之前对允许的 `-cors-origin` 回 204 + CORS 头；所有响应带 `Access-Control-Allow-Credentials: true` 与精确 `Access-Control-Allow-Origin`（仅当 Origin 等于配置值），`Vary: Origin`。

### 6. 设置模型与默认值

```json
{
  "enabled": false,
  "dir": "",
  "segment_secs": 300,
  "retention_days": 7,
  "max_bytes": 0,
  "cameras": { "cam_448549397": { "enabled": false } }
}
```

- `dir` 为空表示使用候选列表第一个（fnOS：data-share 目录；桌面：默认「视频/IMI-LAN」）。
- `segment_secs` 60–3600；`retention_days` 1–90；`max_bytes` ≥ 0。
- 配置文件缺失视为默认（未启用）；文件损坏时改名为 `recording.json.bad.<ts>`、记录日志并按默认启动，不阻塞网关。
- `PUT /recording/settings` 修改 `dir` 时，若处于启用态，先停全部录制、切换目录、重新校验写探测后再拉起。
- 仅候选目录之一时可被选为 `dir`；候选列表变化（如用户撤销授权目录）导致当前 `dir` 不再合法时，录制停止并在状态中报告 `dir_writable=false` + 明确错误，**不自动写回兜底目录**，等用户在设置页重新选择。

### 7. 桌面端（Part B）设计

**进程与入口**

- Electron 现有链路保持不变：go2rtc（19840，回环）继续提供页面静态文件、`/api/*`、`/ptz` 等，所有既有桌面行为零改动。
- 新增侧车：`imi-gateway(.exe) -recording-only -no-auth -app-token <随机> -instance-id <随机> -listen 127.0.0.1:0 -port-file <userData>/recording-port.txt -recording-config <userData>/recording.json -recording-dir "<默认录像目录>" -recording-allow-any-dir -ffmpeg "<app 资源目录>/ffmpeg(.exe)" -go2rtc "http://127.0.0.1:<API_PORT>"`。
  - `-recording-only` 只注册 `/recording/*` 与 `/__imi/health`；不注册静态页、`/api` 反代、`/qr`、`/ptz`；不要求 `-static`。
  - `-listen 127.0.0.1:0` 由系统分配端口，绑定后把实际 `127.0.0.1:<port>` 原子写入 `-port-file`（先写 `.tmp` 再 rename）；Electron 轮询该文件（超时 5s 报错）。
  - 默认录像目录：`path.join(app.getPath('videos'), 'IMI-LAN')`（Windows `视频\IMI-LAN`，macOS `~/Movies/IMI-LAN`），启动时 `mkdir -p`；应用退出不删。
- 鉴权与跨源：
  - Electron 读到端口后，通过 `session.defaultSession.cookies.set({url:'http://127.0.0.1/', name:'imi_app', value:token, httpOnly:true})` 写 Cookie（Cookie 不区分端口，同主机 `127.0.0.1` 下页面访问侧车自动携带）。
  - `appUrl()` 追加 `&recBase=http://127.0.0.1:<port>&recording=1`；网页 `lib/recording.js` 取 `recBase` 作为 `/recording/*` 前缀，所有 fetch 加 `credentials: 'include'`；`<video src>` / 下载链接直接指向该前缀（Cookie 自动携带，不把 token 放 URL）。
  - 侧车启动带 `-cors-origin "http://127.0.0.1:<API_PORT>"`；仅该 Origin 获 CORS 放行。`-recording-only` 模式要求 `-no-auth` 且 `-app-token` 非空，否则启动失败退出。
- 目录选择（桌面）：设置页「录像」在桌面显示「选择文件夹…」按钮，走 preload 暴露的 `window.imiDesktopRecording.pickDir()`（`dialog.showOpenDialog({properties:['openDirectory','createDirectory']})`）返回绝对路径，前端直接 `PUT /recording/settings {dir}`；后端因 `-recording-allow-any-dir` 做「绝对路径 + 系统目录黑名单（`C:\Windows`、`C:\Program Files`、`/System`、`/usr`、`/bin` 等）+ 写探测」。所选目录持久化在 `recording.json`，下次启动以它为实际 `dir`（默认目录始终保留在候选首位）。

**桌面 ffmpeg 与生命周期**

- Windows x64：BtbN `FFmpeg-Builds` 带日期 tag 的 `win64-lgpl` 构建（固定 URL + SHA256），解压 `ffmpeg.exe` 放 `desktop/vendor/ffmpeg.exe`，electron-builder `extraFiles` 复制到安装目录（与 `go2rtc.exe` 同目录，随 `process.resourcesPath`/exe 目录解析，沿用 main.js 现有 `ROOT` 逻辑）。
- macOS arm64：macOS 无 BtbN LGPL 构建；使用 `dfloresc/ffmpeg-macos-builds` 固定 release tag 的 `ffmpeg-<ver>-lgpl-macos-arm64.tar.xz`（归档含 `LICENSES/` 与 `BUILDINFO.txt`，SHA256 锁定，LGPL-2.1+，不含 x264/x265），只取 `ffmpeg` 放 `desktop/vendor/ffmpeg`；`THIRD_PARTY_NOTICES.md` 记录来源与许可。DMG 为 ad-hoc 签名，`afterpack.js` 需同时 ad-hoc 签名 `Contents/Resources/ffmpeg` 与 `imi-gateway`（`codesign --force --sign -`），否则 Gatekeeper 可能拦截子进程。
- 跨平台子进程收尾（`recording_proc_<os>.go`）：
  - Linux（fnOS）：`Setpgid` + `Pdeathsig: SIGTERM` + 按进程组发信号（已有设计）。
  - Windows：进程级 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），网关退出/崩溃时由内核终止所有 ffmpeg；依赖 `golang.org/x/sys/windows`（仅 windows 文件 build tag 引入）。
  - macOS：`Setpgid`，终止按进程组发 SIGINT→SIGKILL；无 `Pdeathsig`，网关每次启动/更新 ffmpeg 时将 `{camera,pid,started}` 写入 `<recording-config 同目录>/recorder.pids.json`；Electron 在启动时与侧车异常退出后读取该文件，校验 cmdline 含随包 ffmpeg 路径的残留 PID 并清理。
- Electron 侧车管理：应用启动（引擎就绪后）拉起；`before-quit` 先请求侧车 `POST /__imi/shutdown`（或 SIGTERM），等待其收尾 ffmpeg（≤8s），超时强杀；运行中每 5s 探活 `/__imi/health`，异常退出按 2s/5s/10s/30s 重启（日志写 `LOG_DIR/gateway.log`）。`-recording-only` 不监听局域网（固定 `127.0.0.1`）。
- 没装/丢失 ffmpeg 或侧车启动失败：桌面仍正常播放直播，只是「录像」tab 内提示不可用；不影响既有功能。

### 8. 前端交互

- 能力解析（`lib/recording.js` 导出 `recordingSupport()`）：
  - 若 URL 带 `recBase` 且 `recording=1` → 桌面模式：`{base: recBase, desktop: true}`；
  - 否则若 `gatewayCapability('recording') === true`（`/__imi/health`）→ fnOS 模式：`{base: '', desktop: false}`；
  - 否则 `null`（不显示任何录像 UI、不发录像请求）。
- 「设置 → 录像」tab（仅 `recordingSupport()` 非空时可见）：
  - 状态区：可用性（ffmpeg 版本 / 不可用原因）、存储位置当前值、剩余空间 / 已用空间；
  - 总开关（`Toggle`）；
  - 存储位置：fnOS 用单选/分段展示候选目录标签（应用文件·录像 / 已授权目录 / 应用数据目录）；桌面显示当前目录 +「选择文件夹…」按钮；
  - 分片时长（1/5/10/30 分钟）、保留天数、容量上限（GB，0=不限）；
  - 摄像头开关列表（来自 `/recording/status` 的 `cameras`）；
  - 「查看录像文件」按钮 → 打开 `RecordingDrawer`。
- `RecordingDrawer`：摄像头 chips → 日期 chips → 文件列表（开始时间、大小、时长）→「播放」（内联 `<video controls src=...&inline=1>`）、「下载」、「删除」（复用 `ConfirmDialog`）。播放 `onError` 提示「浏览器不支持该编码，请下载后用播放器打开」（H.265 常见）。空态提示「该日期没有录像」。
- 录制指示：轮询 `/recording/status`（15s，页面隐藏暂停），`state==='recording'` 的流在 `CameraCard` 显示红点（`aria-label="录制中"`）；仅在 `recordingSupport()` 非空时轮询。
- 所有触屏 / TV 按钮 ≥44px；文案中文；不新增前端依赖。

### 9. 非目标（明确不做或后续里程碑）

- **移动侦测 / 画面变动才录像（2026-12-20 用户确认：先做连续录像，功能落地后再单独立项）**：`motion` 模式（网关低帧率灰度帧差分析器 + 触发录制 / 预录环形缓冲 + 事件索引与时间轴）不在本计划 Task 内。本计划的设置 JSON 已按每路 `cameras[name]` 结构化，后续加 `mode: "continuous" | "motion"` 与侦测参数即可扩展；当前 UI 文案与文档不要提前承诺该能力。
- 安卓 APK / Android TV：不打包 ffmpeg、不显示录像 UI（用户已确认「手机端就算了吧」）。
- 音频录制、H.265 服务端转码回放、定时计划、时间线对齐、fMP4 防强杀截断、群晖 DSM 打包。
- fnOS 内嵌 `@trimjs/web-app` 目录选择器 / 开放 API ACL 联动（`micro_app`）作为后续增强。
- 桌面端 24 小时后台录制（应用窗口/进程退出即停止；需要常开仅桌面版的场景不承诺）。

---

## File Structure

**Part A（fnOS）**

- Modify: `fpk/gateway/main.go` — flags（`-ffmpeg`、`-recording-config`、`-recording-dir`、`-recording-candidate`、`-recording-allow-any-dir`、`-recording-only`、`-port-file`、`-cors-origin`）、health 字段、装配与优雅关闭
- Create: `fpk/gateway/recording.go` — 管理器装配、`/recording/*` 路由与 HTTP handlers、CORS 预检
- Create: `fpk/gateway/recording_settings.go` — 设置结构、默认值、校验（候选目录解析 / allowAnyDir）、原子读写、写探测
- Create: `fpk/gateway/recording_files.go` — 分片索引、保留清理、磁盘统计、安全路径解析
- Create: `fpk/gateway/recording_ffmpeg.go` — ffmpeg 探测与参数构造（纯函数）
- Create: `fpk/gateway/recording_supervisor.go` — 每路监督器、退避重启、go2rtc 源变更轮询
- Create: `fpk/gateway/recording_proc_linux.go` / `recording_proc_windows.go` / `recording_proc_darwin.go` / `recording_proc_other.go`
- Create tests: `fpk/gateway/recording_settings_test.go`、`recording_files_test.go`、`recording_ffmpeg_test.go`、`recording_supervisor_test.go`、`recording_http_test.go`、`recording_sidecar_test.go`
- Modify: `fpk/config/resource` — 新增 `data-share`
- Modify: `fpk/cmd/main` — 透传新参数、stop 兜底清理残留 ffmpeg
- Modify: `fpk/build.py` — 固定版本 LGPL ffmpeg（Linux x64）下载/校验/打包；执行 ffmpeg runtime 校验
- Modify: `THIRD_PARTY_NOTICES.md`、`README.md`、`fpk/README.md`、`AGENTS.md`（许可、录像位置、卸载保留、并发行为）
- Create: `web-app/src/lib/recording.js`、`web-app/scripts/recording.test.mjs`
- Create: `web-app/src/components/RecordingDrawer.jsx`
- Modify: `web-app/src/lib/api.js`、`web-app/src/components/SettingsDrawer.jsx`、`web-app/src/components/CameraCard.jsx`、`web-app/src/components/dashboard.css`（或新增 `recording.css`）
- Modify: `web-app/scripts/verify/mock-server.mjs`、`web-app/scripts/verify/run.mjs`

**Part B（桌面端）**

- Modify: `desktop/main.js`、`desktop/preload.js`
- Modify: `desktop/package.json`（`extraFiles` / `extraResources` 增加 `imi-gateway` 与 ffmpeg）
- Modify: `desktop/scripts/afterpack.js`（mac ad-hoc 签名子进程）
- Modify: `fpk/gateway/go.mod`（`golang.org/x/sys`，仅 Windows 文件引用）
- Create/modify: `desktop/scripts/prepare-vendor.js`（或复用 `.github/workflows/release.yml` 中 dmg/win-exe job 的 Prepare vendor 步骤）— 获取固定哈希的 Windows / macOS LGPL ffmpeg、交叉编译 `imi-gateway`
- Modify: `.github/workflows/release.yml`（`dmg` / `win-exe` 的 Prepare vendor 增加 ffmpeg 与 gateway）
- Modify: `AGENTS.md`、`README.md`、`THIRD_PARTY_NOTICES.md`（桌面 vendor 四件→增加 ffmpeg/gateway、桌面录像说明）

## 进展记录

- 2026-12-20 v1：方案 A 初稿（假定可手填 `/vol` 路径、仅 fnOS）。
- 2026-12-20 v2（本版）：按飞牛应用开放平台文档修订存储与权限模型——新增 `data-share` 共享目录声明作为默认录像位置，只允许候选目录（`TRIM_DATA_SHARE_PATHS` / `TRIM_DATA_ACCESSIBLE_PATHS` / `TRIM_PKGVAR/recordings`）；新增 Part B Windows/macOS 桌面端适配（回环 `-recording-only` 侧车、桌面 ffmpeg 分发、跨平台子进程收尾），明确安卓不做。待执行。
- 2026-12-20 v3：用户确认范围收敛——**第一步只做连续录像**；「画面变动才录像（移动侦测事件录制）」功能上线后再单独立项/补充计划（设计要点已记录在 §9；当前设置结构预留按路扩展空间，本计划不实现、不提前在 UI/文档承诺）。Task 1–14 范围不变，待执行。
- 2026-12-20 执行（分支 `feat/nas-recording`）：
  - Task 1（部分完成）：选用 BtbN `autobuild-2026-12-20-12-53` 的 linux64 LGPL 归档（`N-130365-g34cdb7c1ee`，SHA256 `b4841a74…` 已实测匹配；解出 ffmpeg 147MB，fpk 从 11.4MB 增至 70.4MB）。二进制配置为 `--enable-version3`、无 `--enable-gpl`/`--enable-nonfree`、`--disable-libx264/--disable-libx265` → **LGPL-3.0-or-later**；`fpk/build.py` 已加默认打包、SHA 校验、ELF/禁用标志检查、`--ffmpeg` 覆盖、`--no-ffmpeg` 调试；`--reuse-source` 打包验证通过（含 `bin/ffmpeg` + `bin/ffmpeg.LICENSE.txt`）。Windows 宿主跳过 Linux runtime 能力检查（log 注明）；**待办：Linux 环境/CI 自动执行 `-version/-demuxers/-muxers/-protocols` 检查；真机/g0162rtc 环境实测 RTSP 拉流与转码开启时是否命中转码源**（见 Task 1 Step 1 后半）。附带发现：go2rtc 转码默认依赖 libx264，而 LGPL 构建禁用 libx264/x265；开启 `ffmpeg:` 转码兜底时需实测或文档说明。`THIRD_PARTY_NOTICES.md` 已更新；`AGENTS.md` 本机已改但该文件被 `.gitignore` 忽略不入库。
  - Task 2 完成（`9e1eb7e`）：`recording_settings.go` + 测试（13 个用例/子用例）——默认值、校验、损坏备份、0600 原子写、`parseEnvCandidates`（`filepath.SplitList` 兼容 Linux 冒号与 Windows 分号、跳过不存在/重复、标签区分应用文件/已授权/应用数据）、`resolveSettingsDir`（fnOS 仅候选集合；桌面 `allowedAnyDir` 黑名单；写探测）；`go test` 全绿。
  - Task 3 完成（`d9ecd5e`）：`recording_files.go` + 测试——分片命名解析、倒序列表、`prunableSegments`（保留天数 + 全局容量参数、永不删 active/未来分片、最旧优先）、`dirUsageBytes`、`segmentFilePath` 白名单+符号链接拒绝；`go test` 全绿。
  - 备注：Task 3 的 `recordingSegment` 额外带 `Camera` 字段，供 Task 5/6 做跨摄像头全局容量清理。
- 2026-12-20 连续实现（用户许可自主推进；分支 `feat/nas-recording`）：
  - Task 4 完成（`f34a010`）：`recording_ffmpeg.go`（ffmpeg 探测/分段参数/RTSP URL 构造）+ `recording_proc_{linux,darwin,windows,other}.go`（Linux 进程组/Pdeathsig；macOS 进程组；Windows 原生 syscall Job Object `KILL_ON_JOB_CLOSE`，零新 Go 依赖 + `TestWindowsJobKillsChildOnClose` 实测通过；`diskFreeBytes` 三平台实现与 `go vet`/三平台交叉编译通过）。
  - Task 5 完成（`d1777b1`）：`recording_supervisor.go` 事件循环管理器（启动/停录/退避重启/稳定重置/源摘要变化重启/目录与分片时长变更重启/流移除转 idle/`/api/streams` 失败保持运行/磁盘低停录滞回恢复/保留清理与活动分片识别/错误与日志脱敏/`fullSnapshot`）+ 测试（`recording_file.go` 增 `prunableSegmentsEx` 支持多摄像头活动分片）。
  - Task 6 完成（`907c50d`）：`recording.go`（`/recording/status|settings|files|file`、PUT 同源检查/字段校验/候选目录限制/写探测、Range 下载、活动分片删除 409、路径穿越拒绝、摘要汇总与时长推算）+ `main.go` flags/路由/health `recording`/优雅关闭 + `recording_http_test.go`。
  - Task 7 完成（`33ba2fc`）：`fpk/config/resource` 新增 `data-share`（`imi-lan/recordings`，`permission.rw:["imi_lan"]`）；`cmd/main` 传 `-ffmpeg/-recording-config/-recording-dir` 并加 stop 兜底清理 `${APP}/bin/ffmpeg`；`uninstall_callback` 注释与 `fpk/README.md` 录制章节。
  - Task 8-9 完成：前端 `api.js` 能力缓存、`lib/recording.js` + `scripts/recording.test.mjs`（6 组用例全绿）、`RecordingPanel.jsx`（设置→录像）、`RecordingDrawer.jsx`（摄像头/日期筛选、列表、播放/下载/删除、编码降级提示）、`CameraCard` 录制红点 + `Dashboard` 轮询、`recording.css`、mock-server 录像接口与 `s_recording` 场景；`npm test`（100+6）全绿，`npm run build:release` 更新 `web/`，`VERIFY_CDP_PORT=19555 npm run verify` 全量通过（含 `s_recording`）。
  - 真机热部署验证（飞牛 192.168.2.2；先备份 257MB；`appcenter-cli stop/start imi-lan` + 覆盖 `server/imi-gateway`、`bin/ffmpeg`、`cmd/main`、`config/resource`、`www/`）：health 返回 `"recording":true`；PUT 开启 `cam_712371960`（60s 分片）后网关拉起 ffmpeg；生成 `20261221-000028.mp4`（hevc 2304x1296，62.32s，1.35MB）与停录后 `20261221-000138.mp4`（28.9s，可播）；files API 返回时长 70s；Range 206、`attachment`/`inline` 正确；活动分片 DELETE 409、已关闭分片 DELETE 204 且文件移除；路径穿越 400；停录时 ffmpeg 优雅收尾退出。录像为原始 H.265，**确认未命中转码 producer**（转码开启时 RTSP 默认返回 xiaomi 原源）。注意：`cam_448549397` 等 3 路当时 UDP 超时离线，`cam_712371960` 可录但会中途断流后自动续录；`data-share` 真实安装创建/ACL 未验证（热部署只覆盖了 resource 文件，候选目录当前仅「应用数据」）；磁盘低、保留清理、应用中心卸载等真机项仍待 Task 10 补验。
  - 2026-12-20 真机验证（飞牛 192.168.2.2，经 SSH 临时上传到 /tmp 与 home，测完已清理）：
    - 随包 LGPL ffmpeg 在 fnOS 上可执行（`ffmpeg version N-130365-g34cdb7c1ee-20261220`），`rtsp` demuxer、`mp4`/`segment` muxer、`tcp`/`rtp` 协议齐全；H.264 编码器有 `libopenh264` 与硬件编码器（无 `libx264`/`libx265`）。
    - 经 go2rtc API 临时注册 `_imi_rtsp_test`（`ffmpeg:virtual?video=testsrc2&size=640x360#video=h264`），用随包 ffmpeg 从 `rtsp://127.0.0.1:8554/_imi_rtsp_test` 以 `-c:v copy -f segment -segment_time 4` 录 12 秒：生成 3 个 mp4，`ffprobe` 均为 h264 640x360，时长 5.96 / 4.00 / 2.12s（按关键帧切分，首片略长）；删除测试流后原 4 路 stream 配置无差异。日志出现一次 `Timestamps are unset in a packet... deprecated` 警告（虚拟源场景），输出正常。
    - **真实摄像头流当前在飞牛上拉起失败**：go2rtc 日志 4 路均报 `/v2/device/miss_get_vendor: 401 Unauthorized`（疑似小米登录 token 失效，需要重新扫码）；因此真实机型 RTSP 拉流与「转码开启时命中哪个 producer」仍未真机确认。代码阅读结论：RTSP 默认 `default_query = video&audio`（无编码限制），`addConsumer` 按 producer 顺序取首个匹配，xiaomi 源排首位时应命中原始 H.265 流（待真机确认）。
    - 尚未安装整包 fpk：Task 1–3 阶段录像管理器与 `/recording/*` 路由未接线，替换整包不会产生可测新功能；等 Task 6/7 完成再热部署整包验收。

---

## Part A：fnOS 实现

### Task 1: 验证 ffmpeg 候选并接入 fpk 构建

**Files:**
- Modify: `fpk/build.py`（`FFMPEG_VERSION` / `FFMPEG_URL` / `FFMPEG_SHA256`、下载解压缓存、`verify_ffmpeg()`、`--no-ffmpeg`）
- Modify: `THIRD_PARTY_NOTICES.md`、`AGENTS.md`

**Interfaces:**
- Produces: `fetch_ffmpeg(build_dir: Path) -> Path`（缓存复用 + SHA256 校验）
- Produces: `verify_ffmpeg(path: Path) -> None`（x86_64 ELF；Linux 宿主执行 `-version` / `-demuxers` / `-muxers` / `-protocols` 校验）
- Produces: `--no-ffmpeg`（仅本地调试）

- [ ] **Step 1: 选定并实测 Linux x64 LGPL 构建（结论写回进展记录）** — 资产选定/SHA/非 GPL 配置已在 Windows 侧核对（见进展记录）；**剩余**：Linux runtime 能力检查（CI fpk job 自动执行）与该验证（a）RTSP 拉流 /（b）转码开启时实际 producer。

下载带日期 tag 的 BtbN LGPL 归档（`linux64-lgpl`，不要用 rolling latest），记录版本 / URL / SHA256 写入 `fpk/build.py`。在 Linux 环境执行：

```bash
./ffmpeg -hide_banner -version
./ffmpeg -hide_banner -demuxers   | grep -E ' rtsp '
./ffmpeg -hide_banner -muxers     | grep -E ' (mp4|segment) '
./ffmpeg -hide_banner -protocols  | grep -E ' (tcp|rtp) '
```

Expected：version 行可解析；configuration 无 `--enable-gpl`；`rtsp`、`mp4`、`segment`、`tcp` 均存在。另在真机 / 有 go2rtc 环境验证：(a) `ffmpeg -rtsp_transport tcp -i rtsp://127.0.0.1:8554/<name> -t 5 -map 0:v:0 -c copy -f null -` 出视频；(b) 直播开启服务端转码（`/api/streams` 有两条 producer）时该命令拿到原码流还是转码流 → 决定 §2 是否启用退路 ①/②。

- [x] **Step 2: 实现 ffmpeg 获取与校验**（缓存 `fpk/.build/ffmpeg-<ver>/`；SHA 不符 `die`；宿主 Linux 才执行能力检查，其他平台打印 skip；`verify()` 在未 `--no-ffmpeg` 时要求 `bin/ffmpeg` 存在；`stage_app` 照旧复制到 `app/bin/ffmpeg`；另把归档内 `LICENSE.txt` 作为 `app/bin/ffmpeg.LICENSE.txt` 随包）
- [x] **Step 3: 验证构建**（已实测：默认构建 `--reuse-source` → 70.4MB 含 ffmpeg，SHA256 `53330f48…`；`--no-ffmpeg` → 11.4MB；互斥报错生效；`scripts/check-versions.py` 全绿）

```bash
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --no-ffmpeg
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe
python scripts/check-versions.py
```

Expected：前者打印 ffmpeg 跳过 warning；后者产物含 `bin/ffmpeg`；版本检查退出码 0。

- [x] **Step 4: 合规文档** — `THIRD_PARTY_NOTICES.md` 增加 ffmpeg（**实测为 LGPL-3.0-or-later**：`--enable-version3` 且无 GPL/nonfree、禁用 libx264/x265；来源构建、源码提交链接、独立进程调用、随包 `LICENSE.txt`）；`AGENTS.md` 注明 fnOS fpk 随包附带 LGPL ffmpeg、默认/覆盖/禁用参数（该文件被 gitignore，本地已改）。
- [x] **Step 5: Commit**（已完成，见分支 `feat/nas-recording`；`AGENTS.md` 被 gitignore 不入库）

```bash
git add fpk/build.py THIRD_PARTY_NOTICES.md
git commit -m "build(fpk): bundle pinned LGPL ffmpeg for NAS recording"
```

---

### Task 2: 设置模型、候选目录解析与持久化

**Files:**
- Create: `fpk/gateway/recording_settings.go`
- Create: `fpk/gateway/recording_settings_test.go`

**Interfaces:**
- Produces: `type cameraSetting struct { Enabled bool \`json:"enabled"\` }`
- Produces: `type recordingSettings struct { Enabled bool; Dir string; SegmentSecs int; RetentionDays int; MaxBytes int64; Cameras map[string]cameraSetting }`
- Produces: `type dirCandidate struct { Path, Label string }`
- Produces: `func defaultRecordingSettings() recordingSettings`
- Produces: `func loadRecordingSettings(path string) (recordingSettings, error)`
- Produces: `func saveRecordingSettings(path string, s recordingSettings) error`
- Produces: `func (s recordingSettings) validate() error`
- Produces: `func parseEnvCandidates(shareEnv, accessibleEnv, fallback, labelPrefix string) []dirCandidate`（冒号分隔，去空/去重/必须为已存在目录；fallback 永远追加在末尾且去重）
- Produces: `func resolveCandidate(candidates []dirCandidate, want string) (resolved string, ok bool)`；`func validateWritableDir(dir string) error`；`func allowedAnyDir(dir string) error`（绝对路径 + 系统目录黑名单 + 不在敏感父目录）

- [x] **Step 1: 写失败测试**

- `TestDefaultRecordingSettings`：300 / 7 / 0 / false / 非 nil Cameras。
- `TestValidateRecordingSettings`：`SegmentSecs` 59/3601、`RetentionDays` 0/91、`MaxBytes<0`、非法摄像头名（`..`、`a/b`、`.hidden`）均报错；边界通过。
- `TestLoadMissingReturnsDefaults`；`TestLoadCorruptBacksUp`（坏 JSON → 原文件改名为 `recording.json.bad.*`、返回默认且不报致命错）。
- `TestSaveLoadRoundTrip`：字段名与 §6 一致，写入 0600（Linux 断言权限，Windows 跳过）。
- `TestParseEnvCandidates`：`"/vol1/@appshare/imi-lan/recordings:/vol2/1000/cams"` 拆分去重；不存在的路径被丢弃；fallback 总在列表末尾；标签区分「应用文件 · 录像 / 已授权目录 / 应用数据」。
- `TestSettingsDirMustBeCandidate`：`dir` 为空解析到首个候选；`dir` 等于候选规范化路径通过；`dir=/etc`、候选外子目录、含 `..`、符号链接逃逸（Linux 用例，Windows skip）全部拒绝；`allowAnyDir=true` 时 `/etc`/`C:\Windows` 等黑名单仍拒绝、临时目录通过。
- `TestWritableProbe`：正常目录通过；只读目录（Linux chmod 0555，Windows skip）返回错误。

- [x] **Step 2: 运行测试确认失败**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'RecordingSettings|Candidates|WritableProbe' -v
```

Expected：编译失败。

- [x] **Step 3: 实现**（`validateWritableDir` 用 `os.MkdirAll(dir, 0o750)` + `os.CreateTemp(dir, ".imi-write-test-*")` 写删探测；候选解析用 `filepath.EvalSymlinks` 后再比 `Rel`，避免指向候选外的链接；桌面 `allowAnyDir` 黑名单含 `C:\Windows`、`C:\Program Files*`、`/System`、`/usr`、`/bin`、`/sbin`、`/etc`、`/var` 及其子目录）
- [x] **Step 4: 运行测试确认通过**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'Recording' -v
```

Expected：PASS。

- [x] **Step 5: Commit**

```bash
git add fpk/gateway/recording_settings.go fpk/gateway/recording_settings_test.go
git commit -m "feat(gateway): recording settings with fnOS candidate dir validation"
```

---

### Task 3: 分片索引、保留策略、磁盘保护与安全路径

**Files:**
- Create: `fpk/gateway/recording_files.go`
- Create: `fpk/gateway/recording_files_test.go`

**Interfaces:**
- Produces: `var recordingSegmentRe = regexp.MustCompile(`^(\d{8})-(\d{6})\.mp4$`)`
- Produces: `type recordingSegment struct { Name string; Start time.Time; Size int64 }`
- Produces: `func listRecordingSegments(dir, camera string) ([]recordingSegment, error)`（按 Start 倒序，忽略非匹配文件与子目录）
- Produces: `func prunableSegments(segs []recordingSegment, now time.Time, retentionDays int, maxBytes int64, activeName string) []recordingSegment`
- Produces: `func dirUsageBytes(dir string) (int64, error)`
- Produces: `func segmentFilePath(dir, camera, name string) (string, error)`
- Produces: `func parseSegmentStart(name string, loc *time.Location) (time.Time, bool)`

- [x] **Step 1: 写失败测试**

- `TestParseAndListRecordingSegments`：构造 `20261220-230000.mp4`、`20261220-230500.mp4`、`junk.mp4`、子目录、空文件 → 过滤与倒序、Start 正确。
- `TestPruneRetentionDays`：保留 7 天，8 天前被选中删除，6 天前不删；`activeName` 即使超龄也不删。
- `TestPruneMaxBytes`：总量 300、limit 150 → 最旧优先删到 ≤150；limit 0 不触发。
- `TestPruneNeverDeletesActiveOrFuture`：活动分片与 Start>now 的保留。
- `TestSegmentFilePathTraversal`：`../x.mp4`、`a/b.mp4`、`20261220-230000.mp4.bak`、`2026122-230000.mp4`、camera=`..`/`.hidden`/`a/b` 全部拒绝；合法组合返回 `<dir>/<camera>/<name>`；目标为符号链接（Linux）返回错误。

- [x] **Step 2: 运行测试确认失败**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'TestParseAndListRecording|TestPrune|TestSegmentFilePath' -v
```

Expected：编译失败。

- [x] **Step 3: 实现**（`prunableSegments`：先选超过保留天数的非 active 非未来项，再对剩余项按最旧优先累计超 `maxBytes` 时追加删除；`segmentFilePath` 做白名单 + `Rel` + `Lstat` 普通文件且非符号链接）
- [x] **Step 4: 运行测试确认通过**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'Recording|Prune|Segment' -v
```

Expected：PASS。

- [x] **Step 5: Commit**

```bash
git add fpk/gateway/recording_files.go fpk/gateway/recording_files_test.go
git commit -m "feat(gateway): recording segment index, retention and safe paths"
```

---

### Task 4: ffmpeg 探测、参数构造与平台进程层

**Files:**
- Create: `fpk/gateway/recording_ffmpeg.go`
- Create: `fpk/gateway/recording_proc_linux.go`、`recording_proc_darwin.go`、`recording_proc_windows.go`、`recording_proc_other.go`
- Create: `fpk/gateway/recording_ffmpeg_test.go`
- Modify: `fpk/gateway/go.mod`、`go.sum`（新增 `golang.org/x/sys`，Windows Job Object 用；先 `go get golang.org/x/sys@<pinned>`）

**Interfaces:**
- Produces: `type ffmpegProbe struct { Path string; Version string }`
- Produces: `func detectFFmpeg(explicitPath string) (ffmpegProbe, error)`（explicit → `LookPath("ffmpeg")`；`-hide_banner -version` 3s 超时取首行）
- Produces: `func buildSegmentArgs(ffmpegPath, rtspURL, camera string, outDir string, segmentSecs int) []string`
- Produces: 平台函数：`configureChildProcess(cmd *exec.Cmd)`、`terminateProcess(p *os.Process, grace time.Duration)`（Linux/darwin：进程组 SIGINT→SIGKILL；Windows：`TerminateProcess` 由 Job 兜底）、`diskFreeBytes(path string) (free, total uint64, err error)`（Linux statfs；darwin/Windows 对应实现或返回 unsupported 使磁盘保护在桌面端降级为仅保留策略并记录日志）
- Windows 额外：`newProcessJob() (*processJob, error)` / `(j *processJob) assign(cmd *exec.Cmd) error` / `(j *processJob) close()`（Job Object + KILL_ON_JOB_CLOSE）；单测以 Windows 条件编译编译即可，Linux 跑其他平台测试。

- [x] **Step 1: 写失败测试**

```go
func TestBuildSegmentArgs(t *testing.T) {
	args := buildSegmentArgs("/app/bin/ffmpeg", "rtsp://127.0.0.1:8554/cam_1", "cam_1", "/vol1/@appshare/imi-lan/recordings", 300)
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"-nostdin", "-hide_banner",
		"-rtsp_transport tcp", "-i rtsp://127.0.0.1:8554/cam_1",
		"-map 0:v:0", "-an", "-c:v copy",
		"-f segment", "-segment_time 300", "-segment_format mp4",
		"-reset_timestamps 1", "-strftime 1",
		"/vol1/@appshare/imi-lan/recordings/cam_1/%Y%m%d-%H%M%S.mp4",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in %q", want, joined)
		}
	}
}

func TestBuildSegmentArgsEscapesName(t *testing.T) {
	args := buildSegmentArgs("ffmpeg", "rtsp://127.0.0.1:8554/"+url.PathEscape("cam 1"), "cam 1", "/tmp/r", 60)
	if !strings.Contains(strings.Join(args, " "), "rtsp://127.0.0.1:8554/cam%201") {
		t.Fatal("stream name not escaped")
	}
}

func TestDetectFFmpegMissing(t *testing.T) {
	old := lookPath
	lookPath = func(string) (string, error) { return "", exec.ErrNotFound }
	t.Cleanup(func() { lookPath = old })
	if _, err := detectFFmpeg("/definitely/missing"); err == nil {
		t.Fatal("want error")
	}
}
```

- [x] **Step 2: 运行测试确认失败**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'TestBuildSegmentArgs|TestDetectFFmpeg' -v
```

Expected：编译失败。

- [x] **Step 3: 实现**

```text
ffmpeg -hide_banner -loglevel warning -nostdin
  -rtsp_transport tcp -timeout 10000000 -i <rtspURL>
  -map 0:v:0 -an -c:v copy
  -f segment -segment_time <N> -segment_format mp4
  -reset_timestamps 1 -strftime 1
  <outDir>/<camera>/%Y%m%d-%H%M%S.mp4
```

（`-timeout` 选项名与单位以 Task 1 固定 ffmpeg 的 `-h demuxer=rtsp` 实测为准。）Linux：`SysProcAttr{Setpgid:true, Pdeathsig: syscall.SIGTERM}`；darwin：`Setpgid:true`；windows：`newProcessJob` + `assign`，网关 `close()` 时关闭 Job 句柄终止子进程；`_other.go` 提供编译桩，保证任意平台 `go test` 可编译。

- [x] **Step 4: 运行测试确认通过**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'TestBuildSegmentArgs|TestDetectFFmpeg' -v
GOOS=windows GOARCH=amd64 ../../.tmp-debug/go-portable/go/bin/go.exe build ./...
GOOS=darwin GOARCH=arm64 ../../.tmp-debug/go-portable/go/bin/go.exe build ./...
```

Expected：PASS；两个交叉编译成功（验证 Task 11 所需的多平台可编译性）。

- [x] **Step 5: Commit**

```bash
git add fpk/gateway/recording_ffmpeg.go fpk/gateway/recording_proc_*.go fpk/gateway/recording_ffmpeg_test.go fpk/gateway/go.mod fpk/gateway/go.sum
git commit -m "feat(gateway): ffmpeg probe, segment args and cross-platform process control"
```

---

### Task 5: 每路监督器与源变更检测

**Files:**
- Create: `fpk/gateway/recording_supervisor.go`
- Create: `fpk/gateway/recording_supervisor_test.go`

**Interfaces:**
- Produces: `type managedProc interface { Wait() error; Terminate(grace time.Duration) error }`
- Produces: `type recorderDeps struct { ffmpegPath, rtspBase, dir string; segmentSecs int; startProc func(args []string) (managedProc, error); listStreams func() (map[string]string, error); now func() time.Time; onProcPID func(camera string, pid int) }`（生产实现用 `exec.Command` + `configureChildProcess` + go2rtc `/api/streams` 客户端；单测全注入）
- Produces: `type cameraStatus struct { Name string; Enabled bool; State string; Since time.Time; LastError string; Restarts int; ActiveFile string }`
- Produces: `func newRecordingManager(deps recorderDeps, initial recordingSettings) *recordingManager`
- Produces: `func (m *recordingManager) apply(next recordingSettings)`
- Produces: `func (m *recordingManager) refreshStreams()`
- Produces: `func (m *recordingManager) snapshot() (cameras []cameraStatus, usage int64, diskLow bool)`
- Produces: `func (m *recordingManager) close()`
- Produces: `func streamSourceDigest(src string) string`（sha256 前 8 字节 hex）

**行为约束（写进单测）**

| 场景 | 期望 |
| --- | --- |
| 启动时 `enabled=true` 且摄像头启用 | 启动 ffmpeg；state=`recording` |
| 进程意外退出（err != nil） | state=`backoff`，2s/5s/10s/30s 退避重启，`Restarts++`，`last_error` 不含明文 URL |
| 稳定运行 ≥60s 后退出 | 退避重置为 2s |
| `refreshStreams` 源摘要变化 | 终止旧进程（SIGINT 收尾当前分片）→ 以新源重新 startProc |
| 流从 `/api/streams` 消失 | 停止进程，state=`idle` |
| `/api/streams` 请求失败 | 保持现状 |
| 总开关关闭 / 摄像头被禁 / `close()` | 进程收到优雅终止，超时强杀；`close()` 幂等 |
| `apply` 修改 `dir` / `segment_secs` | 所有启用流优雅重启到新参数 |
| 目录写探测失败或磁盘低 | 停止录制，状态带 error；恢复后自动重新启动 |

- [x] **Step 1: 写失败测试**（`fakeProc` 用 channel 控制 `Wait` 返回并记录 Terminate；fake `listStreams`/`now`；`cameraStatus` 断言；断言日志不含 `secret-token`；Linux 可 `-race` 时跑）
- [x] **Step 2: 运行测试确认失败**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'TestRecorder|TestStreamSourceDigest' -v
```

Expected：编译失败。

- [x] **Step 3: 实现**（每路 goroutine 管理 `startProc`→`Wait` chan→按当前期望/退避决策；5s 轮询 `/api/streams` 通知变化；`defaultRecorderDeps.listStreams` 解析 `map[string]struct{ Producers []struct{ URL string } }` 取首个 producer URL，**只做摘要不落日志、不回 API**；`ActiveFile` 由目录中最新的 mtime 在 2×segment 内的分片推断；go2rtc 地址/凭据复用网关 flags；PID 通过 `onProcPID` 交给进程清单/Job 逻辑）
- [x] **Step 4: 运行测试确认通过**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'TestRecorder|TestStreamSourceDigest' -v
```

Expected：PASS。

- [x] **Step 5: Commit**

```bash
git add fpk/gateway/recording_supervisor.go fpk/gateway/recording_supervisor_test.go
git commit -m "feat(gateway): per-camera recorder supervisor with backoff and source watching"
```

---

### Task 6: 网关 HTTP API、保留/磁盘调度与 main 接线

**Files:**
- Create: `fpk/gateway/recording.go`
- Create: `fpk/gateway/recording_http_test.go`
- Modify: `fpk/gateway/main.go`

**Interfaces:**
- Produces: `func registerRecording(mux *http.ServeMux, mgr *recordingManager)`
- Produces: `func newRecordingManagerFromFlags(...) (*recordingManager, error)`
- Produces (main.go): flags `-ffmpeg`、`-recording-config`（非空才启用录像）、`-recording-dir`、`-recording-candidate`（可重复）、`-recording-allow-any-dir`、`-recording-only`、`-port-file`、`-cors-origin`（可重复）；`/__imi/health` 增 `"recording": mgr != nil`；主流程在服务退出时调用 `mgr.close()`
- 目录候选构建：`dirCandidates = parseEnvCandidates(os.Getenv("TRIM_DATA_SHARE_PATHS"), os.Getenv("TRIM_DATA_ACCESSIBLE_PATHS"), *recordingDir, "") + -recording-candidate 列表`（fnOS 启动脚本不需要手动拆环境变量）

**Handler 行为**

- 统一 JSON；方法不符 405；PUT/DELETE 过 `sameOrigin(r)`（403）；JSON body ≤64KB 且 `DisallowUnknownFields`（400）。
- `PUT /recording/settings`：字段合法性 → 候选/any-dir 解析 + 写探测（非法 400，不可写 409）→ 落盘 → `mgr.apply` → 200；失败不改运行态。
- `files`：camera 缺省返回各摄像头汇总；未知 camera 404；`date` 按 Start 本地日期过滤；`duration` 由相邻旧分片差值得出。
- `file`：`segmentFilePath` → 不存在 404 → `os.Open`+`Stat` → `Content-Disposition`（`inline=1` inline，否则 attachment，仅 ASCII 分片名）→ `http.ServeContent`（Range/206）。
- `DELETE file`：不存在 404；当前活动分片 409；成功 204。
- 后台调度（每 60s）：保留清理（5 分钟一次）+ 磁盘剩余检查（<1GiB 停录，>2GiB 恢复）；状态变化写日志（不含敏感信息）。
- `-recording-only` 时 `registerRecording` 之外不注册静态页 / `/api` 反代 / `/qr` / `/ptz`，跳过 `-static` 要求；校验 `-no-auth` 与 `-app-token` 非空。

- [x] **Step 1: 写失败测试**（httptest + 临时目录；用注入 candidates 与 fake deps）

- `TestRecordingRoutesMethodNotAllowed`
- `TestRecordingSettingsPutValidatesAndPersists`：非法分片秒数 400 且文件未变；合法 200、文件更新、`apply` 被调用；候选外 `dir` 400。
- `TestRecordingSettingsPutRejectsCrossOrigin`：`Origin: http://evil.example` → 403。
- `TestRecordingDirCandidatesFromEnv`：`TRIM_DATA_SHARE_PATHS`、`TRIM_DATA_ACCESSIBLE_PATHS` 拼出候选标签与顺序，`dir` 为空解析到 data-share 目录。
- `TestRecordingFileRangeAndDisposition`：Range 206 + 正确 `Content-Range`；attachment/inline 切换。
- `TestRecordingFileTraversalRejected`：`name=../secret.mp4`、`camera=..` → 400/404。
- `TestRecordingDeleteActiveFileConflict`：活动分片 409；普通分片 204 且文件消失。
- `TestRecordingFilesSummaryAndDuration`
- `TestHealthReportsRecordingCapability`：启用模式下 health 含 `"recording":true`；未启用时为 false/缺省。

- [x] **Step 2: 运行测试确认失败**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'TestRecording|TestHealthReportsRecording' -v
```

Expected：编译失败。

- [x] **Step 3: 实现**（`registerRecording` 在 `mux.Handle("/", staticHandler)` 之前注册；路由 `/recording/` 不与 `/api/` 冲突）
- [x] **Step 4: 运行测试确认通过并回归既有测试**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -v
```

Expected：全部 PASS。

- [x] **Step 5: Commit**

```bash
git add fpk/gateway/recording.go fpk/gateway/recording_http_test.go fpk/gateway/main.go
git commit -m "feat(gateway): expose /recording API and wire recorder manager"
```

---

### Task 7: fnOS 资源声明、生命周期接线与残留清理

**Files:**
- Modify: `fpk/config/resource`
- Modify: `fpk/cmd/main`
- Modify: `fpk/cmd/uninstall_callback`（仅补注释：不删除录像；如已有清除配置分支，只清 `$TRIM_PKGETC`）
- Modify: `fpk/README.md`（录像目录与卸载保留说明）

**改动**

- `fpk/config/resource` 增加 `data-share`（见 §3 JSON，`permission.rw: ["imi_lan"]`，与 `fpk/config/privilege` 一致）。
- `fpk/cmd/main` 启动网关时追加：

```bash
-ffmpeg "${APP}/bin/ffmpeg" \
-recording-config "${ETC}/recording.json" \
-recording-dir "${VAR}/recordings" \
```

  不解析 `TRIM_DATA_SHARE_PATHS` / `TRIM_DATA_ACCESSIBLE_PATHS`（网关直接读环境变量，天然继承）；不硬编码 `/vol1`。
- `stop_all` 在停网关后加兜底：按完整路径 `${APP}/bin/ffmpeg` 匹配 `/proc/*/cmdline` 先 TERM 后 KILL（仅匹配本应用目录，避免误杀系统 ffmpeg）。`Pdeathsig` 已覆盖常规路径，此步覆盖 `kill -9` 网关。
- 卸载保留录像目录（`data-share` 由系统管理，卸载不自动删；`$TRIM_PKGVAR` 仅在用户勾选「清除所有配置和登录令牌」时由现有逻辑处理，录像默认继续保留）。

- [x] **Step 1: 实现上述脚本与资源声明**
- [ ] **Step 2: 语法、打包与真实结构检查**（脚本/打包已验证；**data-share 真机安装创建/ACL 尚未验证**——本次为热部署覆盖二进制，未走应用中心安装升级，待 Task 10 真实安装/升级补验）

```bash
bash -n fpk/cmd/main
python fpk/build.py --go .tmp-debug/go-portable/go/bin/go.exe --no-ffmpeg
```

Expected：打包成功；`app.tgz` 的 `cmd/main` 含新参数；`config/resource` 为合法 JSON 且 `data-share` 存在；**真机**安装后验证（记入 Task 10，但此处先做资源声明冒烟）：`ls -ld "$TRIM_DATA_SHARE_PATHS 首个路径"`，应用用户可写，文件管理「应用文件」可见 `imi-lan/recordings`（若现有安装升级未补建，记录现象并确认回退到 `$TRIM_PKGVAR/recordings` 仍工作）。

- [x] **Step 3: Commit**

```bash
git add fpk/config/resource fpk/cmd/main fpk/cmd/uninstall_callback fpk/README.md
git commit -m "feat(fpk): declare data-share and wire recorder flags to gateway"
```

---

### Task 8: 前端能力探测、录像设置页与纯逻辑测试

**Files:**
- Modify: `web-app/src/lib/api.js`（缓存 health，导出 `gatewayCapability(name)`）
- Create: `web-app/src/lib/recording.js`
- Create: `web-app/scripts/recording.test.mjs`
- Modify: `web-app/src/components/SettingsDrawer.jsx`
- Modify: `web-app/src/components/CameraCard.jsx`
- Modify: `web-app/src/components/dashboard.css` 或新增 `web-app/src/components/recording.css`

**Interfaces（`recording.js`）**
- `recordingSupport()` → `{ base, desktop } | null`（桌面：`?recBase=...&recording=1`；fnOS：health `recording:true`；否则 null）
- `fetchRecordingStatus()`、`fetchRecordingSettings()`、`saveRecordingSettings(patch)`、`fetchRecordingFiles(camera)`、`deleteRecordingFile(camera, name)`、`recordingFileUrl(camera, name, opts)`（统一加 `base` 前缀与 `credentials:'include'`）
- 纯函数：`groupRecordingFilesByDate(files)`、`parseSegmentName(name)`、`recordingStateText(status)`、`candidateLabel(dirCandidate)`、`dirDisplayName(candidate)`

- [x] **Step 1: 写失败测试**（`scripts/recording.test.mjs`；包括 `recordingSupport` 受控全局 `location`/缓存的 health 的解析逻辑抽成纯函数 `resolveRecordingSupport({search, health})`）

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRecordingSupport, parseSegmentName, groupRecordingFilesByDate, recordingStateText } from '../src/lib/recording.js';

test('desktop query wins over gateway health', () => {
  assert.deepEqual(
    resolveRecordingSupport({ search: '?recBase=http%3A%2F%2F127.0.0.1%3A19842&recording=1', health: null }),
    { base: 'http://127.0.0.1:19842', desktop: true },
  );
});
test('gateway health enables fnOS mode, otherwise null', () => {
  assert.deepEqual(resolveRecordingSupport({ search: '', health: { service: 'imi-gateway', recording: true } }), { base: '', desktop: false });
  assert.equal(resolveRecordingSupport({ search: '', health: { service: 'go2rtc' } }), null);
  assert.equal(resolveRecordingSupport({ search: '', health: null }), null);
});
test('parseSegmentName / group / state text', () => {
  assert.deepEqual(parseSegmentName('20261220-230500.mp4'), { date: '20261220', time: '23:05:00' });
  assert.equal(parseSegmentName('junk.mp4'), null);
  const g = groupRecordingFilesByDate([
    { name: '20261219-010000.mp4', start: 100, size: 10 },
    { name: '20261220-010000.mp4', start: 200, size: 20 },
    { name: '20261220-000000.mp4', start: 150, size: 30 },
  ]);
  assert.deepEqual(g.map((d) => d.date), ['20261220', '20261219']);
  assert.match(recordingStateText({ enabled: true, disk_low: true }), /空间不足/);
  assert.match(recordingStateText({ enabled: true, ffmpeg_version: '' }), /ffmpeg/);
});
```

- [x] **Step 2: 运行测试确认失败**

```bash
cd web-app && node --test scripts/recording.test.mjs
```

Expected：FAIL（模块不存在）。

- [x] **Step 3: 实现纯逻辑与 `api.js` 能力探测**（`detectGatewayMode()` 缓存 health 响应；`gatewayCapability(name)` 返回 `health[name] === true`；`recording.js` 的 `resolveRecordingSupport` 被 `recordingSupport()` 调用）
- [x] **Step 4: 运行纯逻辑测试**

```bash
cd web-app && node --test scripts/recording.test.mjs && npm test
```

Expected：新增与既有全部 PASS。

- [x] **Step 5: 实现设置页「录像」tab**

- `TABS` 条件项 `{ key: 'recording', label: '录像' }`，仅 `recordingSupport()` 非空可见（fnOS 或桌面）。
- 内容：状态区（`recordingStateText`、ffmpeg 版本 / 不可用原因、剩余空间 / 已用空间）→ 总开关 → 存储位置（fnOS：候选单选，标签如「应用文件 · 录像」「已授权目录」「应用数据目录」；桌面：当前目录 +「选择文件夹…」按钮，调 `window.imiDesktopRecording?.pickDir()`，成功后 `PUT settings {dir}`）→ 分片时长（1/5/10/30 分钟）、保留天数、容量上限（GB）→ 摄像头开关列表 →「查看录像文件」按钮（父级打开 Task 9 抽屉）。
- 开关/数字改动调用 `saveRecordingSettings(patch)`，成功 toast「已保存」并刷新状态；失败回滚并展示后端 `error`。打开 tab 时拉 status + settings；关闭抽屉停止轮询。Tab 不可见时不请求。

- [x] **Step 6: 构建并自查**

```bash
cd web-app && npm run build && npm test
```

Expected：构建成功；测试全绿。

- [x] **Step 7: Commit**

```bash
git add web-app/src/lib/api.js web-app/src/lib/recording.js web-app/scripts/recording.test.mjs web-app/src/components/SettingsDrawer.jsx web-app/src/components/CameraCard.jsx web-app/src/components/dashboard.css
git commit -m "feat(web): recording settings tab with fnOS dir candidates"
```

---

### Task 9: 录像文件抽屉、播放 / 下载 / 删除与 mock 验证场景

**Files:**
- Create: `web-app/src/components/RecordingDrawer.jsx`
- Modify: `web-app/src/components/SettingsDrawer.jsx` 或 `Dashboard.jsx`（持有抽屉开关）
- Modify: `web-app/scripts/verify/mock-server.mjs`、`web-app/scripts/verify/run.mjs`

**组件行为**

- 摄像头 chips（来自 status.cameras 中启用或存在分片的流）→ 日期 chips → 文件行（`HH:MM:SS`、`formatBytes(size)`、时长）→「播放」「下载」「删除」。
- 「播放」弹窗内联 `<video controls autoPlay src={recordingFileUrl(cam, name, { inline: true })}>`；`onError` 显示「浏览器不支持该编码，请下载后用播放器打开」。关闭弹窗卸载 video。
- 「下载」`<a href=... download>`（fnOS 走 Cookie；桌面侧车跨源仍靠 Cookie + CORS 放行，`download` 属性对跨源 URL 可能被忽略 → 桌面端统一下载按钮用 `window.open`/位置跳转触发，`Content-Disposition: attachment` 仍生效）。
- 「删除」复用 `ConfirmDialog`（展示文件名与不可恢复提示），成功后本地移除并刷新；409 展示后端错误。
- 44px 触控目标、焦点环、Esc 关闭；空态「该日期没有录像」。

**mock 与验证**

- `mock-server.mjs`：`/__imi/health` 的 `recording` 由 `state.recording` 控制（`/__mock/recording?enabled=1|0`）；开启时返回 2 摄像头、跨两个日期的 3 个分片；`PUT /recording/settings`、`DELETE /recording/file` 记入请求日志；`GET /recording/file` 返回伪 mp4 字节（支持 Range 无需真实媒体）。
- `run.mjs` 新增 `s_recording` 场景：开启 gateway+recording → 设置→录像 tab 可见；状态文案正确；修改保留天数后日志出现一次 `PUT /recording/settings`；「查看录像文件」列出 3 行、2 个日期 chips；确认删除后行数减少且日志出现 `DELETE /recording/file`；关闭 `recording` 后 tab 不出现；截图写入 `.verify/runtime/`。
- 验证必须换端口：

```bash
cd web-app
npm test
npm run build:release
VERIFY_CDP_PORT=19555 npm run verify
```

Expected：`.verify/runtime/report.md` 中 `s_recording` 全 PASS，无新增死控件；仅开一个浏览器标签页，用完关闭。

- [x] **Step 1: 实现组件与入口接线**
- [x] **Step 2: mock-server 接口**
- [x] **Step 3: `s_recording` 场景并跑验证**
- [x] **Step 4: Commit**

```bash
git add web-app/src/components/RecordingDrawer.jsx web-app/src/components/SettingsDrawer.jsx web-app/src/components/*.css web-app/scripts/verify/mock-server.mjs web-app/scripts/verify/run.mjs
git commit -m "feat(web): browse, play, download and delete NAS recordings"
```

---

### Task 10: fnOS 真机验收与文档

**Files:**
- Modify: `README.md`、`fpk/README.md`（录制到 NAS：目录在「文件管理 → 应用文件」、保留策略、并发说明、ffmpeg 许可、卸载保留、故障排查日志位置）

**真机验证（目标机信息见仓库外 `C:\Users\pigstrong\.qoder\imi-lan\fnos.local.md`，热部署方式按当时确认的 SSH / 应用中心上传）**

- [ ] **Step 1: 安装/升级与 data-share 验证**
  - 全新安装：`fpk/config/resource` 生效，`「文件管理 → 应用文件」` 出现 `imi-lan/recordings`；`echo "$TRIM_DATA_SHARE_PATHS"` 确认分隔符与路径；应用用户 `imi_lan` 可写；`GET /__imi/health` 含 `"recording":true`；设置页「录像」tab 可见、存储位置显示「应用文件 · 录像」。
  - 已有安装升级：确认 `data-share` 是否补建；未补建时确认自动回退到 `$TRIM_PKGVAR/recordings` 且状态/设置页有清晰候选（不报错、不空白）。
  - 在应用设置添加一个「授权目录」（如已有共享文件夹子目录）：刷新设置页后候选出现，选中、录制、写探测通过；撤销授权后状态错误提示、不自动回退、重新选择后恢复。
- [ ] **Step 2: 单路录制与文件校验**：`segment_secs` 暂设 60，录 ≥3 分钟后在文件管理「应用文件」可见 ≥2 个 mp4；下载后 `ffprobe` 验证编码与源一致（h264/hevc）、时长≈分片秒数、无音轨；`curl -b '<cookie>' -H 'Range: bytes=0-99'` 得 206。
- [ ] **Step 3: 画质切换与断流恢复**：录制中切换「流畅 ↔ 高清」→ 旧分片收尾、数秒内新源出片，前后分片可播；摄像头断电 1 分钟 → 状态 `backoff` + 非敏感 `last_error`，恢复后自动续录。
- [ ] **Step 4: 保留、删除与活动分片保护**：`max_bytes` 小于已用或造 8 个短分片 → 清理周期后最旧删除、活动片仍在且可播；网页删除已关闭分片成功；删除活动分片 409 并有界面提示。
- [ ] **Step 5: 生命周期与残留**：应用中心停止后 `ps | grep imi-lan.*ffmpeg` 无残留；`kill -9` 网关后 ffmpeg 随 `Pdeathsig` 退出（且 `cmd/main stop` 兜底清理有效）；重启应用后录制自动恢复；升级/重装后 `recording.json`、录像文件、data-share 目录仍在；卸载（不清配置）后录像仍在。
- [ ] **Step 6: 最终检查**

```bash
python scripts/check-versions.py
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./...
cd ../../web-app && npm test && npm run build:check
```

Expected：全部通过。真机结论（机型、系统版本、data-share 行为、异常与处理）追加到「进展记录」。

- [ ] **Step 7: Commit**

```bash
git add README.md fpk/README.md docs/superpowers/plans/2026-12-20-nas-recording-ffmpeg-segment.md
git commit -m "docs: record fnOS NAS recording setup and verification"
```

---

## Part B：Windows / macOS 桌面端适配

> 触发条件：Part A 功能与 fnOS 真机验收通过后再开始；复用 Part A 的网关录制管理器与前端 UI，仅新增侧车模式、平台打包与 Electron 集成。版本号与发版按 `AGENTS.md` 流程处理。

### Task 11: 网关 `-recording-only` 侧车模式、CORS 与端口握手

**Files:**
- Modify: `fpk/gateway/main.go`、`fpk/gateway/recording.go`
- Create: `fpk/gateway/recording_sidecar_test.go`

**Interfaces**
- Flags 新增：`-recording-only`、`-port-file`、`-cors-origin`（可重复）、`-recording-allow-any-dir`
- `-recording-only`：要求 `-no-auth` 与 `-app-token` 非空，否则 `log.Fatal`；跳过 `-static` 必填与静态目录检查；仅注册 `/recording/*`、`/__imi/health`；不注册 `/api*`、`/ptz*`、`/qr*`、`/__imi/password`、`/__imi/logout`、静态页；连接后若 `-port-file` 非空，把实际 `ln.Addr()` 写成 `127.0.0.1:<port>`（`.tmp` + rename）
- CORS（仅当配置了 `-cors-origin`）：匹配 Origin 时响应 `Access-Control-Allow-Origin: <origin>`、`Access-Control-Allow-Credentials: true`、`Vary: Origin`；`OPTIONS` 在 token 校验前对匹配来源返回 204 与 `Access-Control-Allow-Methods: GET,PUT,DELETE,OPTIONS`、`Access-Control-Allow-Headers: Content-Type,X-IMI-Token`；不匹配来源不返回任何 ACAO 头（fetch 被浏览器拦截）。GET 下载/播放（`<video>`/跳转）不受 CORS 限制（Cookie 自动携带）。

- [ ] **Step 1: 写失败测试**（httptest + 真实临时监听测 `-port-file` 写入）
  - `TestSidecarRequiresNoAuthAndToken`：只给 `-recording-only` 不给 token → 启动返回错误（把校验抽成 `validateSidecarFlags` 纯函数便于单测）。
  - `TestSidecarOnlyRoutes`：`/api/streams`、`/ptz`、`/` 返回 404；`/recording/status`（带 `imi_app` Cookie 或 `X-IMI-Token`）200；无 token 403。
  - `TestSidecarCORS`：匹配 Origin 的 OPTIONS → 204 + 头正确；PUT 响应带 ACAO；不匹配 Origin 无 ACAO；未配置 `-cors-origin` 时无 CORS 头。
  - `TestSidecarPortFile`：`-listen 127.0.0.1:0 -port-file <tmp>` 启动后文件内容为 `127.0.0.1:<非0端口>` 且可连。
  - `TestAllowAnyDirValidation`：桌面模式接受 `t.TempDir()`，拒绝 `C:\Windows` / `/etc` 及子路径、相对路径。
- [ ] **Step 2: 运行测试确认失败**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -run 'TestSidecar|TestAllowAnyDir' -v
```

Expected：编译失败。

- [ ] **Step 3: 实现**（main.go 中整理 flag 校验与 mux 注册顺序；CORS 小中间件包在 `handler` 外层并早于 auth/token 处理 OPTIONS；`-recording-only` 下不初始化 qr/ptz/static）
- [ ] **Step 4: 运行测试确认通过 + 交叉编译**

```bash
cd fpk/gateway && ../../.tmp-debug/go-portable/go/bin/go.exe test ./... -v
GOOS=windows GOARCH=amd64 ../../.tmp-debug/go-portable/go/bin/go.exe build -o /tmp/gw.exe ./...
GOOS=darwin GOARCH=arm64 ../../.tmp-debug/go-portable/go/bin/go.exe build -o /tmp/gw ./...
```

- [ ] **Step 5: Commit**

```bash
git add fpk/gateway/main.go fpk/gateway/recording.go fpk/gateway/recording_sidecar_test.go
git commit -m "feat(gateway): recording-only sidecar mode with loopback token and CORS"
```

---

### Task 12: Electron 集成（侧车拉起、Cookie、目录选择、退出清理）

**Files:**
- Modify: `desktop/main.js`、`desktop/preload.js`
- Modify: `desktop/scripts/*`（如存在 device API 单测的 mock 约定则按 `desktop/scripts/*.test.cjs` 模式补测；否则新增 `desktop/scripts/recording-path.test.cjs` 测纯函数）

**改动要点**

- 资源路径解析：Windows 打包后二进制在 `path.dirname(process.execPath)`（`extraFiles` 根，如 `go2rtc.exe`）；macOS 在 `path.join(process.resourcesPath)`（`extraResources`）。沿用现有 `ROOT`/`ENGINE` 解析逻辑，解析 `imi-gateway(.exe)` 与 `ffmpeg(.exe)` 缺失时禁用录像（日志提示，不弹致命框）。
- 侧车启动：引擎就绪后：
  - 生成 32 字节随机 `recToken`、`recInstance`；
  - 默认目录 `path.join(app.getPath('videos'), 'IMI-LAN')`，`mkdirSync(..., {recursive:true})`；
  - spawn `GW_BIN` 参数：`-recording-only -no-auth -app-token <token> -instance-id <instance> -listen 127.0.0.1:0 -port-file <userData>/recording-port.txt -recording-config <userData>/recording.json -recording-dir "<默认目录>" -recording-allow-any-dir -ffmpeg "<ffmpeg>" -go2rtc "http://127.0.0.1:<API_PORT>" -cors-origin "http://127.0.0.1:<API_PORT>"`；
  - 启动日志写 `LOG_DIR/gateway.log`（同 helper 日志模式）；轮询 `recording-port.txt`（≤5s）拿到端口；
  - 写 Cookie：`session.defaultSession.cookies.set({ url:'http://127.0.0.1/', name:'imi_app', value: recToken, httpOnly:true })`；
  - `appUrl()` 追加 `&recBase=http://127.0.0.1:<recPort>&recording=1`。
- 探活/重启：每 5s `GET /__imi/health`（带 `X-IMI-Token`）确认 `service === 'imi-gateway' && recording === true`；异常退出按 2s/5s/10s/30s 重启侧车（重写 port-file/Cookie/URL 需重新加载？仅当端口变化时用 `win.webContents.executeJavaScript` 更新，简单做法：重启后用 `loadApp()` 重载页面，会中断播放 → 改为重启时尝试固定端口？**决策**：首次以 `-listen 127.0.0.1:0` 握手；重启时优先复用上次端口（`-listen <上次 addr>`），失败才回到 0 并重载页面；记录在代码注释）。
- 退出清理：`app.on('before-quit')` 中先向侧车发 `POST /__imi/shutdown`（新增侧车路由：带 token，仅 accept 后返回 204 由进程内退出；`-recording-only` 注册）或 `SIGTERM`，等待 ≤8s；`close()` 触发 Job/pgroup 收尾；超时强杀；同时读取 `<recording-config 目录>/recorder.pids.json` 清残留（仅 Windows/macOS 需要，校验 cmdline 含随包 ffmpeg 路径）。
- 目录选择 IPC：preload 暴露 `window.imiDesktopRecording = { pickDir: () => ipcRenderer.invoke('recording:pick-dir') }`；main `ipcMain.handle('recording:pick-dir')` 调 `dialog.showOpenDialog({ properties:['openDirectory','createDirectory'] })`，返回路径或 `null`。
- `preload.js` 保持只暴露该最小 API；无其他权限面扩大。

- [ ] **Step 1: 写纯函数单测**（如 `recordingDirCandidates`、参数拼装函数抽到 `desktop/scripts/recording-args.cjs` 被 main.js require，node:test 断言默认目录/参数列表/Cookie 配置对象；`cd desktop && node --test scripts/recording-path.test.cjs` 先 FAIL）
- [ ] **Step 2: 实现 main.js / preload.js / 参数模块**
- [ ] **Step 3: 现有测试回归**

```bash
cd desktop && npm run test:branding && npm run test:device-flow && npm run test:firewall && node --test scripts/recording-path.test.cjs
```

Expected：全部 PASS。

- [ ] **Step 4: Commit**

```bash
git add desktop/main.js desktop/preload.js desktop/scripts/recording-args.cjs desktop/scripts/recording-path.test.cjs
git commit -m "feat(desktop): run recording sidecar gateway with loopback token and dir picker"
```

---

### Task 13: 桌面子进程打包、LGPL ffmpeg 与 CI

**Files:**
- Modify: `desktop/package.json`（win `extraFiles` / mac `extraResources` 增加 `vendor/imi-gateway(.exe)`、`vendor/ffmpeg(.exe)`）
- Modify: `desktop/scripts/afterpack.js`（mac：`codesign --force --sign -` 额外签名 `ffmpeg` 与 `imi-gateway`，失败抛错）
- Modify: `.github/workflows/release.yml`（`dmg` 与 `win-exe` 的 Prepare vendor 步骤增加获取 ffmpeg + 编译 gateway）
- Modify: `AGENTS.md`（桌面 vendor 清单从四件扩为六件：go2rtc / go2rtc.yaml / qr-login.js / web / imi-gateway / ffmpeg；本地 `pack:win` 前置命令）、`THIRD_PARTY_NOTICES.md`、`README.md`

**固定来源**
- Windows x64：BtbN `FFmpeg-Builds` 带日期 tag 的 `win64-lgpl` 归档，固定 URL + SHA256，解压 `bin/ffmpeg.exe` → `desktop/vendor/ffmpeg.exe`。
- macOS arm64：`dfloresc/ffmpeg-macos-builds` 固定 release tag 的 `ffmpeg-<ver>-lgpl-macos-arm64.tar.xz`（LGPL-2.1+，含 `LICENSES/`、`BUILDINFO.txt`；SHA256 锁定），取 `ffmpeg` → `desktop/vendor/ffmpeg`。两份归档均只用独立可执行文件，许可文本补入 `THIRD_PARTY_NOTICES.md` 并随安装包分发（在 `desktop/assets/licenses/` 增加对应文本并纳入 `files`）。
- 网关：复用 `scripts/ci/build-engine.sh` 的 Go 构建方式（或新增 `scripts/ci/build-gateway.sh`）交叉编译：
  - Windows：`GOOS=windows GOARCH=amd64` → `desktop/vendor/imi-gateway.exe`
  - macOS：`GOOS=darwin GOARCH=arm64` → `desktop/vendor/imi-gateway`（`chmod +x`）
  - 构建时注入 `-ldflags "-s -w"`；在 CI 中核对 ELF/PE/Mach-O 架构与 `go version -m` 模块路径。

- [ ] **Step 1: 本地准备脚本/文档**（在 `AGENTS.md` 记录 vendor 六件与获取方式；本地验证至少 Windows `pack:win`）
- [ ] **Step 2: 修改 CI `dmg` / `win-exe` job** 并核对：`grep -Ev` 凭据检查、`file` 架构、`du -h` 体积记录；`release.yml` 的 `Preflight`/`Verify` 不因新增 vendor 破坏。DMG 无签名，`afterpack.js` ad-hoc 签名顺序覆盖新增二进制。
- [ ] **Step 3: 本地构建验证**

```bash
cd D:/workspace/imi-lan/desktop
# 先按 AGENTS.md 准备好 vendor（六件）
npm run pack:win
ls -lh dist/IMI-LAN-Setup-*-win-x64.exe
```

Expected：成功出包；安装后目录含 `go2rtc.exe`、`imi-gateway.exe`、`ffmpeg.exe`、`go2rtc.yaml.example`、`qr-login.js`、`web/`。

- [ ] **Step 4: Commit**

```bash
git add desktop/package.json desktop/scripts/afterpack.js .github/workflows/release.yml AGENTS.md THIRD_PARTY_NOTICES.md README.md desktop/assets/licenses
git commit -m "build(desktop): bundle recording sidecar gateway and LGPL ffmpeg"
```

---

### Task 14: 桌面端 UI 适配与 Windows / macOS 实机验收

**Files:**
- Modify: `web-app/src/components/SettingsDrawer.jsx`、`web-app/src/lib/recording.js`（桌面文案与「选择文件夹…」按钮、下载方式）、`web-app/scripts/recording.test.mjs`

**改动**
- 桌面模式（`recordingSupport().desktop`）：
  - 存储位置区域显示当前目录名 +「选择文件夹…」按钮（`window.imiDesktopRecording?.pickDir()`），未暴露 API 时按钮隐藏；
  - 下载按钮在桌面用 `location.href = url` 或 `window.open(url)`（跨源 `download` 属性不可靠，服务端 `Content-Disposition: attachment` 负责下载名）；
  - 设置页提示「录像仅在应用运行时进行，关闭应用即停止」；
- 纯函数与文案测试补入 `recording.test.mjs`（如 `resolveRecordingSupport` 桌面分支、`dirDisplayName` Windows 反斜杠路径）。

**验收**

- [ ] **Windows 实机**（win-x64 安装包）：
  - 安装启动 → 设置 → 录像 tab 可见；默认目录为 `视频\IMI-LAN`；
  - 开启 1 路 60s 分片 → 文件出现在 `视频\IMI-LAN\<camera>\`，资源管理器可播；内联播放、下载、删除（活动片 409）正常；
  - 切「流畅 ↔ 高清」录制续上；关闭应用后任务管理器无残留 `ffmpeg.exe`；强杀 `imi-gateway.exe` 后 Job Object 终止 ffmpeg；重启应用后 `recording.json` 与已有文件保留；
  - 「选择文件夹…」选 `D:\cams` 后保存成功并录制到新目录；重启后沿用（迁移期间旧文件不自动搬，UI 只列当前目录）；
  - 安装包体积变化记录到进展记录。
- [ ] **macOS arm64 实机**（若当前环境有可用 Mac；否则标注「未真机验证」并在计划中保留）：dmg 安装 → 应用可启动、`ffmpeg` 与 `imi-gateway` 未被 Gatekeeper 拦截；默认目录 `~/Movies/IMI-LAN`；录制 / 播放 / 删除 / 画质切换 / 退出无残留 ffmpeg / 选择目录均通过；`ldd` 或 `otool -L` 确认二进制自包含（静态链接）。
- [ ] **手机端负向确认**：安卓 APK 不出现「录像」tab、不发 `/recording/*` 请求（可在 Android 壳或 mock 断言 `recordingSupport()` 为 null）。
- [ ] **回归**：

```bash
cd web-app && npm test && npm run build:release && VERIFY_CDP_PORT=19556 npm run verify
cd ../desktop && npm run test:branding && npm run test:device-flow && npm run test:firewall
```

Expected：全部通过。进展记录追加桌面验收结论。

- [ ] **Commit**

```bash
git add web-app/src/lib/recording.js web-app/src/components/SettingsDrawer.jsx web-app/scripts/recording.test.mjs docs/superpowers/plans/2026-12-20-nas-recording-ffmpeg-segment.md
git commit -m "feat(web): desktop recording directory picker and verification notes"
```

---

## 验收清单

**Part A（fnOS）**

- [ ] 设置页「录像」仅 fnOS（health `recording:true`）或桌面（`recBase`）出现；安卓 / TV、普通浏览器直连 go2rtc 无感知。
- [ ] 默认录像落在 fnOS `data-share` 共享目录（`文件管理 → 应用文件` 可见），只在候选目录（`data-share` / 授权目录 / 应用数据）之间切换，不接受手填路径。
- [ ] 开启后每路独立持续录制为 mp4 分片，可分片时长 / 保留天数 / 容量上限；磁盘 <1GiB 停录、>2GiB 恢复。
- [ ] 下载 / Range 播放 / 删除经鉴权，路径穿越被拒，活动分片不可删。
- [ ] 画质切换、摄像头离线恢复、网关重启 / 强杀不留僵尸 ffmpeg，不破坏既有分片。
- [ ] Linux x64 LGPL ffmpeg 随 fpk 打包，SHA256 固定、无 GPL 配置、许可文档齐全。

**Part B（桌面端）**

- [ ] `-recording-only` 侧车只监听回环、仅暴露 `/recording/*` 与 `/__imi/health`，回环 token + 精确 CORS。
- [ ] Windows / macOS 桌面包自带 `imi-gateway` 与对应平台 LGPL ffmpeg，退出 / 强杀无残留 ffmpeg。
- [ ] 默认保存到系统视频目录下 `IMI-LAN`，支持目录选择；桌面下载 / 播放 / 删除 / 画质切换正常。
- [ ] 既有桌面直播、云台、扫码、防火墙、更新、端口探测行为无回归。

**通用**

- [ ] `go test ./...`（含 `GOOS=windows`/`darwin` 编译）、`npm test`、`npm run verify`、`python scripts/check-versions.py` 全绿。

## 风险与待验证项

| 项 | 影响 | 处置 |
| --- | --- | --- |
| `data-share` 在现有安装升级 / 本地重装时是否自动补建；`permission.rw` 与 `privilege.username` 的精确匹配行为 | 默认目录可能落到 fallback 或权限被拒 | Task 7 / Task 10 真机验证；未生效自动回退 `$TRIM_PKGVAR/recordings`；`permission.rw` 显式写 `["imi_lan"]` |
| `TRIM_DATA_SHARE_PATHS` / `TRIM_DATA_ACCESSIBLE_PATHS` 的分隔符与是否含不存在路径、是否在启动脚本环境可见 | 候选列表解析错误 | 真机 `echo` 确认后写单测；解析器对空/重复/不存在容错 |
| 撤销授权 / 离线卷导致当前目录不可写 | 录制失败 | 写探测 + 状态报错 + 不自动回退，用户重选；保留策划分片清理跳过失败目录并记录 |
| go2rtc 转码开启时 RTSP 输出可能是转码流 | 录制吃 CPU、画质下降 | Task 1 实测；退路见 §2 |
| producer 画质切换重启，ffmpeg 可能 2–5 秒无数据 | 切换瞬间缺几秒 | 监督器主动轮询 + 退避重启；真机 Task 10 验证 |
| H.265 分片浏览器不解码 | 内联播放失败 | 提示下载用播放器打开；转码回放列后续 |
| 进程被 `kill -9` 时当前分片缺 `moov` | 最多丢最后一片 | 已知限制写入文档；桌面 Windows 用 Job、macOS 用进程清单兜底清理 |
| 上游 LGPL ffmpeg 资产（Linux/Windows BtbN、macOS dfloresc）被覆盖或来源变更 | 构建哈希失败 / 供应链风险 | 固定带日期 tag 资产 + SHA256 锁定；失败即报错，留环境变量覆盖口子并记录来源；macOS 归档注明第三方 CI 构建并保留 `BUILDINFO.txt` |
| macOS 无签名应用内子进程被 Gatekeeper / quarantine 拦截 | 桌面 Mac 录像不可用 | afterPack 对 ffmpeg/gateway ad-hoc 签名；macOS 实机按 Task 14 验收；无真机时明确标记未验证 |
| Windows Job Object 依赖 `golang.org/x/sys/windows` | 网关新增依赖 | 仅 windows build tag 引入；CI/本地 `go mod` 拉取走 GOPROXY；对非 Windows 二进制无影响 |
| 桌面侧车跨源 Cookie / CORS 在 Electron 版本演进后行为变化 | 桌面前端无法访问录像 API | 仅放行精确回环源 + SameSite 默认；Task 14 在 Electron 45 实机验证；失败可用 `X-IMI-Token` 头兜底（fetch 路径） |
| 桌面端录制只在应用运行时进行 | 用户误以为像 NAS 一样 24h | 设置页与 README 明示；默认目录放系统视频文件夹便于发现 |
| 存储容量 | NAS 盘被写满 | 容量上限 + 磁盘 1/2 GiB 滞回保护；清理周期 5 分钟；设置页估算提示 |
