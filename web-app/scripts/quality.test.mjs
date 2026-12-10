import test from 'node:test';
import assert from 'node:assert/strict';
import {
  qualityMap, subtypeFor, withSubtype, tierFor, FIXED_LENS_QUALITY_BY_MODEL,
} from '../src/lib/quality.js';

const C500 = 'mxiang.camera.c500ch';

test('primary lens keeps the legacy per-model subtype table', () => {
  assert.deepEqual(qualityMap(C500), { hd: 2, sd: 1 });
  assert.equal(subtypeFor('hd', C500), 2);
  assert.equal(subtypeFor('sd', C500), 1);
  assert.equal(subtypeFor('hd', 'chuangmi.camera.039c01'), 3);
  assert.equal(subtypeFor('hd', 'unknown.model'), 2, 'unknown models fall back to _default');
});

test('fixed lens uses its own verified table (c500ch HD = 3, 2 is rejected)', () => {
  assert.deepEqual(qualityMap(C500, 'fixed'), FIXED_LENS_QUALITY_BY_MODEL[C500]);
  assert.equal(subtypeFor('hd', C500, 'fixed'), 3);
  assert.equal(subtypeFor('sd', C500, 'fixed'), 1);
  // Regression guard for issue #2: the fixed lens must never be sent subtype=2.
  assert.notEqual(subtypeFor('hd', C500, 'fixed'), 2);
  assert.notEqual(subtypeFor('sd', C500, 'fixed'), 2);
});

test('fixed lens without a verified entry falls back to the primary table', () => {
  assert.deepEqual(qualityMap('unknown.model', 'fixed'), qualityMap('unknown.model'));
  assert.equal(subtypeFor('hd', 'unknown.model', 'fixed'), 2);
  assert.equal(qualityMap(C500, 'ptz').hd, 2, 'explicit ptz role keeps the primary table');
});

test('model matching is case and whitespace insensitive', () => {
  assert.equal(subtypeFor('hd', '  MXIANG.Camera.C500CH ', 'fixed'), 3);
  assert.equal(subtypeFor('hd', 'Mxiang.Camera.C500CH'), 2);
});

test('withSubtype sets exactly one subtype and preserves other params', () => {
  const src = `xiaomi://u:cn@192.0.2.9?did=2270&model=${C500}&channel=2`;
  const out = new URL(withSubtype(src, 'hd', C500, 'fixed'));
  assert.equal(out.searchParams.get('subtype'), '3');
  assert.equal(out.searchParams.get('channel'), '2');
  assert.equal(out.searchParams.get('did'), '2270');
  assert.equal((out.search.match(/subtype=/g) || []).length, 1);
});

test('tierFor prefers the saved tier, then inverts the lens table', () => {
  const base = `xiaomi://u:cn@192.0.2.9?did=2270&model=${C500}`;
  assert.equal(tierFor(base, 'sd', C500, 'fixed'), 'sd');
  assert.equal(tierFor(base, 'hd', C500, 'fixed'), 'hd');
  // No saved tier: subtype 1 is SD on the fixed lens, 3 is HD.
  assert.equal(tierFor(`${base}&subtype=1`, '', C500, 'fixed'), 'sd');
  assert.equal(tierFor(`${base}&subtype=3`, '', C500, 'fixed'), 'hd');
  // A source without a subtype is HD, matching go2rtc's StartMedia default.
  assert.equal(tierFor(base, '', C500, 'fixed'), 'hd');
  // 029a02 maps both tiers to 2, so subtype=2 must not be read as SD.
  assert.equal(tierFor('xiaomi://u:cn@h?subtype=2', '', 'chuangmi.camera.029a02'), 'hd');
});
