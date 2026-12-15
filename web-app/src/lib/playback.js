// SD-card playback helpers (design: docs/design/camdeck-port/02-sd-playback.md §6.1).
// Pure functions first (unit-tested by scripts/playback.test.mjs), then the
// thin /api/xiaomi wrappers used by TimelineDrawer.
//
// All timestamps are Unix seconds. Day strings are local "YYYY-MM-DD", matching
// the `days` array the engine returns.

import { timeoutSignal } from './utils.js';

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const REQUEST_TIMEOUT_MS = 15000;

/** Same-type runs closer than this are merged (engine uses the same tolerance). */
export const MERGE_GAP_SECONDS = 2;

export const SEGMENT_NORMAL = 0;
export const SEGMENT_MOTION = 1;
export const SEGMENT_ALARM = 2;

const SPEEDS = [1, 4, 16];

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Local YYYY-MM-DD for a Unix-second timestamp. */
export function dayOf(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local midnight (Unix seconds) of a YYYY-MM-DD string, or null when malformed. */
export function dayStart(day) {
  const m = DAY_RE.exec(String(day || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

/** Seconds since local midnight for a Unix-second timestamp. */
export function secondsOfDay(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t)) return 0;
  const d = new Date(t * 1000);
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

/**
 * Normalize raw engine records into sorted {start,end,duration,type} runs.
 * Records without a usable length are dropped; `duration` wins over `end`
 * when the two disagree (the engine always sends both).
 */
function normalizeSegments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const start = Number(item?.start);
    if (!Number.isFinite(start)) continue;
    const type = Number.isFinite(Number(item?.type)) ? Number(item.type) : SEGMENT_NORMAL;
    let end = Number(item?.end);
    const duration = Number(item?.duration);
    if (!Number.isFinite(end) || end <= start) {
      end = start + (Number.isFinite(duration) ? duration : 0);
    }
    if (!(end > start)) continue;
    out.push({ start, end, duration: end - start, type });
  }
  out.sort((a, b) => a.start - b.start || a.type - b.type);
  return out;
}

/**
 * Merge contiguous / near-contiguous records of the same event type.
 * A run only absorbs a neighbour when `next.start <= last.end + gap`
 * (default 2s); different `type` values always start a new run.
 */
export function mergeTimelineRuns(raw, { gap = MERGE_GAP_SECONDS } = {}) {
  const runs = [];
  for (const seg of normalizeSegments(raw)) {
    const last = runs[runs.length - 1];
    if (last && last.type === seg.type && seg.start <= last.end + gap) {
      if (seg.end > last.end) {
        last.end = seg.end;
        last.duration = last.end - last.start;
      }
      continue;
    }
    runs.push({ ...seg });
  }
  return runs;
}

function maxOffset(seg) {
  // Keep at least one second of recording so the engine never seeks to EOF.
  return Math.max(0, Math.round(seg.end - seg.start) - 1);
}

/**
 * Snap an arbitrary timestamp into the closest recording run.
 * Returns { start, offset } (file start + seconds into the file) or null for
 * an empty card / invalid input.
 */
export function clampSeek(segments, ts) {
  const list = normalizeSegments(segments);
  const target = Number(ts);
  if (!list.length || !Number.isFinite(target)) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const seg of list) {
    if (target >= seg.start && target <= seg.end) {
      return { start: seg.start, offset: Math.min(Math.max(0, Math.round(target - seg.start)), maxOffset(seg)) };
    }
    const distance = target < seg.start ? seg.start - target : target - seg.end;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = seg;
    }
  }
  if (target < best.start) return { start: best.start, offset: 0 };
  return { start: best.start, offset: maxOffset(best) };
}

/**
 * "HH:MM:SS" for a Unix timestamp, or "M月D日" for a YYYY-MM-DD day string.
 * Pass { seconds: false } for "HH:MM".
 */
export function formatClock(value, { seconds = true } = {}) {
  if (typeof value === 'string') {
    const m = DAY_RE.exec(value);
    if (!m) return value;
    return `${Number(m[2])}月${Number(m[3])}日`;
  }
  const t = Number(value);
  if (!Number.isFinite(t)) return '--:--';
  const d = new Date(t * 1000);
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  return seconds ? `${hh}:${mm}:${pad2(d.getSeconds())}` : `${hh}:${mm}`;
}

/**
 * Horizontal position (0–100) of a timestamp inside a local day.
 * `day` may be a YYYY-MM-DD string, a Unix day start, or omitted (own day).
 */
export function positionToPercent(ts, day) {
  const t = Number(ts);
  if (!Number.isFinite(t)) return 0;
  let base = null;
  if (typeof day === 'number' && Number.isFinite(day)) base = day;
  else if (typeof day === 'string' && day) base = dayStart(day);
  if (base == null) base = dayStart(dayOf(t));
  if (base == null) return 0;
  const pct = ((t - base) / 86400) * 100;
  return Math.min(100, Math.max(0, pct));
}

/** Inverse of positionToPercent: Unix timestamp for a 0–100 day position. */
export function percentToTs(percent, day) {
  const base = typeof day === 'number' ? day : dayStart(day);
  if (base == null) return null;
  const pct = Math.min(100, Math.max(0, Number(percent) || 0));
  return base + Math.round((pct / 100) * 86400);
}

/** True when a run overlaps the local day (handles runs crossing midnight). */
export function segmentInDay(seg, day) {
  const base = dayStart(day);
  if (base == null) return false;
  return Number(seg?.end) > base && Number(seg?.start) < base + 86400;
}

/** Xiaomi MISS cameras expose did/model; only those can serve a timeline. */
export function isPlaybackCapable(camera, meta = {}) {
  const info = { ...(meta || {}), ...(camera || {}) };
  if (info.did) return true;
  return /^xiaomi/i.test(String(info.model || ''));
}

export function normalizeSpeed(speed) {
  const n = Number(speed);
  return SPEEDS.includes(n) ? n : 1;
}

/* ------------------------------------------------------------------ *
 * HTTP wrappers — relative paths, cookie auth (gateway reverse proxy). *
 * ------------------------------------------------------------------ */

const API_BASE = '/api/xiaomi';

const ERROR_MESSAGES = {
  400: '回放参数不正确',
  404: '摄像头不存在（可能已被删除）',
  409: '摄像头当前没有可回放的连接，请先播放画面',
  502: '摄像头或云端暂时不可用，请稍后再试',
};

const ERROR_CODES = {
  400: 'BAD_REQUEST',
  404: 'NOT_FOUND',
  409: 'NO_SESSION',
  502: 'UPSTREAM',
};

/** Error with `status` + stable `code` so callers can branch without parsing text. */
export function playbackError(status, detail = '') {
  const code = Number(status) || 0;
  const message = ERROR_MESSAGES[code]
    || (code ? `回放服务异常（HTTP ${code}）` : '无法连接回放服务');
  const err = new Error(message);
  err.status = code;
  err.code = ERROR_CODES[code] || 'UNKNOWN';
  err.detail = String(detail || '').trim();
  return err;
}

async function request(path, init = {}, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  // 兼容调用方自带 signal；AbortSignal.any 不可用时退回纯超时信号
  const timeout = timeoutSignal(REQUEST_TIMEOUT_MS);
  const signal = init.signal && typeof AbortSignal !== 'undefined' && AbortSignal.any
    ? AbortSignal.any([init.signal, timeout])
    : timeout;
  let res;
  try {
    res = await doFetch(path, { credentials: 'same-origin', cache: 'no-store', ...init, signal });
  } catch (cause) {
    const err = playbackError(0, '');
    err.cause = cause;
    err.timeout = cause?.name === 'TimeoutError' || cause?.name === 'AbortError';
    if (err.timeout) err.message = '回放服务响应超时，请稍后重试';
    throw err;
  }
  let body = null;
  const type = res.headers?.get?.('content-type') || '';
  try {
    body = type.includes('json') ? await res.json() : await res.text();
  } catch { body = null; }
  if (!res.ok) {
    const detail = typeof body === 'string' ? body : (body?.error || body?.message || '');
    throw playbackError(res.status, detail);
  }
  return body;
}

function nameQuery(name) {
  if (!name) {
    const err = playbackError(400);
    err.message = '缺少流名参数';
    err.code = 'BAD_REQUEST';
    throw err;
  }
  return `name=${encodeURIComponent(name)}`;
}

/** GET /api/xiaomi/timeline?name=... (refresh=1 forces a camera re-index) */
export async function fetchTimeline(name, options = {}) {
  const suffix = options.refresh ? '&refresh=1' : '';
  return request(`${API_BASE}/timeline?${nameQuery(name)}${suffix}`, {}, options.fetchImpl);
}

/** GET /api/xiaomi/playback?name=... */
export async function fetchPlaybackPos(name, options = {}) {
  return request(`${API_BASE}/playback?${nameQuery(name)}`, {}, options.fetchImpl);
}

/** POST /api/xiaomi/playback?name=...&action=seek&ts=...&speed=... */
export async function seekPlayback(name, ts, speed = 1, options = {}) {
  const target = Math.floor(Number(ts));
  if (!Number.isFinite(target) || target <= 0) throw playbackError(400, '无效的时间戳');
  const sp = normalizeSpeed(speed);
  const qs = `${nameQuery(name)}&action=seek&ts=${target}&speed=${sp}`;
  return request(`${API_BASE}/playback?${qs}`, { method: 'POST' }, options.fetchImpl);
}

/** POST /api/xiaomi/playback?name=...&action=live */
export async function goLive(name, options = {}) {
  return request(`${API_BASE}/playback?${nameQuery(name)}&action=live`, { method: 'POST' }, options.fetchImpl);
}
