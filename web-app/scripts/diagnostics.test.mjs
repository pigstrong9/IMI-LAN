import test from 'node:test';
import assert from 'node:assert/strict';

// diagnostics.js imports browser-only modules at load time. Stub the few
// globals they touch so the pure classification logic can be unit-tested in
// Node without a browser.
globalThis.location = { search: '', hostname: '127.0.0.1', protocol: 'http:' };
globalThis.window = {
  IMIAndroid: null, IMIShell: null, IMIWin: null,
  innerWidth: 1440, innerHeight: 900,
};
globalThis.screen = { width: 1440, height: 900 };
globalThis.localStorage = {
  _data: new Map(),
  getItem(k) { return this._data.has(k) ? this._data.get(k) : null; },
  setItem(k, v) { this._data.set(k, String(v)); },
  removeItem(k) { this._data.delete(k); },
};

const { explainStreamError, isAuthExpired, AUTH_EXPIRED_CODE } =
  await import('../src/lib/diagnostics.js');

test('中文授权过期文本归类为 E-203 且标记为需重新扫码', () => {
  const raw = 'mse: streams: xiaomi: 登录已失效（厂商要求二次验证），请重新扫码 检查网络，exec/...';
  const info = explainStreamError(raw);
  assert.equal(info.code, AUTH_EXPIRED_CODE, '不应坠入 E-200 兜底');
  assert.equal(isAuthExpired(info), true);
  assert.match(info.steps.join(' '), /重新扫码/);
});

test('英文 401 文本仍归类为 E-203', () => {
  const info = explainStreamError('xiaomi: HTTP 401 unauthorized');
  assert.equal(info.code, AUTH_EXPIRED_CODE);
  assert.equal(isAuthExpired(info), true);
});

test('普通播放错误归类为 E-200，不触发扫码', () => {
  const info = explainStreamError('unrecognized player failure');
  assert.equal(info.code, 'E-200');
  assert.equal(isAuthExpired(info), false);
});

test('超时仍是 E-201，不误判为凭据失效', () => {
  const info = explainStreamError('i/o timeout');
  assert.equal(info.code, 'E-201');
  assert.equal(isAuthExpired(info), false);
});

test('设备 P2P 失效归类为 E-206，不坠入 E-200', () => {
  const raw = 'streams: xiaomi: no p2pid allocated, please reboot device';
  const info = explainStreamError(raw);
  assert.equal(info.code, 'E-206');
  assert.equal(isAuthExpired(info), false);
  assert.match(info.steps.join(' '), /断电|重新上电/);
});

test('浏览器解码失败归类为 E-204，并引导开启服务端转码', () => {
  const raw = 'MEDIA_ERR_DECODE codecs=hvc1.1.6.L153.B0, flac';
  const info = explainStreamError(raw);
  assert.equal(info.code, 'E-204');
  assert.equal(isAuthExpired(info), false);
  assert.match(info.steps.join(' '), /转码/);
});
