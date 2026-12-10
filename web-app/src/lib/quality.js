// Quality/subtype mapping — ported verbatim from legacy app.js.
// Different camera models map HD/SD to different xiaomi subtype numbers.
import { putStream, transcodeSrc } from './transcode.js';

export const QUALITY_BY_MODEL = {
  'chuangmi.camera.039c01': { hd: 3, sd: 1 },
  // 029a02: st0/st1 are 640x360 center-crop (view shifts unpredictably);
  // only st2 is the full 2304x1296 view, so both HD and SD use st2.
  'chuangmi.camera.029a02': { hd: 2, sd: 2 },
  'chuangmi.camera.061a01': { hd: 3, sd: 1 },
  _default: { hd: 2, sd: 1 },
};

/**
 * Dual-lens firmware exposes a *different* quality table on the fixed lens.
 * Verified on mxiang.camera.c500ch (issue #2): the fixed lens accepts 1 = SD
 * and 3 = HD/2K, while subtype=2 is rejected outright — the firmware drops the
 * cs2 command channel (`miss: read media: cs2: EOF`). The primary lens keeps
 * the normal table (1 = SD, 2 = HD), so a single per-model map is not enough.
 *
 * Only add models here after a real device confirms the mapping. `c500os` is
 * listed on the assumption that it shares c500ch firmware — it has NOT been
 * verified on hardware; see docs/design/camdeck-port/04-dual-lens.md.
 */
export const FIXED_LENS_QUALITY_BY_MODEL = {
  'mxiang.camera.c500ch': { hd: 3, sd: 1 },
  // UNVERIFIED: assumed to share the c500ch firmware table.
  'mxiang.camera.c500os': { hd: 3, sd: 1 },
};

/**
 * Models where go2rtc itself defaults the primary lens to HD=3 rather than 2
 * (`pkg/xiaomi/miss/client.go::StartMedia`). The fixed lens inherits the same
 * firmware family, so writing the front-end `_default` (2) here would send a
 * tier the engine deliberately avoids ("Some models have low quality in
 * quality 2"). Mirrors the engine list rather than inventing a new one.
 *
 * UNVERIFIED for the fixed lens: the engine list describes the PRIMARY lens;
 * no hardware test has confirmed these models' second lens accepts 3. Kept
 * because sending 2 (the branch's default) is the value the engine itself
 * documents as degraded. Tracked in the release's real-device checklist.
 *
 * Only the fixed lens consults this — the primary keeps the legacy table so
 * existing users' quality selection is unchanged.
 */
export const ENGINE_HD3_MODELS = new Set([
  'chuangmi.camera.046c04', // ModelC200
  'chuangmi.camera.72ac1',  // ModelC300
  'xiaomi.camera.c01a01',   // ModelC300v2
]);

function normalizeModel(model) {
  return String(model || '').trim().toLowerCase();
}

/**
 * Quality table for one lens of a camera.
 * `lensRole === 'fixed'` switches to the fixed-lens table when the model has
 * a verified entry; every other case keeps the legacy per-model behaviour.
 */
export function qualityMap(model, lensRole = '') {
  const key = normalizeModel(model);
  if (lensRole === 'fixed' && Object.prototype.hasOwnProperty.call(FIXED_LENS_QUALITY_BY_MODEL, key)) {
    return FIXED_LENS_QUALITY_BY_MODEL[key];
  }
  if (Object.prototype.hasOwnProperty.call(QUALITY_BY_MODEL, key)) {
    return QUALITY_BY_MODEL[key];
  }
  // Unverified dual-lens models: do not hand the fixed lens the front-end
  // default (HD=2) when the engine itself would pick 3 for this model family.
  if (lensRole === 'fixed' && ENGINE_HD3_MODELS.has(key)) {
    return { hd: 3, sd: 1 };
  }
  return QUALITY_BY_MODEL._default;
}

/** Resolve the subtype number for a quality tier on one lens. */
export function subtypeFor(q, model, lensRole = '') {
  const map = qualityMap(model, lensRole);
  return map[q] ?? map.hd;
}

/** Return the same source URL with the subtype for a quality tier. */
export function withSubtype(src, q, model, lensRole = '') {
  const subtype = subtypeFor(q, model, lensRole);
  const u = new URL(src);
  u.searchParams.set('subtype', String(subtype));
  return u.toString();
}

/** Apply a quality tier to a stream via go2rtc PUT /api/streams. */
export async function applyQuality(name, q, model, src, transcode = false, full = false, lensRole = '') {
  if (!src) throw new Error('missing stream url');
  const subtype = subtypeFor(q, model, lensRole);
  const next = withSubtype(src, q, model, lensRole);
  await putStream(name, transcode ? [next, transcodeSrc(name, full)] : [next]);
  return { src: next, subtype };
}

/**
 * Resolve which quality tier a stream is currently on, for cases where a
 * second lens must be derived from an existing source URL. An explicit saved
 * tier wins; otherwise invert the model's subtype table; a source without a
 * subtype is HD, matching go2rtc's default in `StartMedia`.
 */
export function tierFor(src, savedQuality, model, lensRole = '') {
  if (savedQuality === 'hd' || savedQuality === 'sd') return savedQuality;
  const map = qualityMap(model, lensRole);
  let sub = '';
  try {
    sub = new URL(src).searchParams.get('subtype') || '';
  } catch { /* malformed url: fall through to the default tier */ }
  if (sub && sub === String(map.sd) && sub !== String(map.hd)) return 'sd';
  return 'hd';
}
