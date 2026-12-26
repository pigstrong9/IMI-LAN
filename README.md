<div align="center">

<img src="desktop/assets/icon.png" width="84" height="84" alt="IMI-LAN Logo" />

# IMI-LAN

**米家摄像头，终于有个好用的客户端了。**

官方客户端即使连着同一个 Wi-Fi 也常绕道公网，卡顿、界面老旧。<br/>
IMI-LAN 直接在本地拉流，**0.3–2 秒秒开**，多画面同屏、本地云台、米家扫码即用，闲置旧平板和电视盒子也能直接变身 24 小时监控墙。

支持 **Windows · macOS · 安卓手机/平板 · Android TV / 电视盒子 · 飞牛 fnOS · 群晖 DSM 7**。开源免费，不改固件，不影响米家 App 正常使用。

<p>
  <a href="https://github.com/pigstrong9/IMI-LAN/releases/latest">
    <img src="docs/assets/badges/latest-release.svg" alt="最新版本 v2.2.5" />
  </a>
  <a href="https://github.com/pigstrong9/IMI-LAN/releases">
    <img src="docs/assets/badges/downloads.svg" alt="总下载 2,600" />
  </a>
  <img src="https://img.shields.io/badge/平台-Win%20%7C%20macOS%20%7C%20Android%20%7C%20TV%20%7C%20fnOS%20%7C%20DSM-334155?style=flat-square" alt="Platforms" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-6366f1?style=flat-square" alt="MIT License" />
  </a>
</p>

<p>
  <a href="#下载安装">下载安装</a> ·
  <a href="#功能">功能一览</a> ·
  <a href="#隐私与安全">隐私安全</a> ·
  <a href="#支持的摄像头">支持机型</a> ·
  <a href="#常见问题">常见问题</a>
</p>

<br/>

<img src="docs/screenshots/01-grid-dark.png" width="100%" alt="IMI-LAN 暗色多画面主界面" />

</div>

---

> ⚠️ **直播仅限局域网内使用**：设备必须与摄像头连接**同一个路由器**，外出（4G / 5G / 外网）无法观看直播。
> 直播画面不经过任何公网中转或云端服务——这是直播画面不会离开你家的原因。需要远程查看直播的话得自行架设 VPN 或内网穿透，本项目不提供这类方案，也不对其稳定性与安全性作保证。
> ℹ️ **云端事件例外**：历史事件列表、缩略图与回放片段来自小米云，查看这些事件需要联网并经小米云端；直播仍为局域网直连，两者互不依赖。

---

## 功能

- **局域网直连，告别公网中转卡顿**：原版 PC 客户端即使在同一个 Wi-Fi 下也常绕道公网节点。IMI-LAN 直接在本机和摄像头之间拉流，延迟通常只有 0.3–2 秒，开 4 路画面依然丝滑。
- **米家扫码即用，零门槛上手**：不用抓包、不用手写配置文件。打开软件点「添加摄像头」，用手机米家 App 扫一下码，自动同步你的设备名称和房间分组，勾选即可观看。
- **多画面同屏 + 沉浸式墙模式**：支持 `1×1 / 2×2 / 3×2 / 3×3 / 全部` 多种窗口布局，按房间一键筛选；开启左下角**墙模式**后无边框、无按钮满屏铺开，很适合电脑副屏或放在桌上的旧平板当全天候监控墙。
- **局域网本地云台控制**：双击任意画面进入大屏查看，打开方向盘即可控制云台上下左右转动，松手即停；吊装/吸顶摄像头可在设置里一键反转方向，还能调轻点步长。
- **安卓手机 / 平板独立运行**：无需依赖电脑或 NAS，装上 APK 就能在手机或旧平板里直接跑，专门做了平板大按钮与触屏缩放适配，后台常驻断线自动重连。
- **Android TV / 电视盒子，遥控器就能操作**：同一个 APK 直接侧载到电视或盒子（安装包已声明 leanback 启动入口）。系统识别为电视且**没有触摸屏**时自动切换 10-foot 界面：字号与按钮整体放大、高对比焦点环，方向键按屏幕位置就近移动焦点，OK 键确认、返回键退出；触屏设备不会被误套 TV 皮肤。
- **飞牛 fnOS 原生应用包**：直接下载 `.fpk` 安装到飞牛 NAS，免配 Docker。装好后全家电脑、手机、平板、电视都能通过浏览器打开看监控，自带登录密码保护。
- **飞牛版连续录像到 NAS（新）**：在「设置 → 录像」里开启后，每路摄像头按分片持续录制为 mp4 并保存到飞牛「文件管理 → 应用文件」的 `imi-lan/recordings` 共享目录（也可选已授权目录）；支持分片时长、保留天数、容量上限、磁盘空间保护，网页内可回放、下载与删除。首版只录视频不录音频；摄像头原始流多为 H.265/HEVC，浏览器无法直接解码时回看页会自动调用网关转码为 H.264 播放（首次播放需等待，结果缓存在 `.transcode/`）。详情见 [fpk/README.md](fpk/README.md)。
- **群晖 DSM 7 原生应用包**：提供 `x86_64` 与 `ARMv8` 两个架构的 `.spk`，套件中心「手动安装」即可。装好后访问 `http://<群晖IP>:1984`，首次安装会在完成页显示初始访问密码（需 DSM 7.2+ 与官方 Node.js v22 套件，详见 [synology/README.md](synology/README.md)）。
- **顺手的日常细节**：每路独立「高清 / 流畅」切换与 5 格实时信号条、一键截图（JPG）、浏览器本地录像（WebM）、画中画、局部放大平移（Ctrl + 滚轮 / 双指捏合）、亮暗双色主题，切后台 2 分钟自动休眠释放内存，回来秒连。

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/02-viewer-ptz.png" alt="单画面大屏与本地云台控制" />
      <br/><sub><b>单画面大屏 + 局域网云台控制</b>：方向盘随按随转，底部胶囊秒切镜头</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/04-wall-mode.png" alt="无边框 2×2 沉浸式墙模式" />
      <br/><sub><b>无边框「墙模式」</b>：副屏或闲置旧平板一键变身 24 小时监控墙</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/03-qr-login.png" alt="米家 App 扫码登录" />
      <br/><sub><b>米家 App 扫码即连</b>：免抓 Token，自动拉取房间与中文设备名</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/05-settings-light.png" alt="亮色主题与细节设置" />
      <br/><sub><b>亮 / 暗双主题 + 细致设置</b>：多窗口布局、画质、云台反转随心调</sub>
    </td>
  </tr>
</table>

---

## 下载安装

前往 **[Releases 最新版本页面](https://github.com/pigstrong9/IMI-LAN/releases/latest)**，按你的设备下载对应安装包即可，**不需要装 Node.js、Python 或任何运行环境**：

| 平台 | 下载文件 | 安装方式 |
| --- | --- | --- |
| **Windows**（64 位） | `IMI-LAN-Setup-<版本>-win-x64.exe` | 双击安装，无需管理员权限，支持托盘常驻与开机自启 |
| **macOS**（M 系列芯片） | `IMI-LAN-<版本>-mac-arm64.dmg` | 拖进「应用程序」即可（仅支持 Apple Silicon） |
| **安卓手机 / 平板 / TV** | `imi-lan_<版本>_arm64_release.apk` | 直接侧载安装（arm64-v8a），无需电脑或 NAS；同一个 APK 也能装到 Android TV / 电视盒子 |
| **飞牛 fnOS**（x86 NAS） | `imi-lan_<版本>_x86.fpk` | 飞牛应用中心「手动安装」，或通过 FnDepot 源安装（见下）；装完访问 `http://<飞牛IP>:1984` |
| **群晖 DSM 7**（x86_64 NAS） | `imi-lan_<版本>-<build>_x86_64.spk` | 套件中心「手动安装」（未签名包，需先把信任级别设为「任何发行者」）；需 DSM 7.2+ 与官方 Node.js v22 套件；装完访问 `http://<群晖IP>:1984` |
| **群晖 DSM 7**（ARMv8 NAS） | `imi-lan_<版本>-<build>_armv8.spk` | 同上；ARMv8 仅通过交叉编译与结构校验，尚未在真机验证 |

> 每个版本同时附带 `SHA256SUMS.txt` 校验文件，下载后可自行核对完整性。

### 通过 FnDepot 商店安装（飞牛 fnOS）

不想每次手动上传 FPK，可以用社区第三方商店 [FnDepot](https://github.com/EWEDLCM/FnDepot) 添加本项目的应用源，之后直接在商店里安装和升级：

1. 先在飞牛「应用中心 → 手动安装」装上 `fndepot.fpk`（从 [FnDepot 仓库](https://github.com/EWEDLCM/FnDepot) 下载），客户端版本需 **> 0.0.7**。
2. 打开 FnDepot → **「添加外部源」**，填入本仓库地址 `https://github.com/pigstrong9/IMI-LAN`。
3. 在源里找到 **IMI-LAN** 并安装；装完访问 `http://<飞牛IP>:1984`，用户名 `imi`，密码为安装向导里设置的密码。

源索引是本仓库根目录的 [`fnpack.json`](fnpack.json)；也可以直接添加 JSON 直链 `https://raw.githubusercontent.com/pigstrong9/IMI-LAN/main/fnpack.json`。国内访问 GitHub raw 不稳定时，可在直链前加 `https://gh-proxy.com/` 代理前缀。

> FnDepot 是社区第三方商店，非飞牛官方；本项目源目前只提供 **x86** 架构的飞牛包。使用第三方商店请自行评估风险并做好数据备份。

### 三步开始使用

1. **打开 IMI-LAN**（先确认这台设备和摄像头连的是**同一个路由器**；飞牛版请用局域网内任意浏览器打开 `http://<飞牛IP>:1984`，用户名固定 `imi`，密码为安装向导里设置的密码；群晖版访问 `http://<群晖IP>:1984`，密码为安装完成页显示的初始密码）。
2. 点右上角 **「＋ 添加摄像头」**，用手机 **米家 App 右上角「＋ → 扫一扫」** 扫描屏幕上的二维码并确认。
3. 勾选你想看的摄像头，点击添加，画面立刻就会出来。

### 关于首次打开的系统提示

个人开源项目未购买商业代码签名证书，首次运行可能会遇到系统拦截，按下面一步放行即可：

- **Windows**：SmartScreen 蓝屏提示时，点 **「更多信息」→「仍要运行」**。安装时如果弹出管理员授权，请点「是」——IMI-LAN 会借此自动写入**仅限当前局域网**的入站规则（专用/公用网络都覆盖），不用再手动勾选。若摄像头仍超时，点卡片上的错误码 →「修复网络权限」，或右键托盘图标 →「修复网络权限（管理员）」重试。
- **macOS**：首次双击如提示无法验证开发者，在「应用程序」里 **右键 →「打开」** 即可（仅需一次）。
- **安卓**：安装时允许「安装未知来源应用」；部分老机型 WebView 解码 H.265 较吃力，安卓端默认优先走「流畅」子码流，可在卡片底部随时切回「高清」。

---

## 隐私与安全

很多朋友第一次用会担心：**「要扫米家二维码，我的账号和监控画面安全吗？」** 这里把数据流向摊开讲清楚：

- **视频画面绝不经过任何第三方服务器**：连接建立时仅用你的令牌向小米官方换取一次本地加密密钥，之后音视频流和云台指令**只在你家路由器内网里跑**。这也是它不能在外网查看的原因：没有公网中转，画面才出不了你的路由器。
- **不保存密码，令牌只留在本机**：扫码或登录后的令牌直接写在你本机配置里，应用本身不含任何云端后台、遥测或广告代码，全部源码公开可查。
- **默认只在本地回环监听**：Windows / macOS 版仅监听 `127.0.0.1`（局域网其他设备无法访问）；安卓版额外带应用私有随机令牌隔离；飞牛版提供局域网访问并强制密码验证。
- **随时可彻底清除**：卸载应用或删除配置里的 `xiaomi:` 段即可清空本机令牌；如果在米家 App 里修改密码或下线设备，旧令牌会立刻失效。

> 提示：请勿把安装目录里的 `go2rtc.yaml` 打包发给别人（里面包含你的登录令牌）；如在电脑上运行不受信任的第三方软件，桌面版 `127.0.0.1:19840` 无额外口令保护，建议改用带网关隔离的安卓版或飞牛版。

---

## 支持的摄像头

2020 年以后的小米 / 创米 / xiaovv 摄像头大多使用统一的 `miss` 局域网协议，**无需等软件更新，装上就能直接试**。以下为社区与作者已实测通过的代表型号：

| 型号标识 | 常见名称 | 云台控制 | 备注 |
| --- | --- | :---: | --- |
| `chuangmi.camera.029a02` | 米家 360° 2K 云台版 | ✅ | 实测稳定 |
| `chuangmi.camera.039c01` | 小米智能摄像机 2 云台版 | ✅ | 实测稳定 |
| `chuangmi.camera.061a01` | 小米智能摄像机 3 Pro 云台版 | ✅ | 实测稳定 |
| `chuangmi.camera.81ac1` | 小米智能摄像机 C700 | ✅ | 已修复约 110 秒断流问题 |
| `chuangmi.camera.12ab1` | 创米系列云台机型 | ✅ | 实测稳定 |
| `xiaovv.camera.q8` | xiaovv 智能云台摄像机 2K | ✅ | 实测稳定 |
| `xiaovv.camera.fjcam3` | xiaovv 云台机型（母婴看护类） | ✅ | 实测稳定 |
| `mijia.camera.v3` | 米家智能摄像机 1080P | — | 固定机，走 TUTK 协议可能略慢 |
| `madv.cateye.mi3iot` | 小米智能门铃 3 | — | 电池设备，休眠唤醒需几秒 |

> **你的型号不在这张表里？** 只要设备在米家 App 里在线，大多数新款云台机都会自动出现并自带方向盘开关（已知固定机和门铃会自动隐藏云台）。实测好用或遇到兼容问题，欢迎到 [Issues](https://github.com/pigstrong9/IMI-LAN/issues) 留言报一下型号，帮后面的朋友避坑。

---

## 常见问题

- **在外面（外网 / 4G / 5G）能看吗？**
  **直播不能。** 设备必须和摄像头连在**同一个路由器网段**，出门用手机流量或外网是看不到直播画面的——这正是「直播画面不出内网」的前提，直播不含任何公网中转或云端服务，所以也没有外网入口。如确实需要远程查看直播，得自行架设 VPN 或内网穿透；本项目不提供这类方案，也不对其稳定性与安全性作任何保证。另外 Windows / macOS 桌面版只监听 `127.0.0.1`，仅本机可看；想让家里其他设备也能看，用飞牛 fnOS 版（局域网访问 + 密码验证）或安卓版。
  **例外：云端事件**（历史事件列表、缩略图、回放片段）来自小米云，查看需要联网，凭据只留在引擎侧、不下发前端。这与直播的「局域网直连」是两条独立链路。
- **电视 / 盒子怎么装？遥控器怎么操作？**
  用**同一个安卓 APK**（arm64）侧载到 Android TV 或电视盒子即可，安装包已声明 leanback 启动入口，电视桌面会显示应用图标。系统识别为电视且没有触摸屏时自动切成 10-foot TV 模式：方向键按屏幕位置就近移动焦点，OK 键确认，返回键退出；单画面查看时方向键用于选按钮而不是切台，输入框里左右键照常编辑、上下键可以离开，不会被焦点锁死。触屏设备（部分平板会误报 leanback）不会被套上 TV 皮肤；想在这类设备或电脑浏览器上预览 TV 界面，可在地址后加 `?tv=1` 强制开启。
- **想让浏览器开机直接进墙模式？**
  在地址后加 `?wall=1`（例：`http://<飞牛 IP>:1984/?wall=1`），页面加载后直接跳过首页进入墙模式，适合设为浏览器启动页 / 开机自启页。按 `Esc` 或点击右上角 × 可临时退出，刷新后会再次进入。注意三点：浏览器不允许网页在无用户点击时自动请求全屏，若要去掉地址栏需用 kiosk 方式启动浏览器（如 Chrome / Edge 快捷方式加 `--kiosk` 或 `--start-fullscreen`）；飞牛版有密码验证，需先登录过（登录状态保持 30 天，过期后需重新登录一次）；墙模式显示哪些摄像头沿用当前「房间 / 窗口布局」设置，想一次看全部请把布局设为「全部」。
- **报错看不懂，比如 `HTTP 500` 或「摄像头无响应」？**
  界面现在会把原始错误翻译成**原因 + 处理步骤**，并带一个 `E-xxx` 短码。点错误文字即可展开处理建议；常见码的含义见 [错误码对照表](docs/ERROR-CODES.md)。如果按步骤仍无法解决，到「设置 → 其他 → 复制诊断信息」生成一段**已自动脱敏**的文本，粘贴到 [Issues](https://github.com/pigstrong9/IMI-LAN/issues/new/choose) 即可；不需要、也不要发送 `go2rtc.yaml` 原文。
- **画面一直显示「连接中」或「连接超时」？**
  先确认电脑/平板和摄像头连的是**同一个路由器网段**（别连在访客 Wi-Fi），并彻底退出原版 `IMI Camera`（老机型被它占着会连不上）。如果换过路由器导致摄像头 IP 变了，点「设置 → 重新导入摄像头」刷新即可。
- **家里用的 Mesh 路由器（如 TP-Link Deco），个别摄像头死活连不上？**
  部分 Mesh 路由器的「客户端漫游 / Mesh Technology」会代理局域网 UDP 包导致握手失败。在路由器后台给那台摄像头关掉该选项并重启摄像头，一般马上就好。
- **吊装 / 倒装的摄像头，按左却往右转？**
  打开右上角或左下角的「设置 → 云台」，把「方向反转」改成 **全反**（或单独选左右反 / 上下反）即可。
- **扫码登录成功后，画面闪断了 1–2 秒？**
  正常现象。写入新令牌后引擎会自动重载一次，1–2 秒后就会自动恢复播放。
- **密码登录提示 `404 Not found`？**
  通常是小米账号开启了两步验证。直接用默认的**「二维码登录」**最省事，无需关两步验证。
- **门铃等电池设备看不到，或打开很慢？**
  为了省电，设置里默认勾选了「隐藏门铃、喂食器等电池设备」，需要看的话在设置里关掉即可；电池设备休眠唤醒一般需要 10–30 秒。
- **单画面查看时有哪些快捷键？**
  `←` / `→` 切镜头，数字键直达对应摄像头，`空格` 静音，`F` 全屏，`Esc` 或双击画面退出；平时按住 `Ctrl + 滚轮` 可随时局部放大。

---

<details>
<summary><b>开发者文档：原理说明、目录结构与从源码构建</b>（普通用户无需展开）</summary>

### 为什么比原版快

原版 `IMI Camera.exe` 使用小米 / TUTK 的 P2P SDK（`IOTCAPIs.dll`、`AVAPIs.dll`、`RDTAPIs.dll`），即便在同局域网内也常走公网中转节点（relay）。本项目以开源的 [go2rtc](https://github.com/AlexxIT/go2rtc)（v1.10.0）为流媒体引擎，实现了小米 `miss` / `CS2` / `TUTK` 局域网协议，并在此基础上打了两个补丁：

- `fpk/patches/xiaomi-login.patch`：优先使用扫码保存的完整云端凭据（不再请求 account.xiaomi.com），并把轮换的 `passToken` 写回配置；
- `fpk/patches/xiaomi-control.patch`：复用视频连接里的 `miss` 命令通道（`cmdMotorReq = 0x112`）提供本地 `/ptz` 与 `/ptz/spec` 接口，云台命令走不等 ACK 的快写通道，避免被拖到 5 秒超时；C700 等机型的 `cs2: pop buffer is full` 断流已由上游 1.10.0 根修。

### 目录结构

```text
imi-lan/
├─ web-app/            React 19 + HeroUI v3 + Vite 7 前端源码
├─ web/                前端构建产物（各端共用静态目录，勿直接手改）
├─ desktop/            Electron 桌面端（Windows / macOS）
├─ android/            安卓独立版 APK（WebView 壳 + Go 交叉编译 + Gradle，详见 android/README.md）
├─ fpk/                飞牛 fnOS 原生包（gateway + 补丁 + 打包脚本，详见 fpk/README.md）
├─ synology/           群晖 DSM 7 原生包（x86_64 / ARMv8 SPK 打包，详见 synology/README.md）
├─ qr-login.js         桌面/源码版二维码登录助手（Node，仅监听 127.0.0.1:19841）
├─ go2rtc.yaml.example 配置模板（真实配置 go2rtc.yaml 已加入 .gitignore）
└─ AGENTS.md           多端打包与发版规范
```

### 从源码运行与构建

1. **配置**：复制 `go2rtc.yaml.example` 为 `go2rtc.yaml`。
2. **引擎**：不能直接用上游原版 go2rtc。下载 go2rtc `v1.10.0` 源码，按顺序应用 `fpk/patches/xiaomi-login.patch` → `fpk/patches/xiaomi-control.patch` 后编译对应平台二进制（Windows 命名为 `go2rtc.exe` 放至根目录）。
3. **前端**：修改界面请编辑 `web-app/src/`，执行 `cd web-app && npm ci && npm run build:release` 发布到 `web/`；同步桌面端需 `cp -R web desktop/vendor/web`。
4. **各端打包**：发版产物统一由 `.github/workflows/release.yml` 在 GitHub Actions 构建（推 `v*` tag 触发）；以下本地命令仅作调试备用：
   - **Windows 桌面版**：准备好 `desktop/vendor/`（`go2rtc.exe`、`go2rtc.yaml`、`qr-login.js`、`web/`）后执行 `cd desktop && npm run pack:win`。
   - **macOS DMG**：CI 构建 arm64 包（ad-hoc 签名）。
   - **安卓 APK**：`python android/build.py --release`（详见 [android/README.md](android/README.md)）。
   - **飞牛 fnOS**：`python fpk/build.py`（详见 [fpk/README.md](fpk/README.md)）。
   - **群晖 DSM 7**：`python synology/build.py --arch x86_64`（ARMv8 改 `--arch armv8`，详见 [synology/README.md](synology/README.md)）。
5. **可选转码兜底**：如需自行在本地用 H.265 软转码，可将 `ffmpeg.exe` 放进 `bin/`；注意若使用 GPL 构建**请勿打包分发**。

更多打包与发版细节见 [AGENTS.md](AGENTS.md)。

</details>

---

## 许可与声明

### 开源许可与致谢

本项目原创代码以 **MIT 许可证**发布，详见 [LICENSE](LICENSE)。第三方组件与分发合规说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)：

- [go2rtc](https://github.com/AlexxIT/go2rtc)（MIT）：核心流媒体引擎与播放器基础代码。
- CamDeck（MIT，作者 [@lovemelong1](https://github.com/lovemelong1)）：小米云端事件、SD 卡回放、**双摄机型展开**与引擎补丁的移植参考。感谢 CamDeck 作者与贡献者的开源工作。（原仓库 `lovemelong1/CamDeck` 自 2026-12 起不可公开访问，故改链作者主页；版权仍归 CamDeck Contributors。）
- [MijiaLAN](https://github.com/iPocket-APP/MijiaLAN)（MIT）：二维码登录协议流程参考。
- [hass-xiaomi-miot](https://github.com/al-one/hass-xiaomi-miot)（Apache-2.0）：设备型号与规格资料参考。
- **Electron / Chromium**（MIT 等）：桌面安装包内随附的 `LICENSE` 与 `LICENSES.chromium.html` 分发时请予以保留；仓库与安装包均不含 GPL 协议的 `ffmpeg`。

### 非官方与使用声明

- **非官方项目**：IMI-LAN 是个人开源工具，与小米科技、米家、创米（绿米）等厂商无任何隶属、授权或合作关系。文中提及的「小米」「米家」「Mijia」「IMI Camera」等商标归各自所有者所有，仅作兼容性说明。
- **合规使用**：请仅在**你自己账号下、你自己拥有使用权的设备**上使用本软件，并自行确认符合当地法规与服务条款。本软件按「现状」提供，不承担因使用引起的任何损失。
- **影像隐私提醒**：家用监控画面涉及个人隐私，录制、截图或分享前请征得同住人及相关人员同意，切勿对准隐私区域，对外分享前请做好打码脱敏。
