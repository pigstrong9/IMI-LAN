// API client — ported verbatim from web/app.js.
import { timeoutSignal } from './utils.js';

/** Detect fnOS gateway mode (gateway sets service=imi-gateway & auth=true). */
export async function detectGatewayMode() {
  try {
    const res = await fetch('/__imi/health', {
      cache: 'no-store',
      signal: timeoutSignal(2500),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.service === 'imi-gateway' && data?.auth === true;
  } catch {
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
