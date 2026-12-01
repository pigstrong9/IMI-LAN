// localStorage helpers — ported verbatim from web/app.js.

export function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function cachedRooms() {
  const data = loadJSON('imi.rooms', null);
  return data && Array.isArray(data.devices) ? data : null;
}

export const DEFAULT_SETTINGS = {
  layout: '1x1',
  gridLayout: '1x1', // legacy alias — `layout` is authoritative
  scope: 'room',
  display: 'fill',
  box: '16:9',
  fit: 'contain',
  hideBattery: true,
  keepAlive: false,
  bgSleep: true,
  keepScreen: true,
  pinCardControls: true,
  quality: 'sd',
  theme: 'auto',
  cameraOrder: [],
  roomLayouts: {},
  ptzFlip: 'none',
  ptzStep: 1,
  setTab: 'display',
};

export function initialSettings() {
  return { ...DEFAULT_SETTINGS, ...loadJSON('imi.settings', {}) };
}

export function saveSettings(settings) {
  localStorage.setItem('imi.settings', JSON.stringify(settings));
}

export function savePaused(paused) {
  localStorage.setItem('imi.paused', JSON.stringify([...paused]));
}

export function saveMeta(meta) {
  localStorage.setItem('imi.meta', JSON.stringify(meta));
}

// ---- Local storage accounting -------------------------------------------------
// The sidebar card used to show a hard-coded 68% / 1.2 GB. Keep two honest
// numbers instead: the browser origin's real cache usage, and the size of
// recordings this app wrote today (saved through the browser download flow).

const RECORDING_KEY = 'imi.recordings';

function todayStamp() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function noteRecording(bytes) {
  const size = Number(bytes) || 0;
  if (size <= 0) return;
  try {
    const all = loadJSON(RECORDING_KEY, {});
    const key = todayStamp();
    all[key] = (Number(all[key]) || 0) + size;
    localStorage.setItem(RECORDING_KEY, JSON.stringify(all));
  } catch { /* storage may be disabled */ }
  try { window.dispatchEvent(new Event('imi-recording')); } catch { /* noop */ }
}

export function todayRecordedBytes() {
  try {
    return Number(loadJSON(RECORDING_KEY, {})[todayStamp()]) || 0;
  } catch {
    return 0;
  }
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

export async function storageEstimate() {
  try {
    const est = await navigator.storage?.estimate?.();
    if (!est) return null;
    return { usage: Number(est.usage) || 0, quota: Number(est.quota) || 0 };
  } catch {
    return null;
  }
}

/**
 * One-time migration of the old keepAlive:true default.
 * Mirrors the memV1 guard at the top of legacy app.js.
 */
export function migrateLegacySettings() {
  if (localStorage.getItem('imi.memV1')) return;
  localStorage.setItem('imi.memV1', '1');
  const settings = initialSettings();
  if (settings.keepAlive !== false) {
    settings.keepAlive = false;
    saveSettings(settings);
  }
}
