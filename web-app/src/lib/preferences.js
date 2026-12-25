// Shared server-side UI preferences (fnOS gateway).
// Only /ui/preferences exists on the gateway; other platforms keep localStorage.
import { timeoutSignal } from './utils.js';

const PREFERENCES_PATH = '/ui/preferences';

const normalizeOrder = (names) => (Array.isArray(names) ? names.filter((n) => typeof n === 'string') : []);

const parseOrderResponse = (data, fallback) => ({
  configured: data?.configured === true,
  cameraOrder: Array.isArray(data?.camera_order)
    ? data.camera_order.filter((n) => typeof n === 'string')
    : fallback,
});

async function errorMessage(res) {
  let text = '';
  try { text = await res.text(); } catch { /* noop */ }
  if (!text) return `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.error === 'string') return parsed.error;
  } catch { /* keep raw body */ }
  return text;
}

/** Read shared camera order. Returns null when unsupported or unreachable. */
export async function fetchServerCameraOrder() {
  try {
    const res = await fetch(PREFERENCES_PATH, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: timeoutSignal(2500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data !== 'object') return null;
    return parseOrderResponse(data, []);
  } catch {
    return null;
  }
}

// Writes are serialized so an older PUT can never land after a newer one.
let writeQueue = Promise.resolve();

/**
 * Persist camera order on the gateway so every device sees the same order.
 * Returns the server's effective `{ configured, cameraOrder }`.
 * With `onlyIfUnconfigured`, the write applies only when the server has no
 * stored order yet; otherwise the call is a no-op and returns the current
 * server order (used by the first-upgrade upload so concurrent clients can't
 * overwrite each other).
 */
export function putServerCameraOrder(names, { onlyIfUnconfigured = false } = {}) {
  const order = normalizeOrder(names);
  const payload = onlyIfUnconfigured
    ? { camera_order: order, only_if_unconfigured: true }
    : { camera_order: order };
  const task = async () => {
    const res = await fetch(PREFERENCES_PATH, {
      method: 'PUT',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: timeoutSignal(4000),
    });
    if (!res.ok) throw new Error(await errorMessage(res));
    try {
      const data = await res.json();
      return parseOrderResponse(data, order);
    } catch {
      return { configured: true, cameraOrder: order };
    }
  };
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => {});
  return run;
}

/**
 * Decide the effective camera order on startup.
 * - Server configured: server wins (single source of truth), local cache updated.
 * - Server unconfigured (e.g. first upgrade): keep local order and upload it once,
 *   so existing users don't lose their arrangement on the first client.
 * - Unsupported / unreachable: keep local order untouched.
 */
export function resolveCameraOrder({ server, local }) {
  const safeLocal = Array.isArray(local) ? local : [];
  if (!server) return { cameraOrder: safeLocal, upload: false };
  if (server.configured) {
    return { cameraOrder: Array.isArray(server.cameraOrder) ? server.cameraOrder : [], upload: false };
  }
  return { cameraOrder: safeLocal, upload: safeLocal.length > 0 };
}
