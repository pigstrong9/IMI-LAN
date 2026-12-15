# 变更记录

> 从 2.1.8 起补建本文件；历史版本的变更摘要见 `fnpack.json` / GitHub Releases 与 `AGENTS.md`。
> 发版时新增一个版本小节即可（`vX.Y.Z — 日期`），并在 `fnpack.json` 追加对应条目。

## 历史勘误

- **v1.0.4**（tag `v1.0.4`，提交 `83737b0`）：该 tag 上 `desktop/package.json` 已是 `1.0.4`，但 `fpk/manifest` 仍为 `1.0.3`；按此 tag 构建的 APK / fpk 内部版本号是 `1.0.3`（versionCode `10003`）。
  后续提交 `329db0d` 已修正 manifest 并加入 tag 与版本一致性防线，但已发布 tag 未移动。此后的版本统一由 `scripts/check-versions.py` 在 `release.yml` 的 Preflight 里校验。
- **v1.0.0 / v1.0.1**：同期的 `desktop/package.json` / `package-lock.json` 与 `fpk/manifest` 存在漏改（见版本历史审查记录）。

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
