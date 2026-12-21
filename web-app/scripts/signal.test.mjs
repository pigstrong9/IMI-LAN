import test from 'node:test';
import assert from 'node:assert/strict';

// signal.js is pure (no browser globals) — import directly.
const { signalTip } = await import('../src/lib/signal.js');

test('码率提示不再用「链路质量」措辞（issue #16）', () => {
  const tip = signalTip(1, '10.10.10.20', 0.21);
  assert.equal(tip, '实时码率 0.21 Mbps · IP 10.10.10.20');
  assert.doesNotMatch(tip, /链路质量/);
});

test('没有码率样本时显示占位，不伪造等级', () => {
  assert.equal(signalTip(0, '192.168.2.172', null), '实时码率 — · IP 192.168.2.172');
  assert.equal(signalTip(0, '', null), '实时码率 —');
});

test('码率保留两位小数', () => {
  assert.equal(signalTip(5, '', 1.23456), '实时码率 1.23 Mbps');
});
