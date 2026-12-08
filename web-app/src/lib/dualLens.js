// Dual-lens (dual-camera) helpers. A dual-lens device is exposed as two go2rtc
// streams: the primary PTZ lens (no channel) and a fixed second lens (channel=2).
// Keep these functions pure: no React state, storage or network access.

export const KNOWN_DUAL_LENS_MODELS = new Set([
  'isa.camera.hlmax',
  'isa.camera.500dh',
  'isa.camera.cw300d',
  'isa.camera.cw501d',
  'xiaomi.camera.cw501d',
  'xiaomi.camera.cw5014',
  'xiaomi.camera.cw701',
  'xiaomi.camera.hl4g',
  'xiaomi.camera.501dh',
  'xiaomi.camera.72ac1',
  'xiaomi.camera.082ac1',
  'xiaomi.camera.082ae2',
  'xiaomi.camera.odc302',
  'xiaomi.camera.odg301',
  'xiaomi.camera.bw701a',
  'xiaomi.camera.qp2c',
  'xiaomi.camera.4dc304',
  'chuangmi.camera.72ac1',
  'chuangmi.camera.072ae2',
  'chuangmi.camera.068ac1',
  'chuangmi.camera.111ae1',
  'chuangmi.camera.111ac1',
  'chuangmi.camera.075ae1',
  'mxiang.camera.c500ch',
  'mxiang.camera.c500os',
  'xiaovv.camera.xvvc10',
]);

export const LENS_ROLE = { PTZ: 'ptz', FIXED: 'fixed' };
export const PRIMARY_SUFFIX = ' · 云台';
export const FIXED_SUFFIX = ' · 固定镜头';

export function normalizeModel(model) {
  return String(model || '').trim().toLowerCase();
}

/** Doorbells / cat-eye cameras never expose a usable second lens. */
export function isDoorbellModel(model) {
  const m = normalizeModel(model);
  return !m || m.includes('.cateye.') || m.includes('doorbell');
}

/**
 * Whether a camera should be expanded into primary + fixed lens streams.
 * Precedence: empty/doorbell model -> meta override -> verified model list.
 * Unknown models stay single-lens; users can still enable the second lens
 * explicitly, which stores dual_lens:true in meta.
 */
export function isDualLensModel(model, meta = null) {
  const m = normalizeModel(model);
  if (!m || m.includes('.cateye.') || m.includes('doorbell')) return false;
  if (meta && typeof meta.dual_lens === 'boolean') return meta.dual_lens;
  return KNOWN_DUAL_LENS_MODELS.has(m);
}

/** Model-list membership only, ignoring a user's dual_lens override. */
export function isKnownDualLensModel(model) {
  const m = normalizeModel(model);
  if (!m || m.includes('.cateye.') || m.includes('doorbell')) return false;
  return KNOWN_DUAL_LENS_MODELS.has(m);
}

/** Remove a trailing lens suffix; idempotent for names without one. */
export function stripLensSuffix(name) {
  const s = String(name || '');
  if (s.endsWith(FIXED_SUFFIX)) return s.slice(0, -FIXED_SUFFIX.length);
  if (s.endsWith(PRIMARY_SUFFIX)) return s.slice(0, -PRIMARY_SUFFIX.length);
  return s;
}

/** Display name for a lens; base names never accumulate suffixes. */
export function lensDisplayName(baseName, role) {
  const base = stripLensSuffix(baseName);
  if (role === LENS_ROLE.PTZ) return base ? `${base}${PRIMARY_SUFFIX}` : '云台';
  if (role === LENS_ROLE.FIXED) return base ? `${base}${FIXED_SUFFIX}` : '固定镜头';
  return base;
}

export function secondaryStreamName(primaryName) {
  const s = String(primaryName || '');
  if (!s) return '';
  return s.endsWith('_ch2') ? s : `${s}_ch2`;
}

/** Set channel=2 on a go2rtc source URL without duplicating query params. */
export function withChannel(src, channel = '2') {
  if (!src) return src;
  try {
    const u = new URL(src);
    u.searchParams.set('channel', String(channel));
    return u.toString();
  } catch {
    return src;
  }
}

/**
 * Expand one device row into [primary, fixed] or [primary].
 * Pure: callers own stream writes and meta persistence.
 */
export function expandDualLensRow(row, meta = null) {
  if (!row?.streamName) return [];
  // Already a fixed-lens row: never expand twice.
  if (row.lens_role === LENS_ROLE.FIXED || String(row.channel) === '2' || row.streamName.endsWith('_ch2')) {
    return [{ ...row, baseName: stripLensSuffix(row.baseName || row.title || row.streamName) }];
  }
  const baseName = stripLensSuffix(row.baseName || row.title || row.streamName);
  const dual = typeof row.dual === 'boolean' ? row.dual : isDualLensModel(row.model, meta);
  const primary = {
    ...row,
    title: baseName,
    baseName,
    name: dual ? lensDisplayName(baseName, LENS_ROLE.PTZ) : baseName,
    lens_role: dual ? LENS_ROLE.PTZ : '',
    channel: '',
    dual_lens: dual,
  };
  if (!dual) return [primary];
  const streamName = secondaryStreamName(row.streamName);
  return [primary, {
    ...row,
    streamName,
    title: baseName,
    baseName,
    url: withChannel(row.url, '2'),
    name: lensDisplayName(baseName, LENS_ROLE.FIXED),
    lens_role: LENS_ROLE.FIXED,
    channel: '2',
    base_stream: row.streamName,
    dual_lens: true,
  }];
}

/**
 * Keep fixed-lens meta aligned with its primary: display name, base name and
 * device attributes follow the primary lens after cloud nickname syncs.
 */
export function syncDualLensMeta(meta = {}) {
  let changed = false;
  const next = { ...meta };
  for (const [name, entry] of Object.entries(meta || {})) {
    if (!entry || !entry.base_stream) continue;
    const primary = meta[entry.base_stream];
    if (!primary) continue;
    const baseName = stripLensSuffix(primary.base_name || primary.name || '');
    const patch = {};
    const wantName = lensDisplayName(baseName, LENS_ROLE.FIXED);
    if (wantName && entry.name !== wantName) patch.name = wantName;
    if (baseName && entry.base_name !== baseName) patch.base_name = baseName;
    for (const key of ['room', 'model', 'did', 'user', 'region']) {
      if (primary[key] && entry[key] !== primary[key]) patch[key] = primary[key];
    }
    if (Object.keys(patch).length) {
      next[name] = { ...entry, ...patch };
      changed = true;
    }
  }
  return { changed, meta: next };
}
