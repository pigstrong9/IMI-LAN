// Quality/subtype mapping — ported verbatim from legacy app.js.
// Different camera models map HD/SD to different xiaomi subtype numbers.
export const QUALITY_BY_MODEL = {
  'chuangmi.camera.039c01': { hd: 3, sd: 1 },
  // 029a02: st0/st1 are 640x360 center-crop (view shifts unpredictably);
  // only st2 is the full 2304x1296 view, so both HD and SD use st2.
  'chuangmi.camera.029a02': { hd: 2, sd: 2 },
  'chuangmi.camera.061a01': { hd: 3, sd: 1 },
  _default: { hd: 2, sd: 1 },
};

export function qualityMap(model) {
  return Object.prototype.hasOwnProperty.call(QUALITY_BY_MODEL, model)
    ? QUALITY_BY_MODEL[model]
    : QUALITY_BY_MODEL._default;
}

/** Return the same source URL with the subtype for a quality tier. */
export function withSubtype(src, q, model) {
  const map = qualityMap(model);
  const subtype = map[q] ?? map.hd;
  const u = new URL(src);
  u.searchParams.set('subtype', String(subtype));
  return u.toString();
}

/** Apply a quality tier to a stream via go2rtc PUT /api/streams. */
export async function applyQuality(name, q, model, src, meta) {
  if (!src) throw new Error('missing stream url');
  const subtype = qualityMap(model)[q] ?? qualityMap(model).hd;
  const u = new URL(src);
  u.searchParams.set('subtype', String(subtype));
  const next = u.toString();
  const res = await fetch(`/api/streams?name=${encodeURIComponent(name)}&src=${encodeURIComponent(next)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { src: next, subtype };
}

/** Detect the model from a producer URL (xiaomi://...?model=xxx). */
export function modelFromUrl(url) {
  try {
    const u = new URL(url);
    return u.searchParams.get('model') || '';
  } catch { return ''; }
}
