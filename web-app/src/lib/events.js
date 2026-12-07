// Xiaomi cloud event helpers (design: docs/design/camdeck-port/03-cloud-events.md).
// The engine only exposes relative URLs; never build credentials on the client.

const API_BASE = '/api/xiaomi';
const CACHE_TTL_MS = 60_000;
const cache = new Map();

const TYPE_LABELS = {
  motion: '移动侦测',
  alarm: '告警',
  person: '有人',
  ring: '有人按铃',
  pass: '有人经过',
  ai: 'AI 告警',
};

export function eventLabel(input) {
  if (input && typeof input === 'object') {
    if (input.label) return input.label;
    return eventLabel(input.event_type || input.eventType || '');
  }
  const raw = String(input || '').trim();
  if (!raw) return '事件';
  return TYPE_LABELS[raw.toLowerCase()] || raw;
}

/** Unique day strings, newest first. */
export function eventDayList(events) {
  const set = new Set();
  for (const ev of events || []) {
    if (ev?.day) set.add(ev.day);
  }
  return [...set].sort().reverse();
}

export function eventClock(ev) {
  return ev?.time_str || '';
}

export function eventDuration(ev) {
  const n = Number(ev?.duration);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n >= 60 ? `${Math.round(n / 60)} 分钟` : `${Math.round(n)} 秒`;
}

export function clipSegmentUrls(clip, codec = '') {
  const segs = Array.isArray(clip?.segments) ? clip.segments : [];
  return segs
    .map((s) => String(s?.url || ''))
    .filter(Boolean)
    .map((url) => (codec ? `${url}${url.includes('?') ? '&' : '?'}codec=${encodeURIComponent(codec)}` : url));
}

export function supportsHevc() {
  if (typeof document === 'undefined') return false;
  try {
    const v = document.createElement('video');
    return !!(v.canPlayType('video/mp4; codecs="hvc1.1.6.L153.B0"')
      || v.canPlayType('video/mp4; codecs="hev1.1.6.L153.B0"'));
  } catch {
    return false;
  }
}

function eventsKey(params) {
  return [params.id, params.region, params.did, params.model, params.days].join('|');
}

function eventError(status, detail = '') {
  const messages = {
    400: '事件参数不正确',
    401: '云账号授权已失效，请重新扫码',
    404: '没有找到事件',
    502: '云端暂时不可用，请稍后再试',
  };
  const err = new Error(messages[status] || `事件服务异常（HTTP ${status || '网络错误'}）`);
  err.status = Number(status) || 0;
  err.detail = String(detail || '').trim();
  return err;
}

async function request(url, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  let res;
  try {
    res = await doFetch(url, { credentials: 'same-origin', cache: 'no-store' });
  } catch (cause) {
    const err = eventError(0);
    err.cause = cause;
    throw err;
  }
  let body = null;
  try {
    body = await res.json();
  } catch { body = null; }
  if (!res.ok) {
    throw eventError(res.status, body?.error || body?.message || '');
  }
  return body;
}

/**
 * GET /api/xiaomi/events?id=&region=&did=&model=&days=
 * 60s in-memory cache per camera/window.
 */
export async function fetchEvents(params = {}, options = {}) {
  const id = String(params.id || '').trim();
  const did = String(params.did || '').trim();
  if (!id || !did) throw eventError(400);
  const key = eventsKey({ ...params, id, did });
  const now = Date.now();
  const cached = cache.get(key);
  if (!options.force && cached && now - cached.at < (options.maxAge ?? CACHE_TTL_MS)) {
    return cached.data;
  }

  const qs = new URLSearchParams({
    id,
    region: String(params.region || 'cn'),
    did,
    model: String(params.model || ''),
    days: String(params.days || 7),
  });
  const data = await request(`${API_BASE}/events?${qs}`, options.fetchImpl);
  cache.set(key, { at: now, data });
  return data;
}

/** Test/utility hook. */
export function clearEventCache() {
  cache.clear();
}
