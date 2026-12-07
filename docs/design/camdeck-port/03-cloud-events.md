# P1-3 云端事件录像 / 门铃设计

> 状态：设计完成，待实施
> 对应计划：`docs/superpowers/plans/2026-12-07-camdeck-p1-cloud-events.md`
> 参考：CamDeck `engine_patch/new_files/internal/xiaomi/events.go`（933 行）、patch `:924-1070`、`events_test.go`

## 1. 目标

在 Viewer 中增加“云端事件”入口，支持：

- 按天分页拉取小米/叮零摄像机云端事件（普通/移动/告警）；
- 缩略图解密预览；
- 点击事件回放片段（含门铃/猫眼）；
- 不把小米账号凭据暴露给前端。

## 2. 现有基础

- `xiaomi-login.patch` 已把扫码得到的完整凭据持久化为 `xiaomi-credentials`（`cUserId/serviceToken/ssecurity`），并在 `internal/xiaomi` 维护 `clouds` 缓存，`getCloud(userID)` 可直接复用，不需要重新登录。
- `pkg/xiaomi/cloud.go` 已有 RC4 签名请求能力，但缺少：
  - `serviceToken` 字段与 `Ssecurity()/Cookies()/HTTPClient()` 访问器；
  - `SmartCameraSignedURL` / `SmartCameraGET`（SmartCamera 业务域的 RC4 GET）；
  - `CloseIdleConnections`（网络切换后释放陈旧连接）。
- 前端没有 HLS 依赖；`<video>` 对 HEVC 支持因平台而异。

## 3. 云端接口设计

### 3.1 `pkg/xiaomi/cloud.go` 增补

新增字段：

```go
type Cloud struct {
	...
	serviceToken string
	ssecurity    []byte
}
```

凭据写入：

- `NewCloudWithCredentials(...)`（`xiaomi-login.patch` 已添加）里补 `c.serviceToken = serviceToken`；
- `finishAuth` 里补 `c.serviceToken = serviceToken`；
- `NewCloud` 的 transport 克隆并设置 `IdleConnTimeout`，新增 `CloseIdleConnections()`。

访问器：

```go
func (c *Cloud) Ssecurity() []byte
func (c *Cloud) Cookies() string
func (c *Cloud) HTTPClient() *http.Client
```

签名 GET：

- `SmartCameraSignedURL(fullURL, dataJSON string, includeToken bool) (signedURL string, signedNonce []byte, err error)`
  - 复用上游 `genNonce/genSignedNonce/genSignature64/crypt`；
  - `includeToken` 时附带 `yetAnotherServiceToken=serviceToken`；
- `SmartCameraGET(fullURL, dataJSON string) ([]byte, error)`
  - 设置 `Cookie`、`MIOT-ENCRYPT-ALGORITHM: ENCRYPT-RC4`、`Accept-Encoding: identity`；
  - 响应是 JSON 则直接返回，否则 base64 解码后 RC4 解密。

### 3.2 事件列表

`GET /api/xiaomi/events?id=&region=&did=&model=&days=&limit=`

- 端点：`smartCameraHost(region,"business") + "/common/app/get/eventlist"`
- 请求体：

```json
{
  "did": "...", "model": "...", "doorBell": false,
  "eventType": "Default", "needMerge": true, "sortType": "DESC",
  "region": "CN", "language": "zh_CN",
  "beginTime": 1765000000000, "endTime": 1765600000000, "limit": 50
}
```

- 分页：最多 4 页 × 50 条，用 `nextTime` 向前翻；`FileID` 去重。
- 门铃识别：`model` 包含 `.cateye.`/`doorbell` 时先按 `doorBell=true` 拉；为空再回退普通。
- 响应：

```json
{
  "did": "...", "model": "...",
  "days": ["2026-12-07", "2026-12-06"],
  "events": [
    {
      "file_id": "...", "create_time": 1765000000000,
      "day": "2026-12-07", "time_str": "12:34:56",
      "duration": 12.5, "event_type": "motion", "label": "移动侦测",
      "is_alarm": false, "img_store_id": "...",
      "img_url": "/api/xiaomi/events/img?...",
      "clip_url": "/api/xiaomi/events/clip?..."
    }
  ]
}
```

### 3.3 缩略图

`GET /api/xiaomi/events/img?id=&region=&did=&fileId=&stoId=`

- 生成 16 字节随机 IV，调 `/miot/camera/app/v1/img` 的签名 URL；
- 响应是 JPEG 则直接返回；否则用 `aesCBCDecryptPKCS7(cloud.Ssecurity(), iv, raw)` 解密；
- LRU：最多 64 张，`Cache-Control: private, max-age=3600`。

### 3.4 片段与 HLS

`GET /api/xiaomi/events/clip?id=&region=&did=&model=&fileId=&isAlarm=&codec=`

- 请求 `/common/app/m3u8` 拿原始 HLS；
- 解析 `#EXT-X-KEY`（key URI + IV）和 `#EXTINF`，为每个分片登记临时 token；
- 返回 `{file_id, duration, segments:[{url:"/api/xiaomi/events/seg?tok=...", duration}]}`。
- 该接口主要给调试/原生播放器用；Web 端优先走 `/m3u8`。

`GET /api/xiaomi/events/m3u8?...`

- 用同样方式改写播放列表：
  - 去掉 `#EXT-X-KEY`（服务端解密）；
  - 分片 URL 改为 `http://<host>/api/xiaomi/events/seg?tok=...&ext=.mp4`；
  - 保持 `#EXTINF`/`#EXT-X-*` 结构。
- `Content-Type: application/vnd.apple.mpegurl`。

`GET /api/xiaomi/events/seg?tok=`

- 用登记信息下载分片，按 AES-CBC + PKCS7 解密，返回干净 MP4 分片；
- 对 H.265 片段调用 `patchMP4HEV1ToHVC1()`，把 `hev1` 改成 `hvc1`（Apple 需要）；
- LRU：128 个分片 / 12 个解密结果；token 过期返回 404。

### 3.5 401/网络切换

- `fetchPage` 遇到 401：`refreshCloud(userID)` 后重试一次；
- 其他错误：`cloud.CloseIdleConnections()` 后重试一次（Wi‑Fi ↔ 4G 切换）；
- 仍失败返回 502，前端提示“云端暂不可用”。

## 4. 浏览器回放策略（需要 spike）

CamDeck 的桌面端用 libmpv，能直接播 HEVC；Web 端没有这个条件。计划先用真实账号验证小米云是否接受 `videoCodec: "H264"`：

### 方案 A（首选）：云端 H.264 + HLS

- `/m3u8` 请求 `codec=H264`；
- 前端引入 `hls.js`（约 100KB，支持 fMP4/H.264）；
- Safari/iOS 走原生 HLS；
- 优点：无需本地转码，Android WebView/桌面 Chrome 兼容性最好；
- 验证点：云端是否返回 H.264 分片；返回的容器是否 fMP4；`hls.js` 能否直接播。

### 方案 B：HEVC 直出 + ffmpeg 兜底

- 先尝试 `<video>`/HLS 播 HEVC；
- `video.error` 时请求 `/clip?codec=H264` 或本地 ffmpeg 转码；
- 缺点：Android 可能没有 ffmpeg；CPU 成本高。

### 方案 C：原生 HLS（Safari only）

- 只对 Safari/iOS 开放事件回放，其余平台提示“当前设备不支持 HEVC 回放”；
- 不作为长期方案，但可作为 spike 期的降级。

**决策门禁**：方案 A 的 spike 通过后，才引入 `hls.js` 依赖和事件回放 UI；否则退回方案 B/C，并在 UI 明示限制。

### spike 结果（2026-12-07）

- 云端 `clip?codec=H264` / `m3u8?codec=H264` 返回的分片仍是 HEVC（`hvc1`，大小与 H.265 完全一致），H.264 请求被忽略。
- Edge（Windows）`video.canPlayType('video/mp4; codecs="hvc1..."')` 为空，`avc1` 为 `probably`。
- 引擎 `seg?tok=...&codec=h264` 用 ffmpeg 单片段转码后返回 `avc1`（约 88KB）；Edge 真机播放 `readyState=4`、640×360，无错误。
- 决策：采用 **方案 B 的轻量变体**——不引入 hls.js；前端检测 HEVC，不支持时给片段加 `codec=h264`，按段顺序播放；Safari/Android 等支持 HEVC 的设备直出原片段。

## 5. 前端设计

### 5.1 `web-app/src/lib/events.js`

- `fetchEvents({ id, region, did, model, days })` → 缓存 60s；
- `eventDayList(events)`、`eventLabel(type)`、`clipPlayable(platform)`；
- 统一错误处理：401/502 → “登录失效/云端不可用”。

### 5.2 `web-app/src/components/EventDrawer.jsx`

- Viewer 顶部/底部入口“事件”；
- 日期 chips（来自 `days`）+ 事件网格（缩略图、时间、时长、类型标签）；
- 点击事件 → 请求 `/api/xiaomi/events/clip`，按段顺序播放：
  - `supportsHevc()` 为真：直接播放原 MP4 分段；
  - 否则片段 URL 追加 `codec=h264`，引擎用 ffmpeg 逐段转码；
- 空状态：“该日期没有云端事件”；
- 加载/失败状态与重试；关闭时停止 `<video>` 并清空 `src`。

### 5.3 数据来源

- `state.user`、`state.region`、`state.meta[name].did/model`；
- 事件按当前 Viewer/卡片摄像头查询；切换摄像头时清空并重新拉取。

### 5.4 Viewer / 1 窗口入口

- 全屏 Viewer 顶部保留事件图标；
- 1x1 卡片工具栏也提供回看/事件图标，点击直接在卡片上打开抽屉，不必先进全屏；
- 4 宫格/墙模式隐藏，避免卡片拥挤。

## 6. 测试计划

- **Go 单测**：移植 `events_test.go`：
  - `TestTranslateEventType`
  - `TestIsDoorbellModel`
  - `TestAESCBCDecryptPKCS7`
  - `TestPatchMP4HEV1ToHVC1`
- **API 测试**：用 `httptest` + 假 `getCloud`/假 HTTP transport，覆盖事件列表分页、401 重试、缩略图 JPEG 直通/AES 解密、M3U8 改写、token 过期。
- **前端**：`node --test` 覆盖 `events.js` 纯逻辑；`npm run verify` 新增 mock 事件场景（列表→缩略图→播放→关闭）。
- **真账号 spike**：
  - 用现有扫码账号请求 `/api/xiaomi/events`，确认事件列表非空；
  - 请求 `codec=H264` 与 `codec=H265` 的 `/m3u8`，记录分片编码/容器；
  - 在 Chrome/Edge/Android WebView/Safari 各试播一次。

## 7. 验收标准

- [ ] 事件列表按天分页正确，缩略图能显示，账号凭据不出现在任何响应里。
- [ ] 点击事件能在目标平台播放（方案 A 或 C），失败有明确提示。
- [ ] 401 后能自动刷新一次；网络切换后不永久失效。
- [ ] token 过期/缓存淘汰行为正确，无内存泄漏。
- [ ] `events_test.go` 移植后全绿；`npm run verify` 事件场景通过。
- [ ] README 增加“云端事件需要联网、片段来自小米云”的说明。

## 8. 风险

| 风险 | 缓解 |
|---|---|
| 小米云事件接口变更/风控 | 接口错误明确提示；spike 先验证；不阻塞直播/SD |
| HEVC 浏览器兼容 | 方案 A 优先；方案 B/C 降级；UI 明示 |
| 凭据泄露 | 所有云调用在引擎侧；前端只拿事件/图片/片段 URL |
| 缓存内存 | 128 分片 / 64 图 / 12 解密结果上限；定时淘汰 |
| 事件 token 过长 | 12 字节随机 hex；24h 过期；服务端只存内存 |
