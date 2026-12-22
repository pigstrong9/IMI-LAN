# 变更记录

> 从 2.1.8 起补建本文件；历史版本的变更摘要见 `fnpack.json` / GitHub Releases 与 `AGENTS.md`。
> 发版时新增一个版本小节即可（`vX.Y.Z — 日期`），并在 `fnpack.json` 追加对应条目。

## 历史勘误

- **v1.0.4**（tag `v1.0.4`，提交 `83737b0`）：该 tag 上 `desktop/package.json` 已是 `1.0.4`，但 `fpk/manifest` 仍为 `1.0.3`；按此 tag 构建的 APK / fpk 内部版本号是 `1.0.3`（versionCode `10003`）。
  后续提交 `329db0d` 已修正 manifest 并加入 tag 与版本一致性防线，但已发布 tag 未移动。此后的版本统一由 `scripts/check-versions.py` 在 `release.yml` 的 Preflight 里校验。
- **v1.0.0 / v1.0.1**：同期的 `desktop/package.json` / `package-lock.json` 与 `fpk/manifest` 存在漏改（见版本历史审查记录）。

## v2.2.2 — 2026-12-22

- 安全修复（飞牛应用审核整改）：默认关闭公网 IPv6 监听。
  - 网关 `1984/TCP` 改用 `tcp4` 绑定（此前 Go 对 `0.0.0.0:1984` 实际绑定双栈 `[::]`）；新增 `-listen-ipv6` 开关（默认关闭）。
  - 引擎 WebRTC `8555/TCP` + `8555/UDP` 默认只启用 IPv4 网络（新增 `webrtc-ipv4-default.patch`；设置 `IMI_ALLOW_IPV6=1` 或在 `go2rtc.yaml` 显式写入 `webrtc.filters.networks` 可开启）。同时修正 WebRTC UDP 监听地址的 IPv6 拼接，开启后 UDP 也能监听 IPv6。
  - 飞牛应用设置新增「网络访问安全 → 允许 IPv6 访问（默认关闭，高风险）」选项，保存到 `${ETC}/ipv6.conf` 并自动重启应用生效；选项说明明确提示公网 IPv6 暴露风险。新装默认 `false`，升级后默认按关闭处理。
  - `fpk/README.md` 补充 IPv4/IPv6 监听说明与开启方式（含高级配置）。

## v2.2.1 — 2026-12-22

- 修复摄像头短暂停流（10~40 秒）导致的画面反复「黑屏 → 重连」与录像频繁中断（issue #16）：小米 `miss` 生产者直播读超时 10s → 40s（SD 回放保持 15s），转码 ffmpeg 输入读超时 5s → 45s，go2rtc RTSP 被动生产者超时 15s → 50s，录像 ffmpeg RTSP 读超时 10s → 45s。短暂停流期间生产者不再销毁重建，观看端冻结后直接续播，录像分段不再被打断（单次停流超过 40s 仍会重建一次）。
- 前端：摄像头卡片信号提示由「链路质量 x/5 · x.xx Mbps」改为「实时码率 x.xx Mbps」（无样本显示「实时码率 —」），不再把码率误报为链路质量。
- 修复诊断信息「流状态」误报：xiaomi producer 不上报源 URL，旧逻辑把已连接的流写成「未连接」；现仅协议、接收字节、源 URL 全空时才标「未连接」。
- 版本号提升到 2.2.1（`desktop/package.json`、`desktop/package-lock.json`、`fpk/manifest`、`web-app/package.json`、`web-app/package-lock.json`、`fnpack.json`）。

## v2.2.0 — 2026-12-21

- 新增 NAS 连续录像（飞牛 fnOS）：网关管理 ffmpeg 按摄像头连续分段录制，支持保留天数/容量上限自动清理与磁盘低水位保护；fnOS 打包内置 LGPL ffmpeg（含 libopenh264）。（桌面端录像功能后续版本再提供，当前 2.2.0 桌面端无录像入口。）
- 新增「录像回看」全屏页：顶栏摄像头切换与日期导航，24 小时时间轴（分片色块、播放头、点击/拖动/方向键定位），自定义控制条（播放/暂停、片段信息、1×/4×/16×、静音与音量、下载、删除），片段播完自动连播下一段。
- HEVC 回放转码：摄像头原始流为 HEVC（hev1），浏览器普遍无法直接解码；网关新增 `/recording/play`，按需用 ffmpeg 的 libopenh264 转成 H.264/MP4（限宽 1280、faststart、缓存到 `.transcode/`、同名并发去重、支持 Range），删除分片时同步清理缓存；前端直接播放失败时自动回退到转码播放并提示首次等待。
- 录像面板与回看页的摄像头名称显示为米家设备中文名（原始流名保留在 `title`）。
- 修复：录像回看默认选中正在写入的分片导致转码失败（改为默认选最近一个已完成分片，录制中的分片显示提示并禁用播放/删除/下载）；修复父组件重渲染导致录像页状态被反复重置、视频循环重播的问题。
- 录像回看数据每 15 秒静默刷新（页面可见时），并在顶栏新增「刷新」按钮：录制中新产生的分片无需重新打开即可出现，刷新保留当前片段、不打断播放。
- 转码缓存清理：按保留策略清理旧分片时同步删除对应 `.transcode` 缓存；每次清理周期扫描并删除无主缓存与残留临时文件。
- 录像目录改用摄像头中文名：保存设置时前端上报米家设备名，网关首次拿到后固定为目录名（非法字符净化、重名自动编号；之后改名不迁移已固定目录）；流名旧目录（`cam_xxx`）里的历史分片自动并入；已完成分片按开始日期归档到 `YYYYMMDD/` 子目录，回看/下载/转码/删除兼容新旧两种布局。
- 录像保存位置不再提供「应用数据」目录（`@appdata` 在文件管理里看不到、用户难删除）：只列出已授权的共享文件夹；一个共享文件夹都没授权时，保存位置显示授权引导（应用中心 → IMI-LAN → 文件夹授权 → 重启应用），并禁用「启用连续录像」开关；后端无可用目录时返回明确的授权提示。升级前已选应用数据目录的配置需重新选择共享文件夹。
- 版本号提升到 2.2.0（`desktop/package.json`、`package-lock`、`fpk/manifest`、`web-app/package.json`、`fnpack.json`）。
- 稳定性：修复 go2rtc 并发 `/api` 请求时遍历 `app.Info` map 与另一请求写入 `host` 冲突导致的 `concurrent map iteration and map write` 崩溃（新增 `api-concurrency.patch`，改为锁内快照后序列化）；fnOS 启动脚本新增看门狗，go2rtc 异常退出后约 10 秒内自动拉起并记录日志，应用中心停止应用时看门狗同步退出、不复活进程。

## v2.1.9 — 2026-12-15

- 修复群晖套件默认配置与安装权限：WebRTC 改为 `:8555` 监听、`static_dir` 置空、api 段启用 Basic Auth（新装与升级迁移）；postinst 改为先建文件再统一 chown/chmod，修复网关读不到 `access.pass` 导致服务起不来的问题。
- 加固更新检查：元数据只信任「本仓库 + 合法 tag + 对应下载路径」的资产 URL。
- 网关：收紧 WebSocket 同源校验（不再把任意 `X-Forwarded-*` 当可信反代）；`/__imi/gateway-log` 在 fnOS 上可正确读到日志；fnOS 强制引擎 API 认证；云事件转码复用 `ffmpeg.bin` 配置。
- 桌面端：引擎补丁对齐到 10 个；macOS 支持退出/重启时按端口回收 go2rtc。
- 前端：修复清空/删除后在途轮询复活 meta、首屏被云同步阻塞、诊断报告 DID 脱敏、事件/回放请求超时、时间轴日历关闭后缩放卡死、WebRTC 失败不重连、`video-rtc.js` 缓存戳不同步。
- 安卓：端口被占用时正确换端口重试；release 缺 keystore 不再静默回退 debug 签名。
- 发布与验证：Preflight 调用 `scripts/check-versions.py` 并校验补丁清单一致；Verify 校验已提交 `web/` 与现场构建一致、并运行 `npm test`（新增播放器补丁回归测试）；SPK 构建号固定、重跑不再遗留旧资产。
- `web-app/package.json`、`docs/index.html` 兜底版本同步到 2.1.9，落地页新增群晖 SPK 下载卡片。

## v2.1.8 — 2026-12-15

- 新增群晖 DSM 7 原生套件：提供 x86_64 与 ARMv8 两套 `.spk` 安装包，套件中心手动安装后访问 `http://<群晖IP>:1984`，首次安装会在完成页显示初始访问密码；需 DSM 7.2+ 与官方 Node.js v22 套件，未签名包安装前需将套件中心信任级别设为「任何发行者」。
- 飞牛应用中心「更新说明」改为随包写入。
