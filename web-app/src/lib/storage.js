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
  try { localStorage.setItem('imi.settings', JSON.stringify(settings)); } catch { /* storage disabled or full */ }
}

export function savePaused(paused) {
  try { localStorage.setItem('imi.paused', JSON.stringify([...paused])); } catch { /* storage disabled or full */ }
}

export function saveMeta(meta) {
  try { localStorage.setItem('imi.meta', JSON.stringify(meta)); } catch { /* storage disabled or full */ }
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
  try {
    if (localStorage.getItem('imi.memV1')) return;
    localStorage.setItem('imi.memV1', '1');
  } catch {
    return;
  }
  const settings = initialSettings();
  if (settings.keepAlive !== false) {
    settings.keepAlive = false;
    saveSettings(settings);
  }
}
