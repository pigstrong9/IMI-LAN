// 播放器补丁回归测试：video-rtc.js 的 dispose / 去 STUN / WebRTC 失败重连。
// 这些补丁不在 Vite 打包图内（public/ 原样拷贝），升级 go2rtc 重新套补丁时
// 只能靠本测试拦住回归（CI 的 verify job 会跑 npm test）。
import test from 'node:test';
import assert from 'node:assert/strict';

class FakeTarget {
  constructor() { this._l = new Map(); }
  addEventListener(t, f) { if (!this._l.has(t)) this._l.set(t, new Set()); this._l.get(t).add(f); }
  removeEventListener(t, f) { this._l.get(t)?.delete(f); }
  dispatchEvent() {}
}

class FakeElement extends FakeTarget {
  constructor() {
    super();
    this.children = [];
    this.style = {};
    this.isConnected = false;
  }
  appendChild(c) { this.children.push(c); return c; }
  remove() { this.isConnected = false; }
  querySelector() { return null; }
  insertBefore() {}
}

const doc = new FakeTarget();
doc.hidden = false;
doc.createElement = () => {
  const video = new FakeElement();
  video.pause = () => {};
  video.play = () => Promise.resolve();
  video.load = () => {};
  video.removeAttribute = () => {};
  return video;
};

globalThis.HTMLElement = FakeElement;
globalThis.document = doc;
globalThis.window = { navigator: { userAgent: 'node' } };
globalThis.WebSocket = { CLOSED: 3, CONNECTING: 0, OPEN: 1 };
globalThis.RTCPeerConnection = class extends FakeTarget {
  constructor() { super(); this.connectionState = 'new'; this.remoteDescription = { sdp: '' }; }
  addTransceiver() {}
  async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
  async setLocalDescription() {}
  addIceCandidate() { return Promise.resolve(); }
  close() { this.closed = true; }
  getTransceivers() { return []; }
  getSenders() { return []; }
};

const { VideoRTC } = await import('../public/video-rtc.js');

test('去 STUN：pcConfig.iceServers 为空且不依赖外网', () => {
  const el = new VideoRTC();
  assert.deepEqual(el.pcConfig.iceServers, []);
});

test('onconnect 在 pc/ws 均被占用时不重复建连', () => {
  const el = new VideoRTC();
  el.isConnected = true;
  el.wsURL = 'ws://127.0.0.1/api/ws?src=a';
  el.ws = { close() {} };
  assert.equal(el.onconnect(), false, 'ws 非空时不得再建连');
  el.ws = null;
  el.pc = { close() {} };
  assert.equal(el.onconnect(), false, 'pc 非空时不得再建连');
});

test('dispose 摘掉 visibilitychange 监听与 IntersectionObserver，且幂等', () => {
  const el = new VideoRTC();
  let added = 0;
  let removed = 0;
  const origAdd = doc.addEventListener.bind(doc);
  const origRemove = doc.removeEventListener.bind(doc);
  doc.addEventListener = (t, f) => { if (t === 'visibilitychange') added += 1; };
  doc.removeEventListener = (t, f) => { if (t === 'visibilitychange') removed += 1; };
  try {
    el.oninit();
    assert.equal(added, 1);
    el.dispose();
    assert.equal(removed, 1);
    el.dispose();
    assert.equal(removed, 1);
  } finally {
    doc.addEventListener = origAdd;
    doc.removeEventListener = origRemove;
  }
});

test('WebRTC failed 会把 pc 与 ws 一并清掉并排程重连（纯音频桥不再永久静默）', async () => {
  const el = new VideoRTC();
  el.isConnected = true;
  el.wsURL = 'ws://127.0.0.1/api/ws?src=cam_1';
  el.media = 'audio';
  let wsClosed = false;
  let reconnected = 0;
  el.ws = { close() { wsClosed = true; }, send() {} };
  el.onmessage = {}; // 真实流程里由 onopen 初始化

  el.onwebrtc();
  const pc = el.pc;
  assert.ok(pc, 'onwebrtc 应创建 pc');

  // 触发 connectionstatechange = failed
  const handlers = pc._l.get('connectionstatechange') || new Set();
  pc.connectionState = 'failed';
  handlers.forEach((fn) => fn());

  assert.equal(el.pc, null, 'pc 应被清空');
  assert.equal(el.ws, null, 'ws 应被清空（否则 onconnect 被挡死）');
  assert.equal(wsClosed, true, '旧 ws 应被关闭');
  assert.notEqual(el.reconnectTID, 0, '应排程重连');

  // 重连回调走 onconnect()，ws/pc 均为空即允许重新建连
  clearTimeout(el.reconnectTID);
  el.reconnectTID = 0;
  el.onconnect = () => { reconnected += 1; return true; };
  el._rtcFailed(pc); // 旧 pc 的迟到事件应被忽略（this.pc 已是 null）
  assert.equal(reconnected, 0);
});

test('offer 被服务端拒绝（error 消息）也走统一失败清理', async () => {
  const el = new VideoRTC();
  el.isConnected = true;
  el.wsURL = 'ws://127.0.0.1/api/ws?src=cam_1';
  el.media = 'audio';
  el.ws = { close() {}, send() {} };
  el.onmessage = {};
  el.onwebrtc();
  const pc = el.pc;
  el.onmessage.webrtc({ type: 'error', value: 'error: webrtc/offer rejected' });
  assert.equal(el.pc, null);
  assert.equal(el.ws, null);
  if (el.reconnectTID) clearTimeout(el.reconnectTID);
});
