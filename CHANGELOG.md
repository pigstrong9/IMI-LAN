# 变更记录

> 从 2.1.8 起补建本文件；历史版本的变更摘要见 `fnpack.json` / GitHub Releases 与 `AGENTS.md`。
> 发版时新增一个版本小节即可（`vX.Y.Z — 日期`），并在 `fnpack.json` 追加对应条目。

## 历史勘误

- **v1.0.4**（tag `v1.0.4`，提交 `83737b0`）：该 tag 上 `desktop/package.json` 已是 `1.0.4`，但 `fpk/manifest` 仍为 `1.0.3`；按此 tag 构建的 APK / fpk 内部版本号是 `1.0.3`（versionCode `10003`）。
  后续提交 `329db0d` 已修正 manifest 并加入 tag 与版本一致性防线，但已发布 tag 未移动。此后的版本统一由 `scripts/check-versions.py` 在 `release.yml` 的 Preflight 里校验。
- **v1.0.0 / v1.0.1**：同期的 `desktop/package.json` / `package-lock.json` 与 `fpk/manifest` 存在漏改（见版本历史审查记录）。

## v2.2.0 — 2026-12-21

- 新增 NAS 连续录像（飞牛 fnOS / 桌面端）：网关管理 ffmpeg 按摄像头连续分段录制，支持保留天数/容量上限自动清理与磁盘低水位保护；fnOS 打包内置 LGPL ffmpeg（含 libopenh264）。
- 新增「录像回看」全屏页：顶栏摄像头切换与日期导航，24 小时时间轴（分片色块、播放头、点击/拖动/方向键定位），自定义控制条（播放/暂停、片段信息、1×/4×/16×、静音与音量、下载、删除），片段播完自动连播下一段。
- HEVC 回放转码：摄像头原始流为 HEVC（hev1），浏览器普遍无法直接解码；网关新增 `/recording/play`，按需用 ffmpeg 的 libopenh264 转成 H.264/MP4（限宽 1280、faststart、缓存到 `.transcode/`、同名并发去重、支持 Range），删除分片时同步清理缓存；前端直接播放失败时自动回退到转码播放并提示首次等待。
- 录像面板与回看页的摄像头名称显示为米家设备中文名（原始流名保留在 `title`）。
- 修复：录像回看默认选中正在写入的分片导致转码失败（改为默认选最近一个已完成分片，录制中的分片显示提示并禁用播放/删除/下载）；修复父组件重渲染导致录像页状态被反复重置、视频循环重播的问题。
- 录像回看数据每 15 秒静默刷新（页面可见时），并在顶栏新增「刷新」按钮：录制中新产生的分片无需重新打开即可出现，刷新保留当前片段、不打断播放。
- 转码缓存清理：按保留策略清理旧分片时同步删除对应 `.transcode` 缓存；每次清理周期扫描并删除无主缓存与残留临时文件。
- 版本号提升到 2.2.0（`desktop/package.json`、`package-lock`、`fpk/manifest`、`web-app/package.json`、`fnpack.json`）。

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
