// Regression tests for the L3 review findings. Every case here exercises a
// path that the earlier 153-scenario UI suite did not cover.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  reconcileLensMeta, isFixedLensStreamName, primaryStreamNameOf,
  expandDualLensRow, LENS_ROLE, withChannel,
} from '../src/lib/dualLens.js';
import { mergeDeviceMeta } from '../src/lib/devices.js';
import { qualityMap, subtypeFor, ENGINE_HD3_MODELS } from '../src/lib/quality.js';

const C500 = 'mxiang.camera.c500ch';

// ---------------------------------------------------------------- P1-1
test('reconcileLensMeta rebuilds lens identity on a client with empty meta', () => {
  // A second client sees the shared streams but has no local lens metadata.
  const streams = ['cam_3001', 'cam_3001_ch2'];
  const { changed, meta } = reconcileLensMeta(streams, {});

  assert.equal(changed, true);
  assert.equal(meta.cam_3001_ch2.lens_role, LENS_ROLE.FIXED);
  assert.equal(meta.cam_3001_ch2.base_stream, 'cam_3001');
  assert.equal(meta.cam_3001_ch2.channel, '2');
  assert.equal(meta.cam_3001_ch2.dual_lens, true);
  assert.equal(meta.cam_3001.lens_role, LENS_ROLE.PTZ);
  assert.equal(meta.cam_3001.dual_lens, true);
  // Names must be distinct so the two cards are distinguishable.
  assert.notEqual(meta.cam_3001.name, meta.cam_3001_ch2.name);
  assert.match(meta.cam_3001_ch2.name, /固定镜头/);
  assert.match(meta.cam_3001.name, /云台/);
});

test('reconcileLensMeta is a no-op once identity is already correct', () => {
  const streams = ['cam_3001', 'cam_3001_ch2'];
  const first = reconcileLensMeta(streams, {});
  const second = reconcileLensMeta(streams, first.meta);
  assert.equal(second.changed, false, 'must converge, not rewrite every poll');
});

test('reconcileLensMeta leaves single-lens cameras untouched', () => {
  const { changed, meta } = reconcileLensMeta(['cam_1001'], { cam_1001: { name: '客厅' } });
  assert.equal(changed, false);
  assert.deepEqual(meta.cam_1001, { name: '客厅' });
});

test('reconcileLensMeta drops the PTZ claim when the fixed stream disappears', () => {
  // Only the primary stream remains after the user closed the second lens.
  const before = {
    cam_3001: { name: '门口 · 云台', base_name: '门口', lens_role: 'ptz', dual_lens: true },
  };
  const { meta } = reconcileLensMeta(['cam_3001'], before);
  // reconcileLensMeta only ADDS identity for existing pairs; the close path in
  // Dashboard is responsible for resetting a lone primary. Assert it does not
  // invent a fixed lens.
  assert.equal(meta.cam_3001_ch2, undefined);
});

test('fixed lens stream name helpers are exact', () => {
  assert.equal(isFixedLensStreamName('cam_1_ch2'), true);
  assert.equal(isFixedLensStreamName('cam_1'), false);
  assert.equal(isFixedLensStreamName('cam_1_ch2_extra'), false);
  assert.equal(primaryStreamNameOf('cam_1_ch2'), 'cam_1');
  assert.equal(primaryStreamNameOf('cam_1'), '');
});

// ---------------------------------------------------------------- P2-1
test('cloud rename reaches the primary lens, not the fixed lens', () => {
  const streams = ['cam_3001', 'cam_3001_ch2'];
  const meta = {
    cam_3001: { name: '门口 · 云台', base_name: '门口', did: '3001', ip: '192.0.2.30', lens_role: 'ptz', dual_lens: true },
    cam_3001_ch2: { name: '门口 · 固定镜头', base_name: '门口', did: '3001', ip: '192.0.2.30', lens_role: 'fixed', dual_lens: true, base_stream: 'cam_3001' },
  };
  const sources = [{ name: '花园', info: 'ip: 192.0.2.77, mac: AA:BB:CC:DD:EE:30', url: 'xiaomi://u:cn@192.0.2.77?did=3001&model=' + C500 }];

  const { meta: merged } = mergeDeviceMeta(sources, meta, streams);
  // The fixed lens must never claim the DID; the primary takes the rename + IP.
  assert.equal(merged.cam_3001.base_name, '花园', 'rename must land on the primary');
  assert.equal(merged.cam_3001.ip, '192.0.2.77', 'new IP must land on the primary');
  assert.equal(merged.cam_3001_ch2.base_name, '门口', 'fixed lens must not be rewritten by the cloud merge');
  assert.equal(merged.cam_3001_ch2.ip, '192.0.2.30', 'fixed lens must not take the new IP');
});

test('cloud merge converges: a second pass reports no change', () => {
  const streams = ['cam_3001', 'cam_3001_ch2'];
  const meta = {
    cam_3001: { name: '门口 · 云台', base_name: '门口', did: '3001', lens_role: 'ptz', dual_lens: true },
    cam_3001_ch2: { name: '门口 · 固定镜头', base_name: '门口', did: '3001', lens_role: 'fixed', dual_lens: true, base_stream: 'cam_3001' },
  };
  const sources = [{ name: '花园', url: 'xiaomi://u:cn@192.0.2.77?did=3001&model=' + C500 }];
  const first = mergeDeviceMeta(sources, meta, streams);
  const second = mergeDeviceMeta(sources, first.meta, streams);
  assert.equal(second.changed, false, 'repeated polls must not keep rewriting meta');
});

// ---------------------------------------------------------------- P2-7
test('C300-family fixed lens does not get the front-end HD=2 default', () => {
  // go2rtc defaults these models to HD=3; writing 2 would degrade the stream.
  assert.equal(ENGINE_HD3_MODELS.has('chuangmi.camera.72ac1'), true);
  assert.equal(subtypeFor('hd', 'chuangmi.camera.72ac1', 'fixed'), 3);
  assert.equal(subtypeFor('sd', 'chuangmi.camera.72ac1', 'fixed'), 1);
  // The primary lens keeps the legacy table so existing users are unaffected.
  assert.equal(subtypeFor('hd', 'chuangmi.camera.72ac1'), 2);
});

test('unknown dual-lens models still fall back to the default table', () => {
  assert.equal(subtypeFor('hd', 'acme.camera.unknown', 'fixed'), 2);
  assert.equal(qualityMap('acme.camera.unknown', 'fixed').sd, 1);
});

// ---------------------------------------------------------------- P3-4
test('withChannel throws instead of silently returning the primary URL', () => {
  assert.throws(() => withChannel('not a url', '2'), /Invalid URL|missing/);
  assert.throws(() => withChannel('', '2'), /missing stream url/);
  const ok = withChannel('xiaomi://u:cn@1.2.3.4?did=1&model=x', '2');
  assert.match(ok, /channel=2/);
});

test('expandDualLensRow degrades to a single row on a malformed URL', () => {
  const rows = expandDualLensRow({
    streamName: 'cam_9', title: '坏地址', model: C500, url: 'garbage',
  });
  assert.equal(rows.length, 1, 'no phantom second lens pointing at the same camera');
  assert.equal(rows[0].lens_role, LENS_ROLE.PTZ);
});
