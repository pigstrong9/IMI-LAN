// 网关共享摄像头顺序（/ui/preferences）回归测试：
// 纯函数决策 + fetch 封装 + React 侧接线断言（沿用仓库静态断言风格）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const { fetchServerCameraOrder, putServerCameraOrder, resolveCameraOrder } = await import('../src/lib/preferences.js');

const featuresSource = read('../src/state/useAppFeatures.js');
const dashboardSource = read('../src/components/Dashboard.jsx');
const apiSource = read('../src/lib/api.js');
const cmdSource = read('../../fpk/cmd/main');
const gatewaySource = read('../../fpk/gateway/main.go');

test('resolveCameraOrder: 服务端已配置时以服务端为准（含显式空数组）', () => {
  const r = resolveCameraOrder({
    server: { configured: true, cameraOrder: ['cam_2', 'cam_1'] },
    local: ['cam_9'],
  });
  assert.deepEqual(r, { cameraOrder: ['cam_2', 'cam_1'], upload: false });

  const empty = resolveCameraOrder({
    server: { configured: true, cameraOrder: [] },
    local: ['cam_9'],
  });
  assert.deepEqual(empty, { cameraOrder: [], upload: false });
});

test('resolveCameraOrder: 服务端未配置时保留本机顺序并上报一次', () => {
  const r = resolveCameraOrder({
    server: { configured: false, cameraOrder: [] },
    local: ['cam_3', 'cam_1'],
  });
  assert.deepEqual(r, { cameraOrder: ['cam_3', 'cam_1'], upload: true });

  const none = resolveCameraOrder({ server: { configured: false, cameraOrder: [] }, local: [] });
  assert.deepEqual(none, { cameraOrder: [], upload: false });
});

test('resolveCameraOrder: 接口不支持/失败时保持本机顺序不动', () => {
  const r = resolveCameraOrder({ server: null, local: ['cam_7'] });
  assert.deepEqual(r, { cameraOrder: ['cam_7'], upload: false });
  const bad = resolveCameraOrder({ server: { configured: true, cameraOrder: null }, local: ['cam_7'] });
  assert.deepEqual(bad, { cameraOrder: [], upload: false });
});

test('fetchServerCameraOrder: 读取 /ui/preferences 并解析 configured/camera_order', async () => {
  const saved = globalThis.fetch;
  let called = '';
  globalThis.fetch = async (url) => {
    called = url;
    return {
      ok: true,
      json: async () => ({ configured: true, camera_order: ['cam_1001', 'cam_1002'] }),
    };
  };
  try {
    const got = await fetchServerCameraOrder();
    assert.equal(called, '/ui/preferences');
    assert.deepEqual(got, { configured: true, cameraOrder: ['cam_1001', 'cam_1002'] });
  } finally {
    globalThis.fetch = saved;
  }
});

test('fetchServerCameraOrder: 4xx/异常返回 null，不抛给调用方', async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false });
  try {
    assert.equal(await fetchServerCameraOrder(), null);
  } finally {
    globalThis.fetch = saved;
  }
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    assert.equal(await fetchServerCameraOrder(), null);
  } finally {
    globalThis.fetch = saved;
  }
});

test('putServerCameraOrder: PUT 同源 JSON，返回服务端生效顺序；失败时抛错供提示', async () => {
  const saved = globalThis.fetch;
  let req = null;
  globalThis.fetch = async (url, opts) => {
    req = { url, opts };
    return {
      ok: true,
      json: async () => ({ configured: true, camera_order: ['cam_2', 'cam_1'] }),
    };
  };
  try {
    const savedOrder = await putServerCameraOrder(['cam_2', 'cam_1']);
    assert.deepEqual(savedOrder, { configured: true, cameraOrder: ['cam_2', 'cam_1'] });
    assert.equal(req.url, '/ui/preferences');
    assert.equal(req.opts.method, 'PUT');
    assert.equal(req.opts.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(req.opts.body), { camera_order: ['cam_2', 'cam_1'] });
  } finally {
    globalThis.fetch = saved;
  }
  globalThis.fetch = async () => ({ ok: false, text: async () => '跨站写入被拒绝' });
  try {
    await assert.rejects(() => putServerCameraOrder(['cam_1']), /跨站写入被拒绝/);
  } finally {
    globalThis.fetch = saved;
  }
  globalThis.fetch = async () => ({
    ok: false,
    text: async () => JSON.stringify({ error: '包含非法的摄像头流名或重复项' }),
  });
  try {
    await assert.rejects(() => putServerCameraOrder(['cam_1']), /包含非法的摄像头流名或重复项/);
  } finally {
    globalThis.fetch = saved;
  }
});

test('putServerCameraOrder: onlyIfUnconfigured 携带条件字段并采用服务端返回顺序', async () => {
  const saved = globalThis.fetch;
  let body = null;
  globalThis.fetch = async (_url, opts) => {
    body = JSON.parse(opts.body);
    // 服务端已由别的端配置：不覆盖，返回已有顺序
    return {
      ok: true,
      json: async () => ({ configured: true, camera_order: ['cam_9', 'cam_8'] }),
    };
  };
  try {
    const got = await putServerCameraOrder(['cam_1'], { onlyIfUnconfigured: true });
    assert.deepEqual(body, { camera_order: ['cam_1'], only_if_unconfigured: true });
    assert.deepEqual(got, { configured: true, cameraOrder: ['cam_9', 'cam_8'] });
  } finally {
    globalThis.fetch = saved;
  }
});

test('putServerCameraOrder: 写入串行化，先发起的 PUT 不会晚于后发起的落地', async () => {
  const saved = globalThis.fetch;
  const bodies = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let started = 0;
  globalThis.fetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body).camera_order);
    started += 1;
    if (started === 1) await firstGate;
    return { ok: true, json: async () => ({ configured: true, camera_order: bodies[bodies.length - 1] }) };
  };
  try {
    const first = putServerCameraOrder(['cam_1']);
    await new Promise((r) => setTimeout(r, 10));
    const second = putServerCameraOrder(['cam_2']);
    // 第一个未完成前，第二个请求不得发出
    assert.equal(bodies.length, 1);
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(bodies, [['cam_1'], ['cam_2']]);
  } finally {
    globalThis.fetch = saved;
  }
});

test('启动接线：detectGatewayMode 后按 preferences 能力同步服务端顺序', () => {
  assert.match(gatewaySource, /"preferences":\s*uiPrefs != nil/);
  assert.match(apiSource, /gatewayCapability\(name\)/);
  assert.match(featuresSource, /gatewayCapability\('preferences'\)/);
  assert.match(featuresSource, /fetchServerCameraOrder\(\)/);
  assert.match(featuresSource, /resolveCameraOrder\(/);
  assert.match(featuresSource, /putServerCameraOrder\(cameraOrder,\s*\{\s*onlyIfUnconfigured:\s*true\s*\}\)/);
  assert.match(featuresSource, /saved\.cameraOrder/);
});

test('保存接线：排序与清空摄像头时同步服务端，失败仅提示', () => {
  assert.match(dashboardSource, /gatewayCapability\('preferences'\)/);
  assert.match(dashboardSource, /putServerCameraOrder\(names\)/);
  assert.match(dashboardSource, /syncCameraOrder\(\[\]\)/);
  assert.match(dashboardSource, /同步到服务端失败\$\{reason\}/);
  assert.match(cmdSource, /-ui-preferences-config "\$\{ETC\}\/ui-settings\.json"/);
});
