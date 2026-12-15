// Xiaomi cloud event helpers (design: docs/design/camdeck-port/03-cloud-events.md).
// The engine only exposes relative URLs; never build credentials on the client.

import { timeoutSignal } from './utils.js';

const API_BASE = '/api/xiaomi';
const REQUEST_TIMEOUT_MS = 15000;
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
    res = await doFetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: timeoutSignal(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    const err = eventError(0);
    err.cause = cause;
    err.timeout = cause?.name === 'TimeoutError' || cause?.name === 'AbortError';
    if (err.timeout) err.message = '事件请求超时，请稍后重试';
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

/* Thumbnails are fetched through a tiny concurrency limiter: a day can contain
 * 50 events, and letting 10+ <img> requests occupy all browser connections
 * starves the clip segment request for tens of seconds. */
const THUMB_CONCURRENCY = 2;
let thumbActive = 0;
const thumbQueue = [];

function pumpThumbs() {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
    const job = thumbQueue.shift();
    if (job.aborted) continue;
    job.started = true;
    thumbActive++;
    fetch(job.url, { credentials: 'same-origin', cache: 'no-store', signal: job.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => { if (!job.aborted) job.resolve(blob); })
      .catch((err) => { if (!job.aborted) job.reject(err); })
      .finally(() => { thumbActive--; pumpThumbs(); });
  }
}

export function loadEventThumb(url, signal) {
  return new Promise((resolve, reject) => {
    const job = { url, signal, resolve, reject, aborted: false, started: false };
    const onAbort = () => {
      if (job.aborted) return;
      job.aborted = true;
      if (!job.started) {
        const i = thumbQueue.indexOf(job);
        if (i >= 0) thumbQueue.splice(i, 1);
      }
      // Settle the promise even when the fetch already started: otherwise
      // callers that await the thumbnail hang forever after an abort.
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    thumbQueue.push(job);
    pumpThumbs();
  });
}
