# P2-1 双摄机型展开设计

> 状态：设计完成，待实施
> 对应计划：`docs/superpowers/plans/2026-12-07-camdeck-p2-dual-lens.md`
> 参考：CamDeck `server.py:125-215`、`tests/test_dual_lens.py`、`device_profiles.json`

## 1. 目标

把一台双摄摄像机拆成两条独立的 go2rtc 流：

- 主镜头（云台）：`cam_<did>`，`channel` 为空；
- 副镜头（固定）：`cam_<did>_ch2`，`channel=2`。

两条流都能独立直播、独立 SD 回放；主镜头保留云台控制，副镜头不显示方向盘。

## 2. 机型名单

直接采用 CamDeck 已验证的 26 款（`server.py::KNOWN_DUAL_LENS_MODELS`）：

```
isa.camera.hlmax
isa.camera.500dh
isa.camera.cw300d
isa.camera.cw501d
xiaomi.camera.cw501d
xiaomi.camera.cw5014
xiaomi.camera.cw701
xiaomi.camera.hl4g
xiaomi.camera.501dh
xiaomi.camera.72ac1
xiaomi.camera.082ac1
xiaomi.camera.082ae2
xiaomi.camera.odc302
xiaomi.camera.odg301
xiaomi.camera.bw701a
xiaomi.camera.qp2c
xiaomi.camera.4dc304
chuangmi.camera.72ac1
chuangmi.camera.072ae2
chuangmi.camera.068ac1
chuangmi.camera.111ae1
chuangmi.camera.111ac1
chuangmi.camera.075ae1
mxiang.camera.c500ch
mxiang.camera.c500os
xiaovv.camera.xvvc10
```

判定规则（与 CamDeck 一致）：

1. 门铃/猫眼（`.cateye.`、`doorbell`）永远不是双摄；
2. 命中名单 → 双摄；
3. `model` 里包含 `dual` → 双摄（兜底）；
4. 支持手动覆盖：`meta[name].dual_lens` 为 `false/true` 时优先。

## 3. 数据模型

### 3.1 主镜头 meta

```json
{
  "cam_1000000001": {
    "name": "门口 · 云台",
    "base_name": "门口",
    "model": "isa.camera.hlmax",
    "did": "1000000001",
    "dual_lens": true,
    "lens_role": "ptz",
    "channel": "",
    "src": "xiaomi://...?...&did=1000000001&model=isa.camera.hlmax&subtype=sd",
    "user": "...", "region": "cn"
  }
}
```

### 3.2 副镜头 meta

```json
{
  "cam_1000000001_ch2": {
    "name": "门口 · 固定镜头",
    "base_name": "门口",
    "model": "isa.camera.hlmax",
    "did": "1000000001",
    "dual_lens": true,
    "lens_role": "fixed",
    "channel": "2",
    "base_stream": "cam_1000000001",
    "src": "xiaomi://...?...&did=1000000001&model=isa.camera.hlmax&channel=2&subtype=sd",
    "user": "...", "region": "cn"
  }
}
```

### 3.3 流配置

`putStream("cam_<did>_ch2", streamSources("cam_<did>_ch2", src2, transcode, transcodeFull))`。

- `src2` 在主镜头 URL 上 `searchParams.set("channel", "2")`，保留 `subtype/audio`；
- 转码源 `ffmpeg:cam_<did>_ch2#video=h264` 自动生效，无需额外处理。

## 4. 实现位置

### 4.1 新增 `web-app/src/lib/dualLens.js`

```js
export const KNOWN_DUAL_LENS_MODELS = new Set([...]);

export function isDualLensModel(model, meta = null) {
  if (meta && typeof meta.dual_lens === 'boolean') return meta.dual_lens;
  const m = String(model || '').trim().toLowerCase();
  if (!m || m.includes('.cateye.') || m.includes('doorbell')) return false;
  return KNOWN_DUAL_LENS_MODELS.has(m) || m.includes('dual');
}

export function secondaryStreamName(primaryName) {
  return primaryName ? `${primaryName}_ch2` : '';
}

export function withChannel(src, channel = '2') {
  const u = new URL(src);
  u.searchParams.set('channel', channel);
  return u.toString();
}

export function expandDualLensRow(row) {
  // row: { streamName, title, model, did, url, ... }
  // 返回 [primaryRow, secondaryRow] 或 [primaryRow]
}
```

用 `node --test` 写 `scripts/dual-lens.test.mjs`：名单命中/大小写/`dual` 兜底/门铃排除/URL 幂等（重复调用不产生重复 channel）。

### 4.2 `AddCameraModal.addSelected()` 注入

在 `web-app/src/components/Modals.jsx` 的添加循环里：

```js
const src = PREFER_SD ? withSubtype(d.url, 'sd', d.model) : d.url;
await putStream(d.streamName, streamSources(d.streamName, src, transcode, transcodeFull));
metaPatch[d.streamName] = { ...existing, lens_role: dual ? 'ptz' : '', dual_lens: dual };

if (dual) {
  const ch2Name = secondaryStreamName(d.streamName);
  const ch2Src = withChannel(src, '2');
  await putStream(ch2Name, streamSources(ch2Name, ch2Src, transcode, transcodeFull));
  metaPatch[ch2Name] = {
    ...metaPatch[d.streamName],
    name: `${d.title} · 固定镜头`,
    lens_role: 'fixed',
    channel: '2',
    base_stream: d.streamName,
    src: ch2Src,
  };
}
```

主镜头名称改为 `${d.title} · 云台`（仅双摄时），与 CamDeck 的命名习惯一致。

### 4.3 已有摄像头的迁移

默认**不自动**给已存在的摄像头加流，避免用户升级后突然多出画面、多占一个 P2P 槽位。提供一个显式入口：

- 相机卡片/设置抽屉里的「启用第 2 镜头」；
- 调用同一套 `expandDualLensRow` + `putStream` + meta 更新；
- 删除主镜头时级联删除 `_ch2` 流和 meta（`doDeleteCamera` 里判断 `base_stream`）。

如果后续希望自动迁移，可在 `useAppEngine` 的 `syncDeviceMeta` 后加一次性迁移标记（`localStorage imi.dualLensMigrated`），但需要产品确认。

### 4.4 Viewer / 网格

- 视图层把两条流当作两个独立 camera：`CameraGrid` 自动多一个卡片；
- `Viewer` 顶部的镜头胶囊：主/副镜头切换（如果两条流都在 `cameras` 列表里，现有切换逻辑可直接复用）；
- 副镜头隐藏云台按钮：`usePtzProbe` 对 `channel=2` 的流返回不支持，或前端按 `lens_role === 'fixed'` 隐藏；
- 房间分组沿用主镜头的 `room`，副镜头也写入同一 `room`，避免侧栏多出一组。

### 4.5 SD 回放

- `cam_<did>_ch2` 的 URL 带 `channel=2`，SD API 自动映射到 MISS storage channel 10；
- 两条流的时间轴缓存、seek、live 完全独立；
- Viewer 切换镜头时，TimelineDrawer 重新拉对应流的时间轴。

## 5. 设备机型数据（P2-2）

`device_profiles.json` 只补“展示/判断”需要的字段，不整体移植：

- `video_encoding.codec`：0=H.264、1=H.265，用于卡片角标；
- `ptz_direction`：只在无法通过 `/ptz/spec` 判断时作为兜底；
- 音频参数：go2rtc 会探测，不需要。

实现方式：新增 `web-app/src/lib/modelHints.js`，只放实际用到的机型；未知型号回退到现有逻辑。

## 6. 测试计划

- **纯逻辑**：`node --test scripts/dual-lens.test.mjs`。
- **添加流程**：`npm run verify` 增加 mock 设备（双摄型号）→ 添加 → 断言 `/api/streams` 出现 `cam_x` 与 `cam_x_ch2`，meta 含 `lens_role`；删除主镜头 → 两条都消失。
- **真机**：CW500 双摄/C500 双摄至少一台：
  - 两条流同时直播不互相踢线；
  - 主镜头云台可用，副镜头无云台；
  - 两条流各自 SD 时间轴/回放可用。

## 7. 验收标准

- [ ] 26 款名单命中时自动创建 `_ch2` 流；非双摄不创建。
- [ ] 副镜头名称/房间/画质/转码设置正确。
- [ ] 主镜头云台正常，副镜头不显示云台。
- [ ] 删除主镜头级联删除副镜头。
- [ ] 两条流独立直播/回放，无会话串扰。
- [ ] `npm test` / `npm run verify` 通过。

## 8. 风险

| 风险 | 缓解 |
|---|---|
| 名单误判（同型号单摄） | `dual` 兜底 + 手动 `dual_lens` 覆盖；UI 可删除副镜头 |
| 双流占两个 P2P 槽位/带宽 | 默认只在新添加时展开；旧设备显式开启；卡顿时可删副镜头 |
| 固件不认 `channel=2` | 副镜头直播失败时卡片显示错误，不影响主镜头 |
| 主/副镜头命名混乱 | 统一 `· 云台` / `· 固定镜头` 后缀，`base_name` 相同 |
| 删除/重加产生孤儿 meta | 删除级联；添加时按 `did` 去重 |
