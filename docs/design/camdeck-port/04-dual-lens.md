# P2-1 双摄机型展开设计

> 状态：前端已实现（2026-12-08），单测/构建/verify 通过；真机验收待执行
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

判定规则：

1. 型号为空，或型号包含 `.cateye.` / `doorbell`，一律按单摄处理；门铃/猫眼排除优先于任何覆盖。
2. 对非门铃机型，若 `meta[name].dual_lens` 是布尔值，则按该值覆盖自动判定。
3. 其余机型仅当精确命中上述 26 款名单时按双摄处理；第一版不启用 `model.includes('dual')` 兜底，避免未验证型号自动增加连接数。
4. 旧设备需要例外时，由用户显式执行“启用第 2 镜头”，成功后记录 `dual_lens: true`。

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
  const m = String(model || '').trim().toLowerCase();
  if (!m || m.includes('.cateye.') || m.includes('doorbell')) return false;
  if (meta && typeof meta.dual_lens === 'boolean') return meta.dual_lens;
  return KNOWN_DUAL_LENS_MODELS.has(m);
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

用 `node --test` 写 `scripts/dual-lens.test.mjs`：名单命中/大小写/未知型号默认单摄/meta 显式覆盖/门铃强制排除/URL 幂等（重复调用不产生重复 channel）。

### 4.2 `AddCameraModal.addSelected()` 注入

在 `web-app/src/components/Modals.jsx` 的添加循环里，按设备执行一次“写流 → 提交 meta”的事务，失败时回滚本设备已写的流：

```js
const dual = isDualLensModel(d.model, stateRef.current.meta[d.streamName]);
const src = PREFER_SD ? withSubtype(d.url, 'sd', d.model) : d.url;
const ch2Name = dual ? secondaryStreamName(d.streamName) : '';
const primaryMeta = { name: dual ? `${d.title} · 云台` : d.title, base_name: d.title, dual_lens: dual, lens_role: dual ? 'ptz' : '', src, /* 其余字段同现状 */ };
let primaryWritten = false;
let secondaryWritten = false;
try {
  await putStream(d.streamName, streamSources(d.streamName, src, transcode, transcodeFull));
  primaryWritten = true;
  const patch = { [d.streamName]: primaryMeta };
  if (dual) {
    const ch2Src = withChannel(src, '2');
    await putStream(ch2Name, streamSources(ch2Name, ch2Src, transcode, transcodeFull));
    secondaryWritten = true;
    patch[ch2Name] = { ...primaryMeta, name: `${d.title} · 固定镜头`, lens_role: 'fixed', channel: '2', base_stream: d.streamName, src: ch2Src };
  }
  dispatch({ type: 'meta', patch, persist: true }); // 本设备成功后才提交
} catch (e) {
  if (secondaryWritten) await deleteStream(ch2Name).catch(() => window.dispatchEvent(new Event('imi-refresh')));
  if (primaryWritten) await deleteStream(d.streamName).catch(() => window.dispatchEvent(new Event('imi-refresh')));
  throw e; // 由上层汇总成功/失败设备
}
```

完整状态机、多设备部分成功与冲突处理见 §9.3；主镜头仅在双摄时改名为 `${d.title} · 云台`，单摄保持原名。

### 4.3 已有摄像头的迁移

默认**不自动**给已存在的摄像头加流，避免用户升级后突然多出画面、多占一个 P2P 槽位。提供一个显式入口：

- 相机卡片“更多操作”菜单里的「启用第 2 镜头」/「关闭第 2 镜头」；
- 调用同一套 `expandDualLensRow` + `putStream` + meta 更新；
- 删除主镜头时级联删除 `_ch2` 流和 meta（`doDeleteCamera` 里判断 `base_stream`）。

如果后续希望自动迁移，可在 `useAppEngine` 的 `syncDeviceMeta` 后加一次性迁移标记（`localStorage imi.dualLensMigrated`），但需要产品确认。

### 4.4 Viewer / 网格

- 视图层把两条流当作两个独立 camera：`CameraGrid` 自动多一个卡片；
- `Viewer` 顶部的镜头胶囊：主/副镜头切换（如果两条流都在 `cameras` 列表里，现有切换逻辑可直接复用）；
- 副镜头隐藏云台按钮：统一按 `meta.lens_role === 'fixed'` 判定，`usePtzProbe(name, { disabled })` 跳过请求；不仅凭 `channel=2` 猜测；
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

- [x] 26 款名单命中时自动创建 `_ch2` 流；非双摄不创建（`dual-lens.test.mjs` + verify 场景）。
- [x] 副镜头名称/房间/画质/转码设置正确（verify 断言 meta 与 PUT 源）。
- [x] 副镜头不显示云台（`lens_role=fixed` 禁用 `usePtzProbe`，真机 UI 待复核）。
- [x] 删除主镜头级联删除副镜头（verify 断言先删 `_ch2` 再删主流）。
- [ ] 两条流独立直播/回放，无会话串扰（**阻塞：当前环境无双摄机型，待有设备时补验**）。
- [x] `npm test` / `npm run build` / `npm run verify` 通过。

## 8. 风险

| 风险 | 缓解 |
|---|---|
| 名单中存在同型号单摄变体 | `dual_lens:false` 显式覆盖；UI 可关闭副镜头 |
| 双流占两个 P2P 槽位/带宽 | 默认只在新添加时展开；旧设备显式开启；卡顿时可删副镜头 |
| 固件不认 `channel=2` | 副镜头直播失败时卡片显示错误，不影响主镜头 |
| 主/副镜头命名混乱 | 统一 `· 云台` / `· 固定镜头` 后缀，`base_name` 相同 |
| 删除/重加产生孤儿 meta | 删除级联；添加时按 `did` 去重 |

## 9. 详设补充：状态与边界

### 9.1 术语与标识

| 名称 | 含义 | 示例 |
|---|---|---|
| 主流 / 云台镜头 | 未带 `channel` 参数的设备流；保留设备原有 PTZ 能力 | `cam_1000000001` |
| 副流 / 固定镜头 | 同一 DID 的 `channel=2` 流；不提供 PTZ 控制 | `cam_1000000001_ch2` |
| `base_name` | 去掉镜头后缀的用户设备名；云端改名时作为两路流的共同基础名 | `门口` |
| `base_stream` | 副流指向主流的稳定关联键 | `cam_1000000001` |

流名仅由 DID 构造，不使用用户可编辑的设备名。不得从 `_ch2` 流反向生成 DID；优先读 meta.did，其次解析流 URL 的 `did` 参数。

### 9.2 双摄判定优先级

统一判定顺序如下，避免门铃被型号字符串误命中：

1. `model` 为空，或型号包含 `.cateye.` / `doorbell` 时，强制判为单摄；门铃/猫眼排除优先于任何 meta 覆盖。
2. 非门铃型号的输入 meta 中存在布尔值 `dual_lens` 时，以其为最高优先级；`false` 可关闭名单误判，`true` 可为旧设备显式开启。
3. 命中本文 §2 的 26 款名单时判为双摄。
4. 其他所有型号默认按单摄处理；未知机型仅通过用户显式启用后保存的 `dual_lens:true` 才创建副流。

实现时将 `dual_lens` 作为布尔值而非字符串读取，且型号统一 `trim().toLowerCase()`。未知型号不得依据产品中文名、图片或 IP 猜测。

### 9.3 新设备添加状态机

添加流程按设备逐个执行，设备级状态为：

```text
未写入 → 写主流 →（非双摄→主流完成）
                  └→ 写副流 → 两路完成
                     └失败→ 删除已写入的本设备流 → 本设备失败
```

具体约定：

1. 对每台被选设备先计算 `baseName`、主流名、判定结果和主流 URL；调用现有 `streamSources()` 生成直连/转码源，不单独发明转码规则。
2. 双摄主流 meta：保留当前添加逻辑的 `model/ip/mac/did/src/user/region/addedAt/quality` 等字段，新增 `base_name`、`dual_lens:true`、`lens_role:'ptz'`，显示名为 `${baseName} · 云台`。
3. 副流 URL 从最终主流 URL 派生，使用 URL 查询参数 API 设置 `channel=2`；不得拼接字符串造成重复参数。`subtype`、音频等其余查询参数必须保留。
4. 副流 `streamSources()` 的输入名为副流名，因此转码源也绑定副流自身；meta 从主流 meta 复制设备身份、用户、区域、房间、画质和添加时间，再覆盖 `name/base_name/lens_role/channel/base_stream/src`。
5. 两路 `PUT /api/streams` 全部成功后，才将这台设备的两条 meta 一并持久化。非双摄只写一条流与一条 meta，不增加镜头后缀。
6. 任一写入失败时，删除本设备已成功写入的流（主流或副流），不提交该设备 meta；清理也失败时触发一次 streams 刷新，并在错误提示中保留主错误，不因清理异常覆盖原始失败原因。
7. 多选添加按设备隔离：某台失败不回滚此前已完成设备，也不继续写该设备后续步骤；其余已成功设备照常保存。结束提示需汇总成功/失败数量，并允许用户重试失败设备。
8. 如目标主流名已存在，遵循当前 picker 的 `added` 过滤和 go2rtc 配置状态，不覆盖已存在的流。副流已存在但主流未登记时，不静默覆盖；报告冲突并提供人工清理/重新导入路径。

### 9.4 旧设备启用与关闭

升级后不做静默迁移。已有主流可通过相机菜单的“启用第 2 镜头”显式创建副流：

- 当 meta.did、meta.model 可用且主流 URL 可解析时开放显式入口；若型号不在名单中，仍可由用户确认开启，成功后保存 `dual_lens:true`。缺少必要信息时显示不可用原因。
- 启用前检查副流名是否已存在。若 go2rtc 中已有该流且 meta.base_stream 与当前主流一致，视为已启用；若存在但关联不一致，提示冲突，不覆盖。若仅有 meta 而流缺失，按原参数重写流补齐，不重复创建 meta。
- 创建副流时使用当前主流 `src`，保留当前 `quality` 与全局转码开关，并从主流 meta 复制 `room` 等用户属性。
- 副流成功写入后，再持久化副流 meta；持久化动作失败时删除新建副流，若清理失败则提示需要重新导入 streams。
- “关闭第 2 镜头”只删除副流及其 meta，不影响主流。若删除请求失败，不先清除 meta；待请求成功后更新持久化状态。
- 用户主动删除副流等同关闭副镜头；用户删除主流则级联删除 `base_stream` 指向该主流的副流。

### 9.5 删除与清空

删除接口当前按流名独立调用 DELETE，meta 由前端持久化。因此双摄删除必须以“流删除结果”为持久化门槛：

- 删除主摄：先删除匹配的副流，再删除主流。副流删除失败时中止主流删除并保留两路 meta；副流删除成功但主流删除失败时，保留主流 meta 并移除副流 meta。仅在 DELETE 成功后移除对应 meta。
- 删除副摄：只删除该副流；不得基于其 `base_stream` 反向删主流。
- “清空全部”继续以 go2rtc 当前流列表为准删除所有流；双摄无需特殊命名推导。部分删除失败时不得清空全部 meta，需保留失败流对应 meta 并提示结果。
- 删除成功后清理相关暂停状态、排序项和单画面选择；若当前选中的是被删副流，回退到主流或第一条仍存在的流。
- 所有删除动作采用实际 stream name，而不是 meta.name；不得将可见名称放入 `/api/streams?src=`。

### 9.6 meta 同步、命名与房间

`useAppEngine` 会从云端设备列表同步昵称、房间与型号，因此双摄字段必须在同步过程中保留：

- 云端名称写入 `base_name` 后，再派生主/副显示名；不得让云端同步把 `门口 · 云台` 或 `门口 · 固定镜头` 覆盖成相同名称。
- 主流 `lens_role='ptz'`、副流 `lens_role='fixed'`、`channel` 和 `base_stream` 属于本地结构字段，`mergeDeviceMeta` / nickname sync 不得覆盖或删除。
- 房间字段以主流为准；副流继承同一 `room`。后续用户修改主流房间时，同步更新已关联副流。
- 原 meta 没有 `base_name` 时，第一次展开时从原 `name` 生成并持久化；若原名已含已知镜头后缀，先去除后缀，确保重复刷新不叠加后缀。
- `syncDeviceMeta()` 对副流不能只依赖 `/api/xiaomi` 返回的设备名；应从主流关联 meta 派生名称和房间，避免主副名字漂移。

### 9.7 直播、PTZ 与 SD 回放

- 主副流是两个 go2rtc stream name，播放器、网格、加载状态、错误状态、码率采样、画质切换与录像均按现有“独立摄像头流”处理。
- 副流 URL 唯一差异为 `channel=2`；P1-2 的 timeline/playback API 以 stream name 查找源并解析 channel，因此副流自然映射到 storage channel 10。前端不得把副流 API 请求改回主流名。
- 两路 timeline、seek、倍速、回实时和缓存键均以 stream name 区分；切镜头后不得复用另一镜头的时间轴缓存或播放状态。
- 所有 PTZ 控件调用点统一依据 `meta.lens_role === 'fixed'` 禁用；Hook 必须始终按相同顺序调用，可通过 `disabled` 参数跳过请求，不得条件调用 Hook。
- 若副流设备固件不支持 `channel=2`，只显示副流连接错误，不自动禁用或删除主流。

### 9.8 幂等与异常恢复

- `expandDualLensRow()` 对已展开行重复调用必须稳定：不生成 `*_ch2_ch2`，不重复加 `channel`，镜头后缀不叠加。
- 已存在副流只有在 `base_stream`、DID 与 URL channel 均一致时才视为同一设备副流。
- 启动恢复时若发现主 meta 标记双摄而副流缺失，不自动创建副流；界面显示“第 2 镜头未启用/流不存在”，用户可显式重试。
- 若发现副流存在而主流不存在，不自动删除副流；保留其 meta 并给出孤立流提示，用户可单独删除。
- 若 meta 缺失但流配置存在，沿用当前重新导入/同步机制；不凭 `_ch2` 后缀伪造设备型号或启用状态。

## 10. 前端接口与实现责任

| 接口/模块 | 输入 | 输出/副作用 | 责任 |
|---|---|---|---|
| `isDualLensModel(model, meta)` | model 字符串、可选判定覆盖 | boolean | `dualLens.js`；实现 §9.2 优先级 |
| `secondaryStreamName(primaryName)` | 主流名 | 副流名或空字符串 | `dualLens.js`；不重复追加后缀 |
| `withChannel(src, channel)` | go2rtc 源 URL、channel | 新 URL | `dualLens.js`；URL API、幂等、保留其他参数 |
| `expandDualLensRow(row)` | 设备流行 | 主流行及可选副流行 | `dualLens.js`；纯函数，不写网络、不改外部对象 |
| `addSelected()` | picker 选中设备 | 逐设备写流及 meta | `Modals.jsx`；事务边界、部分成功反馈 |
| `putStream()` / `deleteStream()` | 流名、源列表 / 流名 | 写入 / 删除 go2rtc 流 | `transcode.js` 提供统一 HTTP 状态检查；失败抛错 |
| `enableSecondLens(cam)` | 已存在主流 | 新建副流及 meta | 相机菜单/设置；冲突检查，不静默覆盖 |
| `disableSecondLens(cam)` | 主流或副流 | 删除副流及 meta | 相机菜单/删除流程；只影响副流 |
| `doDeleteCamera(cam)` | 实际 stream row | 删除流及关联 meta | `Dashboard.jsx`；主流删除级联 |
| `usePtzProbe(name, options)` | stream name、可选 disabled | PTZ spec/null | `useAppEngine.js`；保持 Hook 顺序 |

纯逻辑函数不得读取 localStorage、React state 或执行 fetch；网络写入与持久化由调用方负责，便于单测确定性覆盖。

## 11. 测试矩阵与验收细化

| 场景 | 预期结果 |
|---|---|
| 名单内双摄 + 添加成功 | 主/副流与 meta 成对出现；副 URL 只有一个 `channel=2` |
| 名单外单摄 | 仅主流；名称无镜头后缀 |
| 大小写、空格、未知型号默认单摄、meta 覆盖、门铃排除 | 与 §9.2 判定一致 |
| meta 显式 true/false | 覆盖名单结果；门铃仍强制排除 |
| 副流 PUT 失败 | 回滚主流；不提交本设备 meta；可继续处理其他已选设备 |
| 主流/副流删除分别失败 | meta 仅移除确认删除的流；保留失败项并提示 |
| 旧设备启用副流 | 继承主流 DID/model/room/quality/transcode 设置，源带 channel=2 |
| 副流已存在且正确关联 | 重复启用幂等，不覆盖或重复创建 |
| 副流已存在但关联错误 | 明确冲突，不覆盖 |
| 主流重命名/改房间 | 主副名称后缀正确，room 一致 |
| 云端昵称同步 | 不覆盖 `lens_role/channel/base_stream/base_name` 结构字段 |
| Viewer/PTZ | 主流 PTZ 保持；副流无 PTZ 控件且不发 PTZ 探测请求 |
| SD 时间轴与回放 | 主副流请求、缓存、seek、speed、live 相互隔离 |
| 重复刷新/重新导入 | 不重复创建副流、不重复参数、不叠加名称后缀 |
| 删除主流/清空全部 | 无孤儿副流 meta；部分失败流仍能从 UI 找回 |

完成门槛：纯逻辑单测、`npm test`、`npm run build`、`npm run verify` 均通过；并在至少一台 CW500 双摄或 C500 双摄上完成两路并发直播、PTZ 区分、两路 SD 回放和删除级联验收。执行计划中的真机步骤必须记录设备型号、固件版本、测试时间与结果，不能用 mock 代替。

## 12. 已定稿的产品与异常策略

以下约定作为 P2-1 第一版实现基线：

1. 副镜头统一显示名为“固定镜头”，主镜头统一显示名为“云台”。
2. 自动展开只匹配本文列出的 26 款已验证机型；第一版不以 `model.includes('dual')` 自动扩充名单。显式 `dual_lens` 布尔值可覆盖名单结果，但猫眼/门铃始终排除。
3. 旧设备入口放在相机卡片的更多操作菜单，动作名称为“启用第 2 镜头”/“关闭第 2 镜头”。入口显示条件是设备已有可解析的 DID、model 和主流 URL；是否能自动判定双摄不影响显式入口，用户确认后可为未知型号写入 `dual_lens: true`。
4. 删除主流时先删除副流。若副流删除失败，则中止主流删除并保留两路 meta；若副流删除成功但主流删除失败，则保留主流 meta、移除副流 meta，并明确提示副镜头已关闭、主镜头删除失败。这样不会留下不可见的副流。
5. 多设备批量添加按设备分别提交：某设备两路流都写成功后立即持久化该设备 meta；后续设备失败不影响此前成功项。单设备副流失败则尽力回滚刚创建的主流，并报告回滚是否成功。

这些策略已与测试矩阵及实施计划对齐。无阻塞性待决项。

## 13. 实施记录（2026-12-08）

| 文件 | 变更 |
|---|---|
| `web-app/src/lib/dualLens.js`（新增） | 26 款名单、判定、镜头命名、`withChannel`、`expandDualLensRow`、`syncDualLensMeta` |
| `web-app/scripts/dual-lens.test.mjs`（新增） | 10 条纯逻辑单测：名单/大小写/未知型号/门铃/覆盖/幂等/同步 |
| `web-app/src/components/Modals.jsx` | 添加流程按设备事务写主/副流，失败回滚并保留可重试设备 |
| `web-app/src/components/Dashboard.jsx` | 删除级联、启用/关闭第 2 镜头、逐流校验 DELETE 结果 |
| `web-app/src/components/CameraCard.jsx` | 更多操作菜单与 1x1 工具栏入口；副镜头按 `lens_role` 隐藏 PTZ |
| `web-app/src/components/Viewer.jsx` | `usePtzProbe(..., { disabled })`，固定镜头不探测云台 |
| `web-app/src/lib/transcode.js` | 新增 `deleteStream()`，非 2xx 抛错 |
| `web-app/src/lib/devices.js`、`state/useAppEngine.js` | 云端昵称同步保留镜头后缀与结构字段，副镜头跟随主流名称/房间 |
| `web-app/scripts/verify/*` | 新增 mock 双摄设备与 dual lens 场景（添加/关闭/重开/级联删除） |

验证结果：

- `npm test`：59 通过（含 `dual-lens.test.mjs` 10 条）。
- `npm run build:release`：产物契约通过，`web/` 已更新并同步 `desktop/vendor/web`。
- `npm run verify`：146 通过、0 失败；覆盖双摄添加两条流、副流 `channel=2`、meta 角色、手动启停、主镜头级联删除、死控件与控制台异常。
- 环境注意：本机 9213–10018 段端口被 Hyper-V 保留，CDP 需用 `VERIFY_CDP_PORT=19555` 之类的高位端口，否则 Edge 报 `bind() 0x271D`。

真机验收状态：**阻塞**。当前环境没有双摄机型（用户确认），无法执行 CW500/C500 双摄验收；第一版依赖 CamDeck 已验证名单 + mock/verify 覆盖，待后续有设备时补验两路并发直播、副镜头无云台、两路 SD 回放独立与删除级联。

风险缓解：未知机型手动启用前会弹出确认，说明“不在已验证名单中，第 2 镜头可能无法使用”，避免单摄用户误开无效副流。P2-2 机型提示（可选）未做。
