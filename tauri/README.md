# IMI-LAN · Tauri 客户端

Tauri 2 (Rust) 版桌面客户端,与现有 Electron 版 `desktop/` 并存。设计见 [`docs/tauri-migration.md`](../docs/tauri-migration.md)。

## 目录

```
tauri/
├── src-tauri/
│   ├── src/            # Rust 后端
│   │   ├── main.rs     # 启动编排、插件注册
│   │   ├── engine.rs   # go2rtc 进程管理/看门狗
│   │   ├── helper.rs   # 二维码助手(移植自 qr-login.js)
│   │   ├── xiaomi.rs   # 小米云端签名/登录/房间查询
│   │   ├── yaml_edit.rs# go2rtc.yaml 按块编辑
│   │   ├── proxy.rs    # 内嵌静态资源 + API/WS 反向代理 + 助手路由
│   │   ├── window.rs   # 窗口/托盘/外链
│   │   └── firewall.rs # Windows 防火墙自检/修复
│   ├── tauri.conf.json
│   ├── capabilities/
│   ├── resources/      # 随包资源(gitignore 了 exe)
│   └── icons/
└── prepare-resources.ps1
```

## 启动

### 方式 A:直接运行已编译好的程序(最快,不需要 Rust 环境)

```powershell
# 在项目根目录执行
.\tauri\src-tauri\target\debug\imi-lan.exe
```

这个 exe 已经包含最新代码(前端资源编译期内嵌)。配置与日志在 `%APPDATA%\com.imilan.desktop\`。

### 方式 B:改了代码后重新编译运行

前置:Rust stable(MSVC)、WebView2 运行时。本机 Rust 装在 `%USERPROFILE%\.cargo\bin`,但**不在 PATH 里**,所以要先加:

```powershell
# 在项目根目录执行(仅当前 PowerShell 会话有效)
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

# 1. 准备资源(首次/更新引擎后)
powershell -ExecutionPolicy Bypass -File .\tauri\prepare-resources.ps1

# 2. 可选:开发模式从磁盘读 web/,改前端无需重编译 Rust
$env:IMI_DEV_WEB = (Resolve-Path .\web).Path

# 3. 编译并运行
cd .\tauri\src-tauri
cargo run
```

不设 `IMI_DEV_WEB` 就用编译期内嵌的 web/,改前端后需要重新 `cargo build`。

开发模式下引擎使用仓库根目录的 `go2rtc.exe`;配置和日志写在 `%APPDATA%\com.imilan.desktop\`。
Tauri 与 Electron 版使用同一个 appId,因此**安装版用户已有的 go2rtc.yaml 会被直接复用**。

> 注意区分进程:Tauri 版是 `tauri\src-tauri\target\debug\imi-lan.exe`,Electron 版是 `desktop\...\IMI-LAN.exe`。
> 结束进程时按完整路径匹配,不要用 `Get-Process -Name imi-lan`(Windows 下会误杀另一个)。

Windows H.265:程序启动时设置 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--enable-features=PlatformHEVCDecoderSupport`,与 Electron 版等价。

## 前端兼容

`web/app.js` 通过 URL 参数 `shell=tauri` 区分两种壳:
- Tauri:助手路由同源,不再访问 19841,也不再有 ctl 端口
- Electron/浏览器:维持原来的 19841 助手与 ctl 唤醒逻辑

## 打包与待办

已完成:
- 阶段 0 H.265 真机验证(WebView2 内 MSE 播放 H.265 主码流通过,见设计文档)
- `.github/workflows/build-tauri.yml`:CI 注入打了 `xiaomi-login` / `xiaomi-control` 补丁的 go2rtc 并构建 NSIS(尚未实跑)

仍需:
1. 真实扫码登录全流程回归(需手机扫码)
2. 带完整凭据的 `/rooms` 云签名与房间解析回归
3. 托盘「关窗 10 分钟释放内存」开关接入 prefs
4. 防火墙缺失时自动弹一次授权对话框(目前只写日志 + 托盘菜单手动修复)
5. macOS 二期(WKWebView 验证 + `api` 重启模式 + dmg)
