# IMI-LAN · fnOS（飞牛）版

把 IMI-LAN 打包成飞牛 fnOS 的原生应用（`.fpk`）。安装后，局域网内的手机、平板、电脑和电视都可以用浏览器访问：

```text
http://<飞牛主机地址>:1984
```

Web 界面第一次打开会弹出浏览器登录框，用户名固定为 `imi`，密码是安装向导里设置的那个。

## 和 Windows 版的区别

| | Windows 桌面版 | fnOS 原生版 |
| --- | --- | --- |
| 引擎 | `go2rtc.exe` | 交叉编译的 Linux 版，带小米登录 401 补丁 |
| 访问范围 | 只监听 `127.0.0.1` | 默认只监听 IPv4（`0.0.0.0:1984`）；IPv6 默认关闭，可在应用设置中显式开启 |
| 密码 | 无 | Basic Auth + 登录 Cookie |
| 扫码助手 | 独立端口 `1985` | 只监听回环地址，由网关合并到 `1984` |
| 入口 | 桌面窗口 | 飞牛应用中心图标 |
| 进程管理 | Electron 看护 | fnOS `cmd/main` 生命周期 + systemd unit |

端口占用：

- `1984/tcp`：网页、API、WebRTC 信令、扫码助手（唯一需要对外开放的 HTTP 端口）
- `8555/tcp` + `8555/udp`：WebRTC 音视频
- 内部使用、不对外开放：`127.0.0.1:1985`（扫码助手）、`127.0.0.1:1986`（go2rtc API）、`127.0.0.1:8554`（RTSP）

### 网络监听范围（IPv4 / IPv6）

- **默认只监听 IPv4**：网关（1984/TCP）强制使用 `tcp4`，引擎的 WebRTC（8555/TCP + UDP）默认只启用 `udp4`/`tcp4` 网络，不会在公网 IPv6 地址上暴露端口。
- **需要 IPv6 时由用户显式开启**：在飞牛「应用中心 → IMI-LAN → 设置 → 网络访问安全」把「允许 IPv6 访问」切到开启（默认关闭），保存后应用会自动重启并同时监听 IPv6，状态保存在 `${TRIM_PKGETC}/ipv6.conf`（仅 `true` 时开启）。
- **开启风险**：如果飞牛设备所在网络具备公网 IPv6 且路由器/防火墙未限制入站，开启后 1984 与 8555 会直接暴露在公网，存在被扫描、暴力破解或未授权访问的风险；请先确认已拦截公网 IPv6 入站。
- 高级用法（其他平台或绕过开关）：在 `go2rtc.yaml` 显式写入 `webrtc.filters.networks: [udp4, udp6, tcp4, tcp6]`，或给引擎进程设置环境变量 `IMI_ALLOW_IPV6=1`（两者优先级高于默认开关）。

## 构建

需要：

- Python 3.10+
- Go 1.21+（可以用 `--go` 指定路径）
- `patch`（Windows 上用 Git for Windows 自带的即可）
- 能访问 GitHub 和 Go 模块代理

```bash
# 在仓库根目录
python fpk/build.py --go /path/to/go
```

产物：

```text
fpk/dist/imi-lan_1.0.2_x86.fpk
fpk/dist/imi-lan_1.0.2_x86.fpk.sha256
```

构建脚本做了这些事：

1. 下载固定版本 go2rtc 1.10.0（校验 SHA-256），按 `fpk/build.py::PATCH_ORDER` 的顺序应用全部补丁（含登录/控制/回放/云事件/并发/超时/WebRTC 默认 IPv4 等），并用源码标记核对每个补丁确实生效；
2. 交叉编译 `linux/amd64` 的 go2rtc 和 `fpk/gateway` 网关；
3. 把 `web/`、`qr-login.js`、两个二进制、图标和生命周期脚本打进 fpk；
4. 校验 `app.tgz` 的 MD5、ELF 架构和必要文件。

常用参数：

```bash
# 覆盖版本号
python fpk/build.py --go /path/to/go --version 1.0.2

# 把 Linux x86_64 版 ffmpeg 一起打进去（H.265 转码兜底）
python fpk/build.py --go /path/to/go --ffmpeg /path/to/ffmpeg
```

`fpk/build.py` 缓存源码和 Go 模块在 `fpk/.build/`；`fpk/dist/` 和 `.build/` 已在 `.gitignore` 里。

## 安装

1. 打开飞牛「应用中心 → 手动安装」，选择 `imi-lan_<版本>_x86.fpk`；
2. 向导里设置访问密码（至少 6 位）；
3. 应用会依赖并自动安装 `nodejs_v22`（扫码登录和房间信息需要）；
4. 安装完成后从桌面图标打开，或直接访问 `http://<飞牛地址>:1984`。

如果提示端口被占用，先确认飞牛上 `1984`、`8555` 没有被其他应用使用。

## 第一次使用

1. 浏览器提示登录时，用户名填 `imi`，密码填安装时设置的访问密码；
2. 点「登录并添加摄像头」；
3. 推荐「二维码登录」：用米家 App 右上角「＋ → 扫一扫」扫描页面上的二维码；
4. 扫码成功后助手会写入登录令牌并重启 go2rtc（画面会断开 1–2 秒），然后列出米家设备；
5. 勾选摄像头，点「添加选中摄像头」。

也可以用「账号密码」登录。如果小米账号开了两步验证，优先用扫码。

## 文件位置

| 内容 | 路径 |
| --- | --- |
| 程序与网页 | `/var/apps/imi-lan/target/` |
| go2rtc 配置、登录令牌、访问密码 | `$TRIM_PKGETC/`（通常是 `/volN/@appconf/imi-lan/`） |
| 运行日志、进程号 | `$TRIM_PKGVAR/`（通常是 `/volN/@appdata/imi-lan/`） |
| 服务脚本 | `/var/apps/imi-lan/cmd/main` |

`go2rtc.yaml`、`access.pass`、`access.secret` 都是敏感文件，不要外发。

## 修改密码 / 启停 / 卸载

- 修改密码：应用中心 → IMI-LAN → 设置 → 新的访问密码。留空表示不修改；修改后已登录的设备需要重新输入密码。
- 启停：应用中心的启动/停止按钮，或 `/var/apps/imi-lan/cmd/main start|stop|status`。
- 卸载：默认保留配置和登录令牌；卸载向导里可以勾选「清除所有配置和登录令牌」。重新安装后如果保留配置，不需要重新扫码。

## 常见问题

**浏览器一直弹登录框 / 密码错误**

访问密码在 `$TRIM_PKGETC/access.pass`，可以在应用设置里重设。改完会自动重启服务。

**页面能打开但没有画面**

- 先确认摄像头在米家 App 里在线，并且和飞牛在同一个局域网/网段；
- 打开应用日志：`$TRIM_PKGVAR/go2rtc.log` 和 `$TRIM_PKGVAR/gateway.log`；
- 同时拨号路数越多越容易抖动，先用 1×1 或 2×2。

**手机上看不到 H.265 主码流**

浏览器对 H.265 的支持不一致。可以：

- 在画面右上角切到「流畅」（通常走 H.264 子码流）；
- 或者构建时用 `--ffmpeg` 把 Linux ffmpeg 打进包，让 go2rtc 能转码兜底。

**扫码登录提示服务未启动**

确认 `nodejs_v22` 已安装，并且 `$TRIM_PKGVAR/qr-login.log` 里没有 `helper port ... unavailable` 之类的错误。扫码助手不可用时仍可以用账号密码登录。

**想把服务暴露到公网**

不建议直接把 `1984` 端口映射到公网。Basic Auth 走的是明文 HTTP；如果要外网访问，请在前面加 HTTPS 反向代理（例如飞牛自带的反代或 Caddy/Nginx），并只允许 HTTPS。

经反代访问时，浏览器 `Origin` 是外部域名而网关收到的 `Host` 可能被改写为内部地址。应用默认启动参数带 `-trust-forwarded-host`：仅当请求来自回环地址（本机反代）时信任反代声明的 `X-Forwarded-Host` / `Forwarded: host=`，使「设置 → 录像」保存与删除分片等同源写操作不被误拒；因此反代必须**覆写**而不是透传客户端自带的 `X-Forwarded-Host`。若改用非本机反代，请改传 `-trust-proxy`（同时会影响登录限速键，需确认代理覆盖 `X-Forwarded-For`）。

## 录制到 NAS

- 安装时应用会声明一个名为 `imi-lan/recordings` 的共享目录（需要飞牛系统支持 `data-share` 资源），默认录像保存在这里，可在飞牛「文件管理 → 应用文件」中查看、播放、下载或删除。
- 在网页「设置 → 录像」里可切换总开关、选择保存位置（应用文件·录像 / 已授权目录）、分片时长、保留天数、容量上限，以及每路摄像头是否录制。保留位置受系统权限约束，只能从已授权目录中选择，不能手填任意路径；不再提供「应用数据目录」（在文件管理里不可见、用户难以查看和删除）。一个共享目录都没授权时，保存位置会显示飞牛应用中心的授权引导。
- 录像由随包附带的 **LGPL ffmpeg** 以 `-c:v copy` 分段封装为 mp4（每路一个子进程），不重新编码、不录音频；默认每 300 秒一个分片。许可与来源见仓库 `THIRD_PARTY_NOTICES.md`。
- 回看时摄像头原始流多为 HEVC（hev1），浏览器普遍无法直接解码；网关用随包 ffmpeg 的 libopenh264 按需转码为 H.264/MP4 供网页播放（限宽 1280、faststart，结果缓存在录像目录下的 `.transcode/`，同名分片并发去重，删除分片时同步清理缓存）。首次播放该片段需等待转码完成。
- 录制只共享 go2rtc 与摄像头的那一条连接；在网页切换画质/清晰度会让 go2rtc 重启上游，录制会在数秒内自动续上。磁盘剩余低于 1 GiB 时自动暂停，恢复到 2 GiB 以上后自动继续；超过保留天数或容量上限的最旧分片会被清理（正在写入的分片不删）。
- 卸载应用不会删除录像共享目录；如卸载时勾选「清除所有配置和登录令牌」，仅清理应用配置与运行数据。
- 日志：`$TRIM_PKGVAR/gateway.log`（含 `[recording]` 起步/清理/错误记录）。

## 安全说明

- 网关只监听 `1984`，扫码助手和 go2rtc API 都只监听回环地址；go2rtc API 启用 Basic Auth（随机令牌 `$TRIM_PKGETC/api.secret`，权限 600，网关与助手都从文件读取），不把「回环」当安全边界；
- 访问密码是唯一凭据：拿到密码的人可以打开网页并操作设备。`/api/config` 对凭据类字段（passToken / serviceToken / ssecurity 等）做了脱敏，不再回显 `go2rtc.yaml` 里的登录令牌；
- 访问密码只保存在 `$TRIM_PKGETC/access.pass`（权限 600），Cookie 用 `access.secret` 做 HMAC 签名；
- 修改密码会让旧 Cookie 失效；
- 摄像头音视频仍然只在飞牛和摄像头之间走局域网，不经过网关中转；
- 本项目不会上传画面，截图/录像只在浏览器本地生成。

如果构建时 Go 模块下载失败，可以显式指定代理：

```bash
GOPROXY=https://goproxy.cn,direct python fpk/build.py --go /path/to/go
```

## 已验证范围

- 已在本机用隔离端口验证：fpk 结构、静态页面、密码校验与 Cookie、`/api` GET/POST 转发、WebSocket 代理、`/qr/new` 获取二维码、`/rooms` 房间信息；
- 已用真实摄像头验证：经网关的 WebRTC 信令和画面（2304×1296，`RTC` 模式）正常；
- 尚未在真实飞牛设备上执行「安装 → 启动 → 扫码 → 出画 → 卸载」全流程，首次安装时请留意应用日志。
