import test from 'node:test';
import assert from 'node:assert/strict';

// Browser stubs for stills.js: canvas + sessionStorage.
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

function makeSession() {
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

globalThis.sessionStorage = makeSession();

const stills = await import('../src/lib/stills.js');
const VIDEO = { videoWidth: 1920, videoHeight: 1080 };

test('rememberStill 写入内存并镜像到 sessionStorage', () => {
  stills.rememberStill('cam_a', VIDEO);
  assert.equal(stills.getStill('cam_a'), 'data:image/jpeg;base64,FRAME');
  assert.equal(globalThis.sessionStorage.getItem('imi.still:cam_a'), 'data:image/jpeg;base64,FRAME');
});

test('页面重载后（内存为空）getStill 仍能同步恢复最后一帧', async () => {
  // A fresh module instance = what a reload gives us (memory Map empty).
  const reloaded = await import('../src/lib/stills.js?reload=1');
  assert.equal(reloaded.getStill('cam_a'), 'data:image/jpeg;base64,FRAME');
});

test('forgetStill / clearStills 同时清理内存与持久化帧', () => {
  stills.rememberStill('cam_b', VIDEO);
  assert.ok(globalThis.sessionStorage.getItem('imi.still:cam_b'));
  stills.forgetStill('cam_b');
  assert.equal(stills.getStill('cam_b'), '');
  assert.equal(globalThis.sessionStorage.getItem('imi.still:cam_b'), null);

  stills.rememberStill('cam_c', VIDEO);
  stills.clearStills();
  assert.equal(stills.getStill('cam_c'), '');
  assert.equal(globalThis.sessionStorage.getItem('imi.still:cam_c'), null);
});

test('sessionStorage 写入失败时降级为内存缓存，不抛异常', () => {
  const saved = globalThis.sessionStorage;
  globalThis.sessionStorage = {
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
    globalThis.sessionStorage = saved;
  }
});

test('没有视频尺寸时忽略采样', () => {
  stills.rememberStill('cam_empty', { videoWidth: 0, videoHeight: 0 });
  assert.equal(stills.getStill('cam_empty'), '');
});
