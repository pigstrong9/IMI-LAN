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

/**
 * Set channel=2 on a go2rtc source URL without duplicating query params.
 *
 * Throws on a malformed URL instead of returning it unchanged: silently handing
 * back the primary URL would create a "second lens" that is actually the same
 * camera, with no error anywhere. Callers that prefer a fallback must catch.
 */
export function withChannel(src, channel = '2') {
  if (!src) throw new Error('missing stream url');
  const u = new URL(src);
  u.searchParams.set('channel', String(channel));
  return u.toString();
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
  // A malformed primary URL cannot produce a usable fixed-lens source; return
  // the primary alone rather than a "fixed lens" that points at the same camera.
  let fixedUrl;
  try {
    fixedUrl = withChannel(row.url, '2');
  } catch {
    return [primary];
  }
  return [primary, {
    ...row,
    streamName,
    title: baseName,
    baseName,
    url: fixedUrl,
    name: lensDisplayName(baseName, LENS_ROLE.FIXED),
    lens_role: LENS_ROLE.FIXED,
    channel: '2',
    base_stream: row.streamName,
    dual_lens: true,
  }];
}

/** True when a stream name belongs to the fixed second lens (`<primary>_ch2`). */
export function isFixedLensStreamName(name) {
  return /_ch2$/.test(String(name || ''));
}

/** Primary stream name for a fixed-lens stream name; '' when not a fixed lens. */
export function primaryStreamNameOf(name) {
  const s = String(name || '');
  return isFixedLensStreamName(s) ? s.slice(0, -'_ch2'.length) : '';
}

/**
 * Rebuild lens identity from the stream list alone.
 *
 * `lens_role` / `base_stream` only exist in one browser's localStorage, while
 * streams live in the shared go2rtc engine. A second client (tablet, phone,
 * desktop, or the same browser after clearing site data) therefore saw a
 * fixed-lens stream with no identity: the card offered "启用第 2 镜头" while
 * the toggle actually deleted the live stream, and quality switching fell back
 * to the primary lens table — which sends subtype=2 to a C500 fixed lens and
 * reproduces the `cs2: EOF` from issue #2.
 *
 * Call this after every streams refresh, before `syncDualLensMeta`. Pure: it
 * returns a new meta object and never mutates the input.
 */
export function reconcileLensMeta(streamNames = [], meta = {}) {
  const names = new Set(streamNames || []);
  let changed = false;
  const next = { ...meta };

  for (const name of names) {
    const primaryName = primaryStreamNameOf(name);
    if (!primaryName) continue;

    // Fixed lens: adopt an orphaned/identity-less meta row, or create one.
    const cur = next[name] || {};
    const primary = next[primaryName] || {};
    const patch = {};
    if (cur.lens_role !== LENS_ROLE.FIXED) patch.lens_role = LENS_ROLE.FIXED;
    if (cur.base_stream !== primaryName) patch.base_stream = primaryName;
    if (cur.channel !== '2') patch.channel = '2';
    if (cur.dual_lens !== true) patch.dual_lens = true;
    const baseName = stripLensSuffix(cur.base_name || primary.base_name || primary.name || primaryName);
    if (baseName && cur.base_name !== baseName) patch.base_name = baseName;
    const wantName = lensDisplayName(baseName, LENS_ROLE.FIXED);
    if (wantName && cur.name !== wantName) patch.name = wantName;
    // Device identity follows the primary lens; only fill gaps, never overwrite
    // a value the fixed lens already resolved from its own producer URL.
    for (const key of ['model', 'did', 'user', 'region']) {
      if (!cur[key] && primary[key]) patch[key] = primary[key];
    }
    if (Object.keys(patch).length) {
      next[name] = { ...cur, ...patch };
      changed = true;
    }

    // Primary lens: mark it as PTZ only while a fixed sibling actually exists.
    if (names.has(primaryName)) {
      const p = next[primaryName] || {};
      const pPatch = {};
      if (p.lens_role !== LENS_ROLE.PTZ) pPatch.lens_role = LENS_ROLE.PTZ;
      if (p.dual_lens !== true) pPatch.dual_lens = true;
      const pBase = stripLensSuffix(p.base_name || p.name || primaryName);
      if (pBase && p.base_name !== pBase) pPatch.base_name = pBase;
      const pWant = lensDisplayName(pBase, LENS_ROLE.PTZ);
      if (pWant && p.name !== pWant) pPatch.name = pWant;
      if (Object.keys(pPatch).length) {
        next[primaryName] = { ...p, ...pPatch };
        changed = true;
      }
    }
  }

  // Second pass: a primary whose fixed sibling is gone must stop claiming to be
  // a dual-lens PTZ row. Without this the card keeps the "· 云台" suffix and
  // dual_lens:true forever (another client may have deleted the fixed stream),
  // which also silently skips the "unverified model" confirmation dialog.
  for (const [name, entry] of Object.entries(meta || {})) {
    if (!entry || entry.base_stream) continue;       // fixed-lens rows handled above
    if (primaryStreamNameOf(name)) continue;          // defensive: skip _ch2 keys
    if (names.has(secondaryStreamName(name))) continue; // sibling still exists
    if (!entry.lens_role && entry.dual_lens !== true) continue; // already plain
    const baseName = stripLensSuffix(entry.base_name || entry.name || name);
    next[name] = {
      ...entry,
      lens_role: '',
      dual_lens: false,
      name: baseName || name,
      ...(baseName ? { base_name: baseName } : {}),
    };
    changed = true;
  }

  return { changed, meta: next };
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
