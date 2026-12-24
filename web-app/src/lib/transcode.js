// Server-side H.265 -> H.264 fallback helpers.
// go2rtc streams accept multiple producers; when the client cannot decode
// H.265 it matches the ffmpeg producer, otherwise it keeps the direct copy.
import { timeoutSignal } from './utils.js';

// Every stream mutation carries a timeout. Without one, an engine that is
// restarting or blocked on its config lock leaves the caller awaiting forever:
// the confirm dialog is already closed, no toast appears and the button has no
// pending state, so the only escape is a page reload. The polling path in
// useAppEngine has always had this guard; mutations must match it.
export const STREAM_TIMEOUT_MS = 8000;

async function mutate(url, init, what) {
  let res;
  try {
    res = await fetch(url, { ...init, cache: 'no-store', signal: timeoutSignal(STREAM_TIMEOUT_MS) });
  } catch (error) {
    // AbortSignal.timeout() rejects with a "TimeoutError" DOMException, while a
    // manual AbortController.abort() gives "AbortError" (timeoutSignal's legacy
    // fallback). Both mean our deadline fired; anything else is transport.
    const name = error?.name;
    const timedOut = name === 'TimeoutError' || name === 'AbortError';
    throw new Error(timedOut ? `${what}超时（引擎无响应）` : `${what}失败（网络错误）`);
  }
  if (!res.ok) throw new Error(`${what}失败（HTTP ${res.status}）`);
  return res;
}

export function transcodeSrc(name, full = false) {
  return full
    ? `ffmpeg:${name}#video=h264`
    : `ffmpeg:${name}#video=h264#width=1280#height=720`;
}

/** True when any configured stream already carries the ffmpeg fallback. */
export function transcodeOn(streams) {
  for (const info of Object.values(streams || {})) {
    // producers 来自 /api/streams 或首屏缓存；缓存可能被外部/旧版本写坏成非数组，
    // 直接 for..of 会在渲染期抛 TypeError → ErrorBoundary，这里做形状守卫。
    const producers = Array.isArray(info?.producers) ? info.producers : [];
    for (const prod of producers) {
      if (String(prod?.url || '').startsWith('ffmpeg:')) return true;
    }
  }
  return false;
}

export function streamSources(name, src, enabled, full = false) {
  return enabled ? [src, transcodeSrc(name, full)] : [src];
}

/** PUT /api/streams with one or more repeated `src` params. */
export async function putStream(name, sources) {
  const qs = sources.map((s) => `src=${encodeURIComponent(s)}`).join('&');
  await mutate(`/api/streams?name=${encodeURIComponent(name)}&${qs}`, { method: 'PUT' }, '写入流');
}

/**
 * DELETE /api/streams by stream name.
 * Throws on non-2xx so callers can keep meta for streams that still exist —
 * a swallowed failure used to leave invisible orphans behind.
 */
export async function deleteStream(name) {
  if (!name) return;
  await mutate(`/api/streams?src=${encodeURIComponent(name)}`, { method: 'DELETE' }, '删除流');
}
