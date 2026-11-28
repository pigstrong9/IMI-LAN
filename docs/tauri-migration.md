# IMI-LAN 桌面端 Tauri 迁移设计

> 状态:设计草案(尚未实现)
> 目标:用 Tauri 2(Rust)替换现有 Electron 桌面壳,显著降低安装包体积与空闲内存占用。
> 范围:一期 Windows,macOS 二期;迁移期间 Electron 版(`desktop/`)继续维护。

---

## 1. 现状梳理

`desktop/main.js`(685 行)本质上是「进程管理器 + 托盘 + 窗口状态」,UI 全部由 go2rtc 托管的 `web/` 提供。

### 1.1 Electron 壳的职责

- **引擎管理**:spawn `go2rtc -config`,探测端口 19840,`netstat` 找 PID / `taskkill`,异常退出自动拉起 + 10 秒 watchdog
- **二维码助手**:`qr-login.js`(1107 行 Node),按需唤醒 / 空闲 5 分钟自退,随机 ctl 端口通过 `?ctl=` 注入页面,退避重试
- **窗口**:单实例、关窗隐藏托盘、闲置 10 分钟销毁窗口以释放 Chromium 解码内存、位置/大小/全屏持久化、外链交系统浏览器
- **托盘**:打开 / 重启引擎 / 开机自启 / 修复防火墙 / 内存释放开关 / 退出
- **防火墙**:`netsh advfirewall` 规则自检 + PowerShell `RunAs` 写规则(仅当路径不匹配时弹一次授权)
- **版本注入**:`?appVer=` 给 `web/update.js` 做 GitHub 静默更新检查

### 1.2 Web 前端

`web/` 是三端共用的约 8400 行原生 JS(无框架),只和两个本地 HTTP 服务通信:

- go2rtc `127.0.0.1:19840`:`/api/*`、`/ptz`、`/ptz/spec`、`/api/ws`(视频主链路 WebSocket)、`/hls/*`
- 二维码助手 `127.0.0.1:19841`:`/qr/*`、`/rooms`

前端**没有使用 Electron IPC**,这是迁移的最大有利条件。

### 1.3 已确定的设计选择

| 决策点 | 选择 |
|---|---|
| 二维码助手运行时 | 移植成 Rust,嵌入 Tauri 后端(不随包带 node.exe) |
| 前端加载方式 | 资源打进 Tauri + 本地代理(而非外链加载 go2rtc 页面) |
| 一期平台 | 先 Windows,macOS 二期 |
| 过渡策略 | Electron 与 Tauri 并存一段时间 |

---

## 2. 目标架构

```
Tauri 主进程 (Rust)
├─ WebView2 窗口  →  http://127.0.0.1:<随机端口>/?app=1&shell=tauri&appVer=x.y.z
├─ 本地 HTTP 服务 (axum,仅绑定 127.0.0.1)
│   ├─ 静态资源   : web/ 编译期内嵌(rust-embed / include_dir)
│   ├─ /api/*  /ptz  /ptz/spec  /api/ws(WS)  /hls/*  → 反向代理 → go2rtc:19840
│   ├─ /qr/*  /rooms  /health                      → 内置 Rust 助手模块
│   └─ /_ctl/* (可选:托盘触发的重启/退出等操作)
├─ 引擎 supervisor : spawn / 端口探测 / 看门狗 / 重启
└─ 托盘 / 单实例 / 自启 / 窗口状态 / 防火墙自检
```

### 2.1 为什么用「本地代理 + 内嵌资源」而不是 `tauri://` 自定义协议

- `/api/ws` 是视频主链路,自定义 scheme 无法干净地代理 WebSocket 升级
- localhost 是 secure context,WebRTC / WebCodec / 硬件解码正常
- 前端里所有相对路径(`/api/...`、`/ptz`、`/api/ws`)几乎可以原样保留
- 后端完全掌控 Origin/CORS,以后要补本机 API 鉴权(现状无鉴权,见 README)也有落点

### 2.2 职责映射(Electron → Tauri 2)

| 职责 | Electron | Tauri 2 |
|---|---|---|
| 进程管理 | `child_process` | `std::process::Command` + 自写 supervisor |
| 单实例 | `requestSingleInstanceLock` | `tauri-plugin-single-instance` |
| 托盘 | `Tray` / `Menu` | `tauri::tray`(v2 原生) |
| 开机自启 | `setLoginItemSettings` | `tauri-plugin-autostart` |
| 窗口状态 | 自写 `window-state.json` | `tauri-plugin-window-state` |
| 外链 / 弹窗 | `shell.openExternal` / `dialog` | `tauri-plugin-shell` / `tauri-plugin-dialog` |
| ctl 唤醒服务 | `http.createServer` | 合并进本地代理服务(助手改为常驻后不再需要) |
| 防火墙修复 | `netsh` + PowerShell `RunAs` | Rust 调 PowerShell,策略不变 |
| 配置目录 | `app.getPath` | `app.path()`(`app_data_dir()` / `resource_dir()`) |

### 2.3 Rust 模块划分建议

```
src-tauri/src/
├── main.rs          # 启动编排、插件注册
├── engine.rs        # spawn / kill / port_open / pid / watchdog / restart
├── helper.rs        # 二维码助手(移植自 qr-login.js)
├── proxy.rs         # 本地 HTTP 服务:静态资源 + 反向代理 + 助手路由
├── yaml_edit.rs     # go2rtc.yaml 按块编辑(保留注释)
├── tray.rs          # 托盘菜单
├── window.rs        # 关窗隐藏、闲置释放、外链拦截
├── firewall.rs      # Windows 防火墙自检与修复
└── paths.rs         # 路径与首次运行配置复制
```

---

## 3. 二维码助手移植(qr-login.js → `helper.rs`)

### 3.1 功能清单与实现要点

| 功能 | JS 现状 | Rust 实现要点 |
|---|---|---|
| 二维码会话 | `/qr/new` 调 `longPolling/loginUrl`,JSONP 解析,抓 QR 图,长轮询 `waitScan` | `reqwest`(cookie 持久化) + 手写 JSONP 解析 + 轮询 |
| 凭据收集 | 跟 location 跳转链最多 12 跳,从 Cookie 取 `serviceToken`,从 `Extension-Pragma` 头取 `ssecurity`;缺失时用 passToken 走 `serviceLogin` 兜底 | 保留「跟链 → 提 Cookie/头 → 兜底登录」完整顺序,这是踩过 70016 风控坑的逻辑 |
| 云端签名 | `rc4` + `sha1`/`sha256` + 12 字节随机 nonce、`rc4_hash__` | `rc4` crate 或自写约 20 行 + `sha1`/`sha256`/`base64` |
| 房间/设备 | `/rooms`,TTL 缓存 10 分钟、失败退避 3 分钟 | `Mutex<HashMap>` + 时间戳缓存 |
| YAML 写入 | `saveToken` 按「块」替换 `xiaomi-credentials` / `xiaomi:` 段,保留注释,原子 tmp+rename,mode 0600 | **不要**用通用 YAML 序列化整体重写,照搬按行定位块的编辑器,否则会丢用户配置与注释 |
| 引擎重启 | Windows 为 `spawn` 模式(kill + port wait + respawn);macOS 为 `api` 模式 | 与 `engine.rs` 共用一套进程管理 |
| HTTP 路由 | `/health` `/qr/new` `/qr/image` `/qr/status` `/qr/cancel` `/rooms`,含 CORS | 合并进本地代理服务的同一路由器 |

### 3.2 注意事项

- **`qr-login.js` 不能删除**:`启动监控.bat` 和 fnOS 网关仍在使用。Tauri 是另起一份 Rust 实现,二期可考虑让网关也复用。
- 移植风险最高的是**凭据收集顺序和签名**,应把 JS 当参考实现逐段对照,用真实扫码日志做回归,不要凭猜测简化。
- 一期只做 Windows `spawn` 模式;macOS 的 `api` 重启模式留到二期。

---

## 4. 前端改动(尽量小,且双壳兼容)

Electron 要并存,改动必须对两个壳都安全。用 URL 参数区分即可,Tauri 加载时带 `shell=tauri`:

- `QR_ORIGIN`:Tauri 下改为 `''`(同源,走本地代理);Electron 下维持 `127.0.0.1:19841`
- `wakeHelper` / `sleepHelper`:Tauri 下变为 no-op —— 助手已在进程内常驻,不再需要按需唤醒 / 5 分钟自退(省掉一个约 70MB 的 Node 进程)
- `appVer` 仍从 URL 注入,`web/update.js` 不用改
- 其余 fetch / WS / PTZ 路径全部不动

这样 `desktop/` 的 Electron 壳继续工作,前端只增加几行条件分支。

---

## 5. 进程生命周期(对齐现有行为)

- **启动**:单实例锁 → 读配置 → 引擎(若 19840 已被占用则复用)→ 启本地代理 → 建窗 → 建托盘 → Windows 防火墙自检
- **助手**:一期常驻于主进程,不再有独立进程和 idle 退出;若之后担心闲置占用,清空会话状态/缓存即可,无进程级开销
- **关窗**:隐藏到托盘;闲置 10 分钟销毁 WebView 窗口以释放解码内存(WebView2 同样适用)
- **自启 / 窗口状态 / 外链**:沿用现有策略,换 Tauri 插件/API 实现
- **卸载 / 退出**:`before-quit` 等价逻辑,保存状态、停止引擎、释放资源

---

## 6. 打包与 CI

- 一期 Windows:**NSIS**(对齐现有安装体验),后续可加 MSI(WiX)
- 随包资源:`go2rtc.exe` + `go2rtc.yaml` 模板 + 图标;**不再需要 node.exe**,`web/` 已编译期内嵌
- 新增 `.github/workflows/build-tauri.yml`;现有 `build-dmg.yml` 继续服务 Electron mac,二期替换
- 不打包 `bin/ffmpeg.exe` 的 GPL/LGPL 策略保持不变
- 开发期:代理服务支持从磁盘读取 `web/`,避免每次改前端都重新编译 Rust

---

## 7. 阶段计划

| 阶段 | 内容 | 关键验证 |
|---|---|---|
| 0 · spike(1~2 天) | 最小 Tauri 窗口 + 内嵌资源代理 | **H.265 在 WebView2 能否播放**;`/api/ws` 代理的稳定性与延迟;内存对比 |
| 1 · 核心 | Rust 助手移植 + 代理路由 + 引擎 supervisor(最大块) | 扫码全流程、房间读取、YAML 写入、引擎重启 |
| 2 · 外壳 | 托盘 / 窗口状态 / 自启 / 防火墙 / 打包 | 关窗托盘、换目录后防火墙自检、开机自启 |
| 3 · 灰度 | 与 Electron 版对照回归 | 断流重连、云台、更新红点、多摄像头、长时间稳定性 |
| 4 · mac 二期 | WKWebView 验证 + `api` 重启模式 + dmg | H.265、Gatekeeper、配置目录 |

---

## 8. 风险清单

- **H.265 / WebView2 兼容性**:阶段 0 决定 go/no-go;Electron 现在显式开了 `enable-features=PlatformHEVCDecoderSupport`,Tauri 侧需注入等价的 WebView2 额外参数(具体 API 按选定 Tauri 版本确认)。若不达标,兜底是 go2rtc 转码 H.264,但有 CPU 开销和 ffmpeg 的 LGPL/GPL 分发问题。
- **助手移植正确性**:凭据收集顺序、RC4/SHA 签名、Cookie 链。
- **WS 代理稳定性与延迟**:视频主链路,需实测。
- **双壳前端兼容**:`shell=tauri` 分支不能影响 Electron。
- **WebView2 运行时缺失**:需带 bootstrapper(Win11 基本内置)。

---

## 9. 预期收益与代价

- **安装包**:约 150–250MB → **15–25MB**(go2rtc 约 15MB 是大头,Rust 二进制几 MB,web 内嵌约 0.3MB)
- **常驻进程**:少一个 Node 助手(约 70MB);空闲内存主要剩 WebView2
- **主要成本**:从「套壳」变成「移植 1107 行助手」,这是项目最大工作量与风险点
- **不变**:`web/` 三端共用、go2rtc 补丁、更新检查策略、登录流程

---

## 10. 实施进度

### 已完成(第一版可运行骨架)

- `tauri/` 工程脚手架:依赖、配置、capabilities、图标、资源准备脚本
- Rust 后端模块:`engine` / `helper` / `xiaomi` / `yaml_edit` / `proxy` / `window` / `firewall` / `paths`
- 二维码助手已移植为 Rust 模块(二维码会话、凭据链、云端签名、房间查询、YAML 按块写入、引擎重启)
- 本地代理:web/ 编译期内嵌 + `/api/*` `/ptz` `/hls/*` 反向代理 + `/api/ws` WebSocket 转发 + 助手同源路由
- 托盘、单实例、开机自启、窗口状态、关窗隐藏、防火墙自检/修复入口
- `web/app.js` 增加 `shell=tauri` 分支,Electron 版行为不变
- Windows WebView2 注入 H.265 硬解参数

### 已验证

- `cargo check` / `cargo build` 通过(仅剩 2 个 deprecated 警告)
- 应用可启动,代理监听随机端口并加载出完整页面,浏览器控制台无报错
- `/api/streams` 经代理返回 200;`/api/ws` WebSocket 升级成功
- 开发模式复用仓库根目录 go2rtc;安装版因 appId 相同可直接复用 Electron 版配置

**阶段 0(H.265 go/no-go)已通过 —— 这是本项目最大的技术风险点,现已排除:**

- 通过 WebView2 远程调试协议(CDP)直接进入 Tauri 窗口内的页面验证,不是外部浏览器模拟
- WebView2 157.0.4341.60 + `--enable-features=PlatformHEVCDecoderSupport`:
  - `MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"')` → `true`
  - WebRTC 编解码列表**不含 H.265**,但 go2rtc 的 MSE 路径可用
  - 实测播放一路 864×480 H.265 主码流:`readyState=4`、模式 MSE、首帧约 3.5 秒、`currentTime` 持续前进、无 error
  - 应用自身 4 路摄像头全部正常出画(截图人工确认后已删除,避免留存私人画面)
- 结论:**不需要走 go2rtc 转码 H.264 兜底**

**Rust 助手回归(通过 CDP 在真实页面内调用):**

- `/health` → `{"ok":true}`
- `/qr/new` → 生成 sid + PNG data URL(有效期 300 秒),`/qr/image` 返回 200 image/png,`/qr/status` 为 `waiting`,`/qr/cancel` 后变为 `canceled` —— 二维码会话与小米 loginUrl/图片获取链路已通
- `/rooms` 需要配置里有完整凭据(`xiaomi-credentials` 段);当前应用数据目录只有模板配置,返回 404 属预期。用仅含 passToken 的配置测试会触发小米 70016(与 README 描述一致,属预期行为,说明签名/登录路径确实被走到)

可复用验证脚本:`tauri/scripts/probe-h265.mjs`、`tauri/scripts/test-helper.mjs`(通过 `CDP_PORT` 指定调试端口)。

### 扫码登录实测(2026-11-20,全部修复)

真实手机扫码逐轮验证,修了 5 个 bug:

1. **`wait_scan` 超时过短**:reqwest 全局 20s 超时短于米家长轮询等待时间,每次都在收到扫码结果前 `TimedOut` → 长轮询改用 75s 专用 client
2. **`userId` 类型**:米家返回数字,代码用 `as_str()` 漏掉(JS 版用 `String()`)→ 兼容 String/Number
3. **`save_token` 漏写 `xiaomi:` 段**:只写了 `xiaomi-credentials`,引擎读不到账号,`/api/xiaomi` 返回空 → 补写扁平 passToken 段
4. **扫码后 `engine.restart()` 刷新页面**:打断了前端 `onQrDone → loadDevices → showStep('devices')`,设备列表弹不出来 → 扫码后重启不刷新,仅托盘手动重启刷新
5. **token 取值时机错误(导致 invalid signature)**:`service_token`/`c_user_id` 在 serviceLogin 兜底**之前**从 cookie jar 取值;兜底会轮换 serviceToken(172→236 字符),保存了中间态 token → 云 API 返回 `invalid signature`。改为兜底完成后再取值,与 JS 版一致

验证结果(全部 200):
- `/api/xiaomi` → 读出 5 个摄像头(含 did、IP、model)
- `/rooms` → 读出 5 个房间映射与在线状态
- 前端 `localStorage` 已记录账号,设备列表弹窗可正常读取
- `engine.log`: `xiaomi: using saved credentials (no account login)`

### 未完成 / 待验证

- 勾选设备并添加后,视频流正常显示(已验证 H.265 MSE 播放,需走完整添加流程再确认)
- 长期运行时 token 轮换写回(JS 版 `persistRefreshedToken`,Rust 助手 `/rooms` 已有等价逻辑,扫码路径保存的就是最终值)
- ~~UI 小问题:WebView2 下 WebRTC 优先尝试 H.265 会报 `codecs not matched`~~ —— 已修复:`shell=tauri` 下播放器直接使用 `mse,mjpeg` 模式,复测无报错、画面正常
- ~~正式 NSIS 打包与 GitHub Actions~~ —— 已新增 `.github/workflows/build-tauri.yml`(下载 go2rtc 1.9.15 → 打两个补丁 → 交叉编译 Windows 引擎 → Tauri CLI 构建 NSIS → 上传 Release),**尚未实际跑过 CI**
- 托盘「闲置释放内存」开关接入 prefs
- 防火墙规则缺失时自动弹一次授权(当前仅记日志 + 托盘手动修复)
- macOS 二期
