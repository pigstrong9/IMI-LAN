import test from 'node:test';
import assert from 'node:assert/strict';

// rtcWarm.js 是纯 ESM，不碰 DOM/window：这里故意不设任何 document/window 桩，
// 能在 Node 下直接跑通本身就是「无 DOM 依赖」的证明。
const { shouldWarmRtc, warmWebRtc } = await import('../src/lib/rtcWarm.js');

/** 临时替换 globalThis.RTCPeerConnection 并保证结束后恢复原值。 */
function withRtc(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'RTCPeerConnection');
  const saved = globalThis.RTCPeerConnection;
  if (value === undefined) delete globalThis.RTCPeerConnection;
  else globalThis.RTCPeerConnection = value;
  try {
    return fn();
  } finally {
    if (had) globalThis.RTCPeerConnection = saved;
    else delete globalThis.RTCPeerConnection;
  }
}

test('shouldWarmRtc: 默认（浏览器/桌面 Electron）需要预热', () => {
  // 默认分支走环境探测，Node 里没有 RTCPeerConnection，先装个假类。
  withRtc(class FakePc { close() {} }, () => {
    assert.equal(shouldWarmRtc(), true);
    assert.equal(shouldWarmRtc({}), true);
    assert.equal(shouldWarmRtc({ hasShell: false, isTauri: false, hasRtc: true }), true);
  });
});

test('shouldWarmRtc: 安卓壳 / 旧 Tauri / 无 RTCPeerConnection / forceMse 一律跳过', () => {
  assert.equal(shouldWarmRtc({ hasShell: true }), false);
  assert.equal(shouldWarmRtc({ isTauri: true }), false);
  assert.equal(shouldWarmRtc({ hasRtc: false }), false);
  // 实验开关 forceMse：播放器走 'mse,mjpeg' 不建 PC，不要白预热
  assert.equal(shouldWarmRtc({ forceMse: true }), false);
  assert.equal(shouldWarmRtc({ forceMse: true, hasShell: false, isTauri: false, hasRtc: true }), false);
  assert.equal(shouldWarmRtc({ forceMse: false, hasRtc: true }), true);
  // 组合：任一条件命中即不预热
  assert.equal(shouldWarmRtc({ hasShell: true, isTauri: true, hasRtc: true }), false);
  assert.equal(shouldWarmRtc({ hasShell: false, isTauri: true, hasRtc: false }), false);
  assert.equal(shouldWarmRtc({ hasShell: false, isTauri: false, forceMse: false, hasRtc: true }), true);
});

test('shouldWarmRtc: 缺省 hasRtc 走环境探测', () => {
  withRtc(undefined, () => {
    assert.equal(shouldWarmRtc(), false);
  });
  withRtc(class FakePc {}, () => {
    assert.equal(shouldWarmRtc(), true);
  });
});

test('warmWebRtc: 用与播放器一致的配置构造 pc 并立即 close', () => {
  const calls = { ctor: [], closed: 0 };
  class FakePc {
    constructor(config) { calls.ctor.push(config); }
    close() { calls.closed += 1; }
  }
  withRtc(FakePc, () => {
    assert.equal(warmWebRtc(), true);
  });
  assert.equal(calls.ctor.length, 1);
  assert.equal(calls.ctor[0].bundlePolicy, 'max-bundle');
  assert.deepEqual(calls.ctor[0].iceServers, []);
  assert.equal(calls.ctor[0].sdpSemantics, 'unified-plan');
  assert.equal(calls.closed, 1);
});

test('warmWebRtc: 透传自定义配置', () => {
  const calls = [];
  class FakePc {
    constructor(config) { calls.push(config); }
    close() {}
  }
  const custom = { bundlePolicy: 'balanced', iceServers: [{ urls: 'stun:x' }], sdpSemantics: 'unified-plan' };
  withRtc(FakePc, () => {
    assert.equal(warmWebRtc(custom), true);
  });
  assert.deepEqual(calls, [custom]);
});

test('warmWebRtc: 构造函数抛错时返回 false 且不抛出', () => {
  class BoomPc {
    constructor() { throw new Error('webrtc pipeline unavailable'); }
  }
  withRtc(BoomPc, () => {
    assert.doesNotThrow(() => warmWebRtc());
    assert.equal(warmWebRtc(), false);
  });
});

test('warmWebRtc: close() 抛错不影响「预热成功」的判定', () => {
  class BadClosePc {
    close() { throw new Error('close failed'); }
  }
  withRtc(BadClosePc, () => {
    assert.doesNotThrow(() => warmWebRtc());
    assert.equal(warmWebRtc(), true);
  });
});

test('warmWebRtc: 环境没有 RTCPeerConnection 时返回 false', () => {
  withRtc(undefined, () => {
    assert.equal(warmWebRtc(), false);
  });
});

test('warmWebRtc: 不访问 DOM / window', () => {
  // 任何 DOM 访问都会在 Node 里抛 ReferenceError；这里连 window 都不存在。
  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');
  class FakePc { close() {} }
  withRtc(FakePc, () => {
    assert.doesNotThrow(() => warmWebRtc());
    assert.equal(warmWebRtc(), true);
  });
});
