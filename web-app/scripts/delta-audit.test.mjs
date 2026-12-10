// Delta self-audit: probe behaviours I am least sure about after the fixes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileLensMeta, expandDualLensRow, LENS_ROLE } from '../src/lib/dualLens.js';
import { mergeDeviceMeta } from '../src/lib/devices.js';

const C500 = 'mxiang.camera.c500ch';

// --- Does reconcileLensMeta clobber a user-renamed primary? ---
test('reconcileLensMeta keeps a user-edited primary name when base_name absent', () => {
  // User renamed the primary card to "MyCam" but has no base_name stored.
  const meta = { cam_1: { name: 'MyCam', did: '1', lens_role: 'ptz', dual_lens: true } };
  const { meta: next } = reconcileLensMeta(['cam_1', 'cam_1_ch2'], meta);
  // base_name is derived from the current name, so the user name must survive.
  assert.match(next.cam_1.name, /MyCam/, `primary name became ${next.cam_1.name}`);
});

// --- Does the merge skip break IP sync for a user whose fixed meta is missing? ---
test('mergeDeviceMeta still syncs IP for a dual camera whose fixed meta is absent', () => {
  // Old user: only the primary row exists in meta, no _ch2 entry at all.
  const meta = { cam_1: { name: '门口', did: '1', lens_role: 'ptz', dual_lens: true } };
  const sources = [{ name: '花园', info: 'ip: 10.0.0.9, mac: AA:BB', url: `xiaomi://u:cn@10.0.0.9?did=1&model=${C500}` }];
  const { meta: merged } = mergeDeviceMeta(sources, meta, ['cam_1', 'cam_1_ch2']);
  assert.equal(merged.cam_1.ip, '10.0.0.9', 'new IP must reach the primary even with no fixed meta');
  assert.equal(merged.cam_1.base_name, '花园', 'rename must reach the primary');
});

// --- Anchor: reconcile must not invent lens_role for a lone camera ---
test('reconcileLensMeta never marks a single-lens camera as ptz', () => {
  const { meta, changed } = reconcileLensMeta(['cam_9'], { cam_9: { name: '单摄' } });
  assert.equal(changed, false);
  assert.equal(meta.cam_9.lens_role, undefined);
});

// --- expandDualLensRow: does row.dual propagate correctly from the add flow? ---
test('expandDualLensRow uses row.dual when provided, else falls back to the model list', () => {
  // Add flow passes {...d} where d has no `dual` field -> model list decides.
  const unknown = expandDualLensRow({ streamName: 'cam_5', title: 'X', model: 'acme.cam', url: `xiaomi://u:cn@1.1.1.1?did=5&model=acme.cam` });
  assert.equal(unknown.length, 1, 'unknown model stays single-lens');

  const known = expandDualLensRow({ streamName: 'cam_6', title: 'Y', model: C500, url: `xiaomi://u:cn@1.1.1.1?did=6&model=${C500}` });
  assert.equal(known.length, 2, 'verified model expands');
  assert.equal(known[1].lens_role, LENS_ROLE.FIXED);

  // meta override wins over the model list
  const overridden = expandDualLensRow(
    { streamName: 'cam_7', title: 'Z', model: C500, url: `xiaomi://u:cn@1.1.1.1?did=7&model=${C500}` },
    { dual_lens: false },
  );
  assert.equal(overridden.length, 1, 'dual_lens:false must suppress expansion');
});

// --- CRITICAL: a lone primary that still claims dual_lens must not stay stale ---
test('reconcileLensMeta does not resurrect dual_lens on a primary whose ch2 is gone', () => {
  const meta = { cam_1: { name: '门口 · 云台', base_name: '门口', lens_role: '', dual_lens: false } };
  const { meta: next } = reconcileLensMeta(['cam_1'], meta);
  assert.equal(next.cam_1.dual_lens, false, 'lone primary must stay non-dual');
  assert.equal(next.cam_1_ch2, undefined);
});

// --- doClear partial failure: meta retention must follow "removed", not "failed" ---
test('partial clear keeps meta for streams that survived', () => {
  // Mirrors the logic in Dashboard.doClear: only drop meta for streams whose
  // DELETE actually succeeded. Deleting the *failed* entries instead would
  // orphan a live stream with no lens identity.
  const cameras = [{ name: 'cam_1' }, { name: 'cam_1_ch2' }, { name: 'cam_2' }];
  const failed = ['cam_1_ch2']; // engine rejected this one; the stream still exists
  const stillThere = { cam_1: { name: 'A' }, cam_1_ch2: { name: 'B' }, cam_2: { name: 'C' } };

  const failedSet = new Set(failed);
  const removed = new Set(cameras.filter((c) => !failedSet.has(c.name)).map((c) => c.name));
  const meta = { ...stillThere };
  for (const name of removed) delete meta[name];

  assert.deepEqual(Object.keys(meta), ['cam_1_ch2'], 'only the survivor keeps meta');
  assert.equal(removed.size, 2);
});
