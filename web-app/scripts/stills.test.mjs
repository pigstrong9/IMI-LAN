import test from 'node:test';
import assert from 'node:assert/strict';

// Browser stubs for stills.js: canvas + localStorage.
globalThis.document = {
  createElement(tag) {
    if (tag !== 'canvas') throw new Error('unexpected element: ' + tag);
    return {
      width: 0,
      height: 0,
      getContext() { return { drawImage() {} }; },
      toDataURL() { return 'data:image/jpeg;base64,FRAME'; },
    };
  },
};

function makeStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key(i) { return [...data.keys()][i] ?? null; },
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { data.set(k, String(v)); },
    removeItem(k) { data.delete(k); },
    clear() { data.clear(); },
  };
}

globalThis.localStorage = makeStorage();

const stills = await import('../src/lib/stills.js');
const VIDEO = { videoWidth: 1920, videoHeight: 1080 };

test('rememberStill 写入内存并镜像到 localStorage', () => {
  stills.rememberStill('cam_a', VIDEO);
  assert.equal(stills.getStill('cam_a'), 'data:image/jpeg;base64,FRAME');
  assert.equal(globalThis.localStorage.getItem('imi.still:cam_a'), 'data:image/jpeg;base64,FRAME');
});

test('页面重载 / 应用重启后（内存为空）getStill 仍能同步恢复最后一帧', async () => {
  // A fresh module instance = what a reload or an app restart gives us
  // (memory Map empty, localStorage still populated).
  const reloaded = await import('../src/lib/stills.js?reload=1');
  assert.equal(reloaded.getStill('cam_a'), 'data:image/jpeg;base64,FRAME');
});

test('forgetStill / clearStills 同时清理内存与持久化帧', () => {
  stills.rememberStill('cam_b', VIDEO);
  assert.ok(globalThis.localStorage.getItem('imi.still:cam_b'));
  stills.forgetStill('cam_b');
  assert.equal(stills.getStill('cam_b'), '');
  assert.equal(globalThis.localStorage.getItem('imi.still:cam_b'), null);

  stills.rememberStill('cam_c', VIDEO);
  stills.clearStills();
  assert.equal(stills.getStill('cam_c'), '');
  assert.equal(globalThis.localStorage.getItem('imi.still:cam_c'), null);
});

test('localStorage 写入失败时降级为内存缓存，不抛异常', () => {
  const saved = globalThis.localStorage;
  globalThis.localStorage = {
    length: 0,
    key() { return null; },
    getItem() { return null; },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() {},
  };
  try {
    assert.doesNotThrow(() => stills.rememberStill('cam_q', VIDEO));
    assert.equal(stills.getStill('cam_q'), 'data:image/jpeg;base64,FRAME');
  } finally {
    globalThis.localStorage = saved;
  }
});

test('配额不足时清掉其它摄像头封面后重试成功', () => {
  const saved = globalThis.localStorage;
  const data = new Map([['imi.still:other', 'data:image/jpeg;base64,OTHER']]);
  // Storage only has room for one imi.still: entry: writing a *new* one while
  // another is still around throws (re-writing an existing key is fine — that
  // is what the touch in persist() does).
  globalThis.localStorage = {
    get length() { return data.size; },
    key(i) { return [...data.keys()][i] ?? null; },
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) {
      if (k.startsWith('imi.still:') && !data.has(k)) {
        const others = [...data.keys()].filter((x) => x.startsWith('imi.still:') && x !== k);
        if (others.length >= 1) throw new Error('QuotaExceededError');
      }
      data.set(k, String(v));
    },
    removeItem(k) { data.delete(k); },
  };
  try {
    assert.doesNotThrow(() => stills.rememberStill('cam_retry', VIDEO));
    assert.equal(stills.getStill('cam_retry'), 'data:image/jpeg;base64,FRAME');
    assert.equal(data.get('imi.still:cam_retry'), 'data:image/jpeg;base64,FRAME');
    assert.equal(data.has('imi.still:other'), false);
  } finally {
    globalThis.localStorage = saved;
  }
});

test('持久化帧数超过上限时淘汰最早的键', () => {
  const saved = globalThis.localStorage;
  globalThis.localStorage = makeStorage();
  stills.clearStills();
  try {
    for (let i = 0; i < 14; i += 1) {
      stills.rememberStill(`cam_cap_${i}`, VIDEO);
    }
    const storage = globalThis.localStorage;
    const keys = [];
    for (let i = 0; i < storage.length; i += 1) keys.push(storage.key(i));
    const persisted = keys.filter((k) => k.startsWith('imi.still:cam_cap_'));
    assert.equal(persisted.length, 12);
    assert.equal(storage.getItem('imi.still:cam_cap_0'), null);
    assert.equal(storage.getItem('imi.still:cam_cap_1'), null);
    assert.ok(storage.getItem('imi.still:cam_cap_13'));
  } finally {
    globalThis.localStorage = saved;
  }
});

test('没有 localStorage 环境时不抛错（仅内存缓存）', () => {
  const saved = globalThis.localStorage;
  delete globalThis.localStorage;
  try {
    assert.doesNotThrow(() => stills.rememberStill('cam_nostore', VIDEO));
    assert.equal(stills.getStill('cam_nostore'), 'data:image/jpeg;base64,FRAME');
    assert.doesNotThrow(() => stills.forgetStill('cam_nostore'));
    assert.equal(stills.getStill('cam_nostore'), '');
  } finally {
    globalThis.localStorage = saved;
  }
});

test('没有视频尺寸时忽略采样', () => {
  stills.rememberStill('cam_empty', { videoWidth: 0, videoHeight: 0 });
  assert.equal(stills.getStill('cam_empty'), '');
});

test('clearStills 与超上限淘汰都不会动无关的 localStorage 键', () => {
  const saved = globalThis.localStorage;
  globalThis.localStorage = makeStorage();
  try {
    const storage = globalThis.localStorage;
    storage.setItem('other.app', 'keep-me');
    stills.rememberStill('cam_keep', VIDEO);
    assert.ok(storage.getItem('imi.still:cam_keep'));
    // 超出持久化上限：只淘汰 imi.still: 键，应用自己的键要留着。
    for (let i = 0; i < 14; i += 1) stills.rememberStill(`cam_x_${i}`, VIDEO);
    assert.equal(storage.getItem('other.app'), 'keep-me');
    // clearStills：同样只清 imi.still: 键。
    stills.clearStills();
    assert.equal(storage.getItem('other.app'), 'keep-me');
    assert.equal(storage.getItem('imi.still:cam_x_13'), null);
  } finally {
    globalThis.localStorage = saved;
  }
});

test('forgetStills 一次清掉多个摄像头（内存 + 持久化）', () => {
  const saved = globalThis.localStorage;
  globalThis.localStorage = makeStorage();
  try {
    const storage = globalThis.localStorage;
    stills.rememberStill('cam_pair_a', VIDEO);
    stills.rememberStill('cam_pair_b', VIDEO);
    stills.rememberStill('cam_pair_c', VIDEO);
    stills.forgetStills(['cam_pair_a', 'cam_pair_b']);
    assert.equal(stills.getStill('cam_pair_a'), '');
    assert.equal(stills.getStill('cam_pair_b'), '');
    assert.equal(storage.getItem('imi.still:cam_pair_a'), null);
    assert.equal(storage.getItem('imi.still:cam_pair_b'), null);
    assert.equal(stills.getStill('cam_pair_c'), 'data:image/jpeg;base64,FRAME');
    assert.ok(storage.getItem('imi.still:cam_pair_c'));
    assert.doesNotThrow(() => stills.forgetStills(null));
  } finally {
    globalThis.localStorage = saved;
  }
});

// ---- 清理冷却期（墓碑）：删除/清空后，仍未卸载的卡片定时器不能把封面写回 ----
test('forgetStill 后冷却期内 rememberStill 被拒绝（墓碑挡住过期采样），过期后可恢复采样', () => {
  const saved = globalThis.localStorage;
  globalThis.localStorage = makeStorage();
  const savedNow = Date.now;
  const base = 1_700_000_000_000;
  Date.now = () => base;
  try {
    const storage = globalThis.localStorage;
    stills.rememberStill('cam_tomb_a', VIDEO);
    assert.ok(storage.getItem('imi.still:cam_tomb_a'));
    stills.forgetStill('cam_tomb_a');
    assert.equal(storage.getItem('imi.still:cam_tomb_a'), null);
    // 未卸载卡片的 4s 采样在清理窗口内触发：不应写回
    stills.rememberStill('cam_tomb_a', VIDEO);
    assert.equal(stills.getStill('cam_tomb_a'), '');
    assert.equal(storage.getItem('imi.still:cam_tomb_a'), null);
    // 冷却期过后（同名摄像头重新添加）恢复采样
    Date.now = () => base + 20000;
    stills.rememberStill('cam_tomb_a', VIDEO);
    assert.equal(stills.getStill('cam_tomb_a'), 'data:image/jpeg;base64,FRAME');
    assert.ok(storage.getItem('imi.still:cam_tomb_a'));
  } finally {
    Date.now = savedNow;
    globalThis.localStorage = saved;
  }
});

test('clearStills 记录的冷却期覆盖内存与持久层的所有已知摄像头', () => {
  const saved = globalThis.localStorage;
  globalThis.localStorage = makeStorage();
  const savedNow = Date.now;
  const base = 1_700_000_000_000;
  Date.now = () => base;
  try {
    const storage = globalThis.localStorage;
    stills.rememberStill('cam_tomb_b', VIDEO);
    stills.rememberStill('cam_tomb_c', VIDEO);
    stills.clearStills();
    stills.rememberStill('cam_tomb_b', VIDEO);
    stills.rememberStill('cam_tomb_c', VIDEO);
    assert.equal(storage.getItem('imi.still:cam_tomb_b'), null);
    assert.equal(storage.getItem('imi.still:cam_tomb_c'), null);
    assert.equal(stills.getStill('cam_tomb_b'), '');
  } finally {
    Date.now = savedNow;
    globalThis.localStorage = saved;
  }
});
