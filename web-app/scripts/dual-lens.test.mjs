import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDualLensModel, isKnownDualLensModel, isDoorbellModel, secondaryStreamName, withChannel,
  expandDualLensRow, stripLensSuffix, lensDisplayName, syncDualLensMeta,
} from '../src/lib/dualLens.js';

test('verified models are dual lens, case and spaces ignored', () => {
  assert.equal(isDualLensModel('isa.camera.hlmax'), true);
  assert.equal(isDualLensModel('  ISA.CAMERA.HLMAX '), true);
  assert.equal(isDualLensModel('chuangmi.camera.068ac1'), true);
  assert.equal(isDualLensModel('xiaovv.camera.xvvc10'), true);
});

test('unknown models stay single lens (no string fallback)', () => {
  assert.equal(isDualLensModel('Chuangmi.Camera.029A02'), false);
  assert.equal(isDualLensModel('xiaomi.camera.c500dual'), false);
  assert.equal(isDualLensModel(''), false);
  assert.equal(isDualLensModel(null), false);
});

test('doorbells are never dual lens, even with an explicit override', () => {
  assert.equal(isDualLensModel('madv.cateye.dlc5jz'), false);
  assert.equal(isDualLensModel('foo.doorbell.x'), false);
  assert.equal(isDualLensModel('madv.cateye.dlc5jz', { dual_lens: true }), false);
  assert.equal(isDualLensModel('foo.doorbell.x', { dual_lens: true }), false);
  assert.equal(isDoorbellModel('madv.cateye.dlc5jz'), true);
});

test('explicit meta overrides the verified list in both directions', () => {
  assert.equal(isDualLensModel('isa.camera.hlmax', { dual_lens: false }), false);
  assert.equal(isDualLensModel('unknown.model', { dual_lens: true }), true);
  assert.equal(isDualLensModel('unknown.model', { dual_lens: 'true' }), false);
  assert.equal(isDualLensModel('unknown.model'), false);
});

test('known-model check ignores the dual_lens override', () => {
  assert.equal(isKnownDualLensModel('isa.camera.hlmax'), true);
  assert.equal(isKnownDualLensModel('unknown.model'), false);
  assert.equal(isKnownDualLensModel('madv.cateye.dlc5jz'), false);
});

test('display names never accumulate suffixes', () => {
  assert.equal(stripLensSuffix('门口 · 云台'), '门口');
  assert.equal(stripLensSuffix('门口 · 固定镜头'), '门口');
  assert.equal(stripLensSuffix('门口'), '门口');
  assert.equal(lensDisplayName('门口 · 云台', 'ptz'), '门口 · 云台');
  assert.equal(lensDisplayName('门口 · 固定镜头', 'ptz'), '门口 · 云台');
  assert.equal(lensDisplayName('门口', 'fixed'), '门口 · 固定镜头');
  assert.equal(lensDisplayName('', 'fixed'), '固定镜头');
});

test('secondary stream naming and channel are idempotent', () => {
  assert.equal(secondaryStreamName('cam_1'), 'cam_1_ch2');
  assert.equal(secondaryStreamName('cam_1_ch2'), 'cam_1_ch2');
  assert.equal(secondaryStreamName(''), '');
  const once = withChannel('xiaomi://u:cn@1.2.3.4?did=1&model=x', '2');
  const twice = withChannel(once, '2');
  assert.equal((twice.match(/channel=2/g) || []).length, 1);
  const params = new URL(twice).searchParams;
  assert.equal(params.get('did'), '1');
  assert.equal(params.get('model'), 'x');
});

test('expand returns primary + fixed lens with stable fields', () => {
  const rows = expandDualLensRow({
    streamName: 'cam_1', title: '门口', model: 'isa.camera.hlmax',
    did: '1', url: 'xiaomi://u:cn@1.2.3.4?did=1&model=isa.camera.hlmax',
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].lens_role, 'ptz');
  assert.equal(rows[0].name, '门口 · 云台');
  assert.equal(rows[0].channel, '');
  assert.equal(rows[1].streamName, 'cam_1_ch2');
  assert.equal(rows[1].lens_role, 'fixed');
  assert.equal(rows[1].name, '门口 · 固定镜头');
  assert.equal(rows[1].channel, '2');
  assert.equal(rows[1].base_stream, 'cam_1');
  assert.equal(new URL(rows[1].url).searchParams.get('channel'), '2');
});

test('expand is idempotent for already expanded rows', () => {
  const rows = expandDualLensRow({
    streamName: 'cam_1', title: '门口 · 云台', baseName: '门口', model: 'isa.camera.hlmax',
    url: 'xiaomi://u:cn@1.2.3.4?did=1&channel=2',
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, '门口 · 云台');
  assert.equal(rows[1].streamName, 'cam_1_ch2');
  assert.equal((rows[1].url.match(/channel=2/g) || []).length, 1);
  const again = expandDualLensRow(rows[1]);
  assert.equal(again.length, 1, 'fixed lens rows are not expanded twice');
});

test('syncDualLensMeta follows primary names, rooms and identity', () => {
  const meta = {
    cam_1: { name: '门口 · 云台', base_name: '门口', room: 'yard', did: '1', model: 'm' },
    cam_1_ch2: { name: '旧名', base_name: '旧名', room: 'door', did: '1', base_stream: 'cam_1' },
  };
  const { changed, meta: next } = syncDualLensMeta(meta);
  assert.equal(changed, true);
  assert.equal(next.cam_1_ch2.name, '门口 · 固定镜头');
  assert.equal(next.cam_1_ch2.base_name, '门口');
  assert.equal(next.cam_1_ch2.room, 'yard');
  assert.equal(next.cam_1.name, '门口 · 云台', 'primary untouched');
});

test('syncDualLensMeta ignores orphan fixed lens meta', () => {
  const meta = { cam_9_ch2: { name: '旧名', base_stream: 'cam_9' } };
  const { changed, meta: next } = syncDualLensMeta(meta);
  assert.equal(changed, false);
  assert.deepEqual(next, meta);
});
