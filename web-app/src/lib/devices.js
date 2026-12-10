// Device source parsing & addability filtering shared by Dashboard pre-check and AddCameraModal.
import { isBatteryModel } from './utils.js';
import { stripLensSuffix, lensDisplayName, isFixedLensStreamName } from './dualLens.js';

export function parseInfo(info) {
  const m = String(info || '').match(/ip:\s*([^,]+),\s*mac:\s*(.+)/i);
  return { ip: m ? m[1].trim() : '', mac: m ? m[2].trim() : '' };
}

function hash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
}

export function sourceFields(source) {
  const url = source?.url || '';
  let did = '', model = '', host = '';
  try {
    const u = new URL(url);
    did = u.searchParams.get('did') || '';
    model = u.searchParams.get('model') || '';
    host = u.hostname || '';
  } catch { /* malformed */ }
  if (!host) {
    const m = url.match(/@([^/?]+)/);
    if (m) host = m[1];
  }
  const { ip, mac } = parseInfo(source?.info);
  const streamName = did ? `cam_${did}` : (url ? `cam_${Math.abs(hash(url)).toString(36)}` : '');
  return { url, did, model, ip: ip || host, mac, streamName };
}

export function prepareDeviceRows(sources, { hideBattery = true, meta = {}, streams = {} } = {}) {
  const list = Array.isArray(sources) ? sources : [];
  return list
    .map((source) => ({ title: source?.name || '未命名摄像头', ...sourceFields(source) }))
    .filter((row) => row.streamName)
    .filter((row) => !hideBattery || !isBatteryModel(row.model))
    .map((row) => ({ ...row, added: !!meta[row.streamName] || !!streams[row.streamName] }));
}

export function hasAddableDevice(sources, options = {}) {
  return prepareDeviceRows(sources, options).some((row) => !row.added);
}

/**
 * Merge cloud/go2rtc device list (/api/xiaomi) into local meta so camera
 * Chinese names, model, IP and MAC recover automatically after cache clear.
 */
export function mergeDeviceMeta(sources, currentMeta = {}, streamNames = []) {
  const list = Array.isArray(sources) ? sources : [];
  if (!list.length) return { changed: false, meta: currentMeta };
  const nameSet = new Set(streamNames);
  const byDid = new Map();
  for (const name of streamNames) {
    // A dual-lens fixed stream copies its primary's DID. If it were allowed to
    // claim the DID, cloud renames/IPs would land on the fixed lens and never
    // reach the primary row — and `syncDualLensMeta` would then revert them,
    // so the rename could never converge.
    if (isFixedLensStreamName(name)) continue;
    const m = /^cam_(\d+)$/.exec(String(name));
    if (m) byDid.set(m[1], name);
    const savedDid = currentMeta[name]?.did;
    if (savedDid) byDid.set(String(savedDid), name);
  }
  const next = { ...currentMeta };
  let changed = false;
  for (const source of list) {
    const fields = sourceFields(source);
    const targetName = (fields.did && byDid.get(String(fields.did)))
      || (nameSet.has(fields.streamName) ? fields.streamName : '')
      || (next[fields.streamName] ? fields.streamName : '');
    if (!targetName) continue;
    // Never write cloud identity onto a fixed lens: it derives everything from
    // the primary (syncDualLensMeta / reconcileLensMeta own that direction).
    if (next[targetName]?.base_stream || isFixedLensStreamName(targetName)) continue;
    const cur = next[targetName] || {};
    const updated = { ...cur };
    if (source?.name) {
      // Dual-lens entries keep their lens suffix: the cloud only knows the
      // device name, so derive the display name from base_name + lens_role.
      const baseName = stripLensSuffix(source.name);
      const wantName = cur.lens_role === 'ptz' || cur.lens_role === 'fixed'
        ? lensDisplayName(baseName, cur.lens_role)
        : source.name;
      if (cur.name !== wantName) { updated.name = wantName; changed = true; }
      if (baseName && cur.base_name !== baseName) {
        updated.base_name = baseName;
        changed = true;
      }
    }
    if (fields.did && cur.did !== fields.did) { updated.did = fields.did; changed = true; }
    if (fields.model && !cur.model) { updated.model = fields.model; changed = true; }
    if (fields.ip && cur.ip !== fields.ip) { updated.ip = fields.ip; changed = true; }
    if (fields.mac && cur.mac !== fields.mac) { updated.mac = fields.mac; changed = true; }
    if (fields.url && !cur.src) { updated.src = fields.url; changed = true; }
    next[targetName] = updated;
  }
  return { changed, meta: next };
}
