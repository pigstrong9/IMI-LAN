// localStorage helpers — ported verbatim from web/app.js.
export function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    const value = JSON.parse(raw);
    // 存的是字符串 "null" 或 JSON null 时回退默认值，避免 "null"/数字让调用方崩溃
    return value == null ? fallback : value;
  } catch {
    return fallback;
  }
}

export function cachedRooms() {
  const data = loadJSON('imi.rooms', null);
  return data && Array.isArray(data.devices) ? data : null;
}

export const DEFAULT_SETTINGS = {
  // First launch: every camera, in the 2x2 (four-window) grid. Applies to all
  // platforms — the dashboard is the app's main view, so opening scoped into
  // one room or with a single window hides the thing the app exists for.
  layout: '2x2',
  gridLayout: '2x2', // legacy alias — `layout` is authoritative
  scope: 'all',
  display: 'fit',
  box: '16:9',
  fit: 'contain',
  hideBattery: true,
  keepAlive: false,
  bgSleep: true,
  keepScreen: true,
  pinCardControls: true,
  sidebarCollapsed: false,
  quality: 'sd',
  theme: 'auto',
  cameraOrder: [],
  roomLayouts: {},
  ptzFlip: 'none',
  ptzStep: 1,
  setTab: 'display',
  timelineAutoRefresh: false,
  // 实验开关：强制 MSE 播放（播放器模式等价于安卓壳的 'mse,mjpeg'，不建 WebRTC）。
  // 用于对比首屏速度 / 延迟；默认关闭，不影响现有 WebRTC 行为。
  forceMse: false,
  // 0 = follow platform default (tablets get the CSS zoom in viewer.css).
  // A positive number is applied as document.body.style.zoom by AppContext.
  uiScale: 0,
};

export function initialSettings() {
  const stored = loadJSON('imi.settings', {});
  const safe = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  return { ...DEFAULT_SETTINGS, ...safe };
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
  // One-time upgrade to the new first-launch default (all cameras + 2x2 grid),
  // for installs that never changed the old room/1x1 default.
  // Deliberately placed BEFORE the memV1 guard below: every existing install
  // has imi.memV1 set, so anything after that early return never ran at all.
  //
  // Only installs still sitting on the OLD defaults are rewritten — someone who
  // deliberately picked a room or a window count keeps it. `single` is left
  // untouched on purpose: the dashboard reconciles it against the live camera
  // list (Dashboard's selection effect), and blanking it left phones stuck with
  // an empty selection because their scope='all' branch returns early.
  try {
    if (!localStorage.getItem('imi.defaultsV2')) {
      const stored = loadJSON('imi.settings', {});
      const stillOldDefault = (stored.scope ?? 'room') === 'room'
        && (stored.layout ?? '1x1') === '1x1';
      if (stillOldDefault) {
        const repaired = initialSettings();
        repaired.scope = 'all';
        repaired.layout = '2x2';
        repaired.gridLayout = '2x2';
        saveSettings(repaired);
      }
      localStorage.setItem('imi.defaultsV2', '1');
    }
  } catch { /* storage disabled */ }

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
