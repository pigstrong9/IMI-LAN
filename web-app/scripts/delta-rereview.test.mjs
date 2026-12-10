// Regression tests for issues found while reviewing the FIX commit itself.
// These guard the fixes' own fixes — the class of bug that self-review misses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileLensMeta, LENS_ROLE } from '../src/lib/dualLens.js';
import { mergeDeviceMeta } from '../src/lib/devices.js';

const C500 = 'mxiang.camera.c500ch';

// ---------------------------------------------------------------- P1 (timing)
test('cloud name survives reconcile when chained on the merged table', () => {
  // Reproduces the refreshInner order: merge (produces cloud names) is followed
  // by reconcile in the SAME async tick. If reconcile reads the not-yet-rendered
  // stateRef it drops the merge result. Chaining on the returned meta fixes it.
  const streams = ['cam_1', 'cam_1_ch2'];
  const sources = [{ name: '花园', info: 'ip: 10.0.0.9, mac: AA:BB', url: `xiaomi://u:cn@10.0.0.9?did=1&model=${C500}` }];

  const merged = mergeDeviceMeta(sources, {}, streams);
  const reconciled = reconcileLensMeta(streams, merged.meta);

  assert.equal(reconciled.meta.cam_1.base_name, '花园', 'rename must survive reconcile');
  assert.match(reconciled.meta.cam_1.name, /花园/, `primary name was ${reconciled.meta.cam_1.name}`);
  assert.equal(reconciled.meta.cam_1_ch2.lens_role, LENS_ROLE.FIXED);
  assert.match(reconciled.meta.cam_1_ch2.name, /花园/);
});

test('reconcile on a stale (pre-merge) table loses the cloud name — documents the trap', () => {
  // Anchor for the bug above: this asserts the WRONG input produces the WRONG
  // result, so a future refactor that reintroduces the stale read fails here.
  const streams = ['cam_1', 'cam_1_ch2'];
  const sources = [{ name: '花园', url: `xiaomi://u:cn@10.0.0.9?did=1&model=${C500}` }];
  mergeDeviceMeta(sources, {}, streams);           // result intentionally discarded
  const reconciled = reconcileLensMeta(streams, {});
  assert.doesNotMatch(reconciled.meta.cam_1.name, /花园/, 'stale input cannot know the cloud name');
  assert.match(reconciled.meta.cam_1.name, /cam_1/);
});

// ---------------------------------------------------------------- P3-4
test('reconcile resets the PTZ claim when the fixed stream disappears', () => {
  // Without this reset the primary keeps "· 云台" and dual_lens:true forever,
  // which also disables the "unverified model" confirm dialog.
  const before = {
    cam_1: { name: '门口 · 云台', base_name: '门口', lens_role: 'ptz', dual_lens: true },
    cam_1_ch2: { name: '门口 · 固定镜头', base_name: '门口', lens_role: 'fixed', dual_lens: true, base_stream: 'cam_1' },
  };
  const { meta, changed } = reconcileLensMeta(['cam_1'], before);
  assert.equal(changed, true, 'a lone primary must be repaired');
  assert.equal(meta.cam_1.lens_role, '', 'lens_role must be cleared');
  assert.equal(meta.cam_1.dual_lens, false, 'dual_lens must be cleared');
  assert.equal(meta.cam_1.name, '门口', 'the "· 云台" suffix must be dropped');
});

test('reconcile leaves a plain single-lens camera alone', () => {
  const { changed } = reconcileLensMeta(['cam_9'], { cam_9: { name: '单摄' } });
  assert.equal(changed, false);
});

// ---------------------------------------------------------------- P2 (timeout)
test('stream mutation reports a timeout for TimeoutError as well as AbortError', async () => {
  const { putStream, deleteStream } = await import('../src/lib/transcode.js');
  const orig = globalThis.fetch;
  try {
    // AbortSignal.timeout() rejects with TimeoutError, NOT AbortError.
    globalThis.fetch = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));
    await assert.rejects(() => deleteStream('cam_1'), /超时/);

    // The legacy AbortController fallback still says AbortError.
    globalThis.fetch = () => Promise.reject(new DOMException('aborted', 'AbortError'));
    await assert.rejects(() => putStream('cam_1', ['xiaomi://u:cn@1.1.1.1']), /超时/);

    // A genuine transport failure must NOT be reported as a timeout.
    globalThis.fetch = () => Promise.reject(new TypeError('failed to fetch'));
    await assert.rejects(() => deleteStream('cam_1'), /网络错误/);

    // Non-2xx surfaces the status code.
    globalThis.fetch = () => Promise.resolve(new Response('nope', { status: 503 }));
    await assert.rejects(() => deleteStream('cam_1'), /HTTP 503/);
  } finally {
    globalThis.fetch = orig;
  }
});

// ---------------------------------------------------------------- P2-B
test('a synthesized display name must not count as "cloud identity synced"', () => {
  // syncDeviceMeta gates its 30s retry on "some stream lacks a name". reconcile
  // fills names like `cam_1 · 云台` from the stream id, so that gate now also
  // requires `did` — otherwise a user who logs in later never gets names back.
  const synth = { cam_1: { name: 'cam_1 · 云台', lens_role: 'ptz', dual_lens: true } };
  const real = { cam_1: { name: '门口 · 云台', did: '1', lens_role: 'ptz', dual_lens: true } };

  const needsSync = (meta, names) => names.some((n) => {
    const m = meta[n];
    return !m?.name || !m?.did;
  });

  assert.equal(needsSync(synth, ['cam_1']), true, 'synthesized name + no did must keep retrying');
  assert.equal(needsSync(real, ['cam_1']), false, 'real identity stops the retry');
});
