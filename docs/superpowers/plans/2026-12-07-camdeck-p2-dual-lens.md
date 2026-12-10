# CamDeck P2-1 双摄机型展开 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 对 26 款双摄机型，在添加摄像头时自动创建主/副两条流（`cam_<did>` + `cam_<did>_ch2`），副镜头独立直播与回放；旧设备提供显式启用入口。

**Architecture:** 纯前端展开：`dualLens.js` 负责机型判断与命名，`AddCameraModal.addSelected()` 负责写两条 go2rtc 流与 meta；Viewer/PTZ 按 `lens_role` 区分云台能力。

**Tech Stack:** React 19、Vite 7、node:test、headless Edge（`npm run verify`）。

**Spec:** `docs/design/camdeck-port/04-dual-lens.md`

> 实施状态（2026-12-08）：Task 1–4 已在前端实现，`npm test`（含 `dual-lens.test.mjs`）、`npm run build:release`、`npm run verify`（dual lens + 未验证机型确认场景）通过；Task 5 真机验收**阻塞：当前环境无双摄机型**；Task 6（P2-2）可选未做。

## Global Constraints

- 自动双摄名单固定为已验证的 26 款；第一版不启用型号字符串 `dual` 兜底。
- 猫眼/门铃（`.cateye.`、`doorbell`）永远不展开，即使存在 `dual_lens: true`。
- 非门铃设备的布尔 meta `dual_lens` 可覆盖名单结果；旧设备通过用户显式“启用第 2 镜头”写入 true。
- 镜头标签统一为“云台”与“固定镜头”；副镜头流名固定 `cam_<did>_ch2`，URL 必须有且仅有一个 `channel=2`。
- 不改 go2rtc 引擎；本计划纯前端 + 配置写流。
- 单设备两路写入按事务处理：全部成功再保存 meta；副流失败则回滚主流。多设备添加逐台提交，失败互不影响。
- 删除主镜头先删副镜头；副镜头删除失败则中止主镜头删除；副镜头删除成功后主镜头删除失败则保留主流并提示部分成功。

## File Structure

- Create: `web-app/src/lib/dualLens.js`
- Create: `web-app/scripts/dual-lens.test.mjs`
- Modify: `web-app/src/components/Modals.jsx`（`addSelected`）
- Modify: `web-app/src/lib/transcode.js`（增加带 HTTP 状态校验的 `deleteStream`）
- Modify: `web-app/src/components/Dashboard.jsx`（删除级联、手动启用入口）
- Modify: `web-app/src/components/Viewer.jsx`（云台按钮按 `lens_role` 隐藏）
- Optional: `web-app/src/lib/modelHints.js`（P2-2 展示提示）

---

### Task 1: 机型判断与展开纯逻辑

**Files:**
- Create: `web-app/src/lib/dualLens.js`
- Create: `web-app/scripts/dual-lens.test.mjs`

**Interfaces:**
- Produces: `KNOWN_DUAL_LENS_MODELS: Set<string>`
- Produces: `isDualLensModel(model, meta?) : boolean`
- Produces: `secondaryStreamName(primaryName) : string`
- Produces: `withChannel(src, channel='2') : string`
- Produces: `expandDualLensRow(row) : Array<row>`

- [x] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDualLensModel, secondaryStreamName, withChannel, expandDualLensRow,
} from '../src/lib/dualLens.js';

test('known models are dual lens', () => {
  assert.equal(isDualLensModel('isa.camera.hlmax'), true);
  assert.equal(isDualLensModel('chuangmi.camera.068ac1'), true);
  assert.equal(isDualLensModel('Chuangmi.Camera.029A02'), false);
});

test('doorbells are never dual lens, even with an override', () => {
  assert.equal(isDualLensModel('madv.cateye.dlc5jz'), false);
  assert.equal(isDualLensModel('foo.doorbell.x', { dual_lens: true }), false);
});

test('explicit meta overrides the known model list', () => {
  assert.equal(isDualLensModel('isa.camera.hlmax', { dual_lens: false }), false);
  assert.equal(isDualLensModel('unknown.model', { dual_lens: true }), true);
  assert.equal(isDualLensModel('unknown.model'), false);
  assert.equal(isDualLensModel('xiaomi.camera.c500dual'), false);
});

test('secondary stream naming and channel are idempotent', () => {
  assert.equal(secondaryStreamName('cam_1'), 'cam_1_ch2');
  const once = withChannel('xiaomi://u:cn@1.2.3.4?did=1&model=x', '2');
  const twice = withChannel(once, '2');
  assert.equal((twice.match(/channel=2/g) || []).length, 1);
});

test('expand returns primary + fixed lens', () => {
  const rows = expandDualLensRow({
    streamName: 'cam_1', title: '门口', model: 'isa.camera.hlmax',
    did: '1', url: 'xiaomi://u:cn@1.2.3.4?did=1&model=isa.camera.hlmax',
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].lens_role, 'ptz');
  assert.equal(rows[1].streamName, 'cam_1_ch2');
  assert.equal(rows[1].lens_role, 'fixed');
  assert.equal(rows[1].channel, '2');
});
```

- [x] **Step 2: 运行测试确认失败**

```bash
cd web-app && node --test scripts/dual-lens.test.mjs
```

Expected: FAIL（模块不存在）。

- [x] **Step 3: 实现 `dualLens.js`**

- 名单按设计 §2 抄入 `Set`；
- `isDualLensModel`：空型号/门铃排除 → 非门铃的布尔 meta 覆盖 → 26 款名单；第一版无 `dual` 字符串兜底；
- `withChannel` 用 URL 查询参数 API 的 set 操作，保证幂等并保留原有参数；
- `expandDualLensRow` 返回主/副两条，副镜头显示名为“固定镜头”，`streamName/channel/lens_role/base_stream` 按设计 §3.2；纯逻辑不得产生网络或持久化副作用。

- [x] **Step 4: 运行测试确认通过**

```bash
cd web-app && node --test scripts/dual-lens.test.mjs
```

- [x] **Step 5: Commit**

```bash
git add web-app/src/lib/dualLens.js web-app/scripts/dual-lens.test.mjs
git commit -m "feat(web): add dual-lens model helpers"
```

---

### Task 2: 添加摄像头时写两条流

**Files:**
- Modify: `web-app/src/lib/transcode.js`（新增 `deleteStream(name)`：DELETE 后校验 `res.ok`，失败抛错）
- Modify: `web-app/src/components/Modals.jsx`（`addSelected`，约 370-395 行）

**Interfaces:**
- Consumes: `isDualLensModel`、`secondaryStreamName`、`withChannel`、`deleteStream`
- Produces: 每台设备两条 `putStream` + 两条 meta（成功后一次性提交），失败回滚

- [x] **Step 1: 修改 `addSelected`**

```js
import { isDualLensModel, secondaryStreamName, withChannel } from '../lib/dualLens.js';
import { deleteStream } from '../lib/transcode.js';
...
const results = { added: 0, failed: [] };
for (const d of picked) {
  const dual = isDualLensModel(d.model, stateRef.current.meta[d.streamName]);
  const src = PREFER_SD ? withSubtype(d.url, 'sd', d.model) : d.url;
  const ch2Name = dual ? secondaryStreamName(d.streamName) : '';
  const primaryMeta = {
    name: dual ? `${d.title} · 云台` : d.title,
    base_name: d.title,
    model: d.model, ip: d.ip, mac: d.mac, did: d.did,
    dual_lens: dual, lens_role: dual ? 'ptz' : '',
    src, user: uid, region: activeRegion, addedAt: Date.now(),
    ...(PREFER_SD ? { quality: 'sd' } : {}),
  };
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
      patch[ch2Name] = {
        ...primaryMeta, name: `${d.title} · 固定镜头`, lens_role: 'fixed',
        channel: '2', base_stream: d.streamName, src: ch2Src,
      };
    }
    dispatch({ type: 'meta', patch, persist: true }); // 每台设备完成后立即提交
    results.added += 1;
  } catch (error) {
    if (secondaryWritten) {
      try { await deleteStream(ch2Name); }
      catch { window.dispatchEvent(new Event('imi-refresh')); }
    }
    if (primaryWritten) {
      try { await deleteStream(d.streamName); }
      catch { window.dispatchEvent(new Event('imi-refresh')); }
    }
    results.failed.push({ device: d, error });
  }
}
// 展示 added / failed 汇总；失败设备允许重新尝试，不丢失已成功设备。
```

- [x] **Step 2: 运行 lint/单测（如有）**

```bash
cd web-app && npm test
```

Expected: 现有测试 PASS。

- [x] **Step 3: 构建 + verify**

```bash
cd web-app
npm run build
npm run verify
```

Expected: 现有场景无回归。

- [x] **Step 4: 新增 verify 场景**

在 `web-app/scripts/verify/` 的 mock 数据里加入一个 `isa.camera.hlmax` 设备，场景断言：

- 添加后 `/api/streams` 同时出现 `cam_x` 与 `cam_x_ch2`；
- `cam_x_ch2` 的 src 含 `channel=2`；
- meta 中 `lens_role` 分别为 `ptz`/`fixed`。

- [x] **Step 5: Commit**

```bash
git add web-app/src/lib/transcode.js web-app/src/components/Modals.jsx web-app/scripts/verify/
git commit -m "feat(web): create secondary lens stream for dual-camera models"
```

---

### Task 3: 旧设备手动启用 + 删除级联

**Files:**
- Modify: `web-app/src/components/Dashboard.jsx`

**Interfaces:**
- Consumes: `isDualLensModel`、`secondaryStreamName`、`withChannel`
- Produces: `enableSecondLens(cam)`、`disableSecondLens(cam)`、`doDeleteCamera` 级联

- [x] **Step 1: 删除级联**

`doDeleteCamera(cam)` 删除主流前先删关联副流。删除结果必须校验：副流 DELETE 失败就中止主流删除并保留 meta；副流成功后才删除主流。若主流删除失败，保留主流 meta，副流 meta 可移除，并提示部分成功。

```js
if (cam?.base_stream) {
  await deleteStream(cam.name); // 副镜头只删除自己
  removeMeta(cam.name);
} else {
  const ch2 = secondaryStreamName(cam.name);
  if (state.meta[ch2]) {
    await deleteStream(ch2); // 失败时抛出并中止主流删除
    removeMeta(ch2);
  }
  await deleteStream(cam.name);
  removeMeta(cam.name);
}
```

- [x] **Step 2: 手动启用/关闭副镜头**

在相机卡片的更多操作菜单增加“启用第 2 镜头”。只要求 DID、model、主流 URL 完整；未知型号也允许用户显式确认启用，并将 `dual_lens: true` 保存到主流 meta。已知猫眼/门铃型号不显示入口。

```js
const primary = state.meta[cam.name] || {};
const baseName = primary.base_name || primary.name || cam.name;
const ch2 = secondaryStreamName(cam.name);
if (state.meta[ch2] && state.meta[ch2].base_stream !== cam.name) { toast('副镜头流名已被占用，请先清理', true); return; }
if (state.streams[ch2]) { toast('副镜头已启用'); return; } // 幂等：流已存在
const src2 = withChannel(primary.src, '2');
try {
  await putStream(ch2, streamSources(ch2, src2, transcodeOn(state.streams), false));
  dispatch({ type: 'meta', persist: true, patch: {
    [cam.name]: { ...primary, base_name: baseName, dual_lens: true, lens_role: 'ptz', name: `${baseName} · 云台` },
    [ch2]: { ...primary, base_name: baseName, dual_lens: true, name: `${baseName} · 固定镜头`, lens_role: 'fixed', channel: '2', base_stream: cam.name, src: src2 },
  } });
} catch (e) {
  await deleteStream(ch2).catch(() => window.dispatchEvent(new Event('imi-refresh')));
  toast('启用第 2 镜头失败：' + (e.message || '未知错误'), true);
}
```

关闭时先 DELETE 副流，成功后再移除副流 meta；失败则保留 meta 并提示。若关闭后仍希望恢复单摄命名，将主流 meta 的 `dual_lens` 置 `false`、`lens_role` 置空、`name` 还原为 `base_name`。

- [x] **Step 3: 构建 + verify**

```bash
cd web-app && npm run build && npm run verify
```

- [x] **Step 4: Commit**

```bash
git add web-app/src/components/Dashboard.jsx
git commit -m "feat(web): allow manual second lens and cascade delete"
```

---

### Task 4: Viewer/PTZ 区分镜头

**Files:**
- Modify: `web-app/src/components/Viewer.jsx`
- Modify: `web-app/src/state/useAppEngine.js`（`usePtzProbe` 对 `lens_role=fixed` 直接返回 null）

- [x] **Step 1: 副镜头隐藏云台**

先改 `usePtzProbe` 签名，保证 Hooks 调用顺序不变：

```js
// useAppEngine.js
export function usePtzProbe(name, { disabled = false } = {}) {
  const { stateRef } = useApp();
  const [spec, setSpec] = useState(null);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    setSpec(null);
    if (disabled || !name) return;
    // ... 原有请求逻辑
  }, [name, disabled, stateRef]);
  return disabled ? null : spec;
}
```

Viewer 里无条件调用 Hook，再用 `fixedLens` 收窄展示：

```js
const meta = state.meta[camera.name] || {};
const fixedLens = meta.lens_role === 'fixed';
const ptzSpec = usePtzProbe(camera?.name, { disabled: fixedLens });
const ptzOk = !fixedLens
  && !!ptzSpec?.spec?.supported
  && Array.isArray(ptzSpec.spec.dirs)
  && ptzSpec.spec.dirs.length > 0;
```

不要写 `fixedLens ? null : usePtzProbe(...)`，那会破坏 Hooks 规则。

- [x] **Step 2: 镜头胶囊**

- 主/副镜头作为两个 camera 项，现有切换逻辑即可；
- 名称显示 `· 云台` / `· 固定镜头`；
- 副镜头不显示方向盘。

- [x] **Step 3: 构建 + verify**

```bash
cd web-app && npm run build && npm run verify
```

- [x] **Step 4: Commit**

```bash
git add web-app/src/components/Viewer.jsx web-app/src/state/useAppEngine.js
git commit -m "feat(web): hide PTZ controls on fixed second lens"
```

---

### Task 5: 真机验收（与 SD 回放联合）

- [ ] **Step 1: 真机**

CW500 双摄 / C500 双摄至少一台：

- 添加后自动出现两张卡片；
- 两条流同时直播 5 分钟，不互相踢线；
- 主镜头云台可用；副镜头无方向盘；
- `cam_x_ch2` 的 SD 时间轴/回放独立可用；
- 删除主镜头后副镜头消失。

- [ ] **Step 2: 记录结果**

```bash
git add docs/design/camdeck-port/04-dual-lens.md
git commit -m "docs: record dual-lens device verification"
```

---

### Task 6（可选，P2-2）: 机型展示提示

**Files:**
- Create: `web-app/src/lib/modelHints.js`
- Modify: 相机卡片（codec 角标/云台兜底判断）

- [ ] **Step 1: 只收录实际用到的机型**

```js
export const MODEL_HINTS = {
  'isa.camera.hlmax': { codec: 'H.265' },
  'xiaomi.camera.082ac1': { codec: 'H.265' },
};
export function modelHint(model) { return MODEL_HINTS[String(model || '').toLowerCase()] || {}; }
```

- [ ] **Step 2: 测试 + 构建**

```bash
cd web-app && node --test && npm run build
```

- [ ] **Step 3: Commit**

```bash
git add web-app/src/lib/modelHints.js
git commit -m "feat(web): add minimal model hints for codec labels"
```
