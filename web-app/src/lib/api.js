// API client — ported verbatim from web/app.js.
import { timeoutSignal } from './utils.js';
import { setGatewayVersion } from './runtimeVersion.js';

// 最近一次 /__imi/health 快照（供 lib/recording.js 做能力判断，不额外发请求）。
let lastGatewayHealth = null;

export function gatewayCapability(name) {
  return !!(lastGatewayHealth && lastGatewayHealth[name] === true);
}

export function gatewayHealthSnapshot() {
  return lastGatewayHealth;
}

/** Detect fnOS gateway mode (gateway sets service=imi-gateway & auth=true). */
export async function detectGatewayMode() {
  try {
    const res = await fetch('/__imi/health', {
      cache: 'no-store',
      signal: timeoutSignal(2500),
    });
    if (!res.ok) {
      lastGatewayHealth = null;
      return false;
    }
    const data = await res.json();
    lastGatewayHealth = data;
    // Same response carries the app version; recording it here costs no extra
    // request and lets fnOS update checks work (see lib/runtimeVersion.js).
    setGatewayVersion(data?.version);
    return data?.service === 'imi-gateway' && data?.auth === true;
  } catch {
    lastGatewayHealth = null;
    return false;
  }
}

/**
 * Fetch wrapper: throws on !ok with the response body attached as `status`.
 * Returns parsed JSON for application/json, otherwise text.
 */
export async function api(path, options = {}) {
  const res = await fetch(path, { cache: 'no-store', ...options });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch { /* noop */ }
    const err = new Error(body || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const type = res.headers.get('content-type') || '';
  if (type.includes('application/json')) return res.json();
  return res.text();
}
