// Server-side H.265 -> H.264 fallback helpers.
// go2rtc streams accept multiple producers; when the client cannot decode
// H.265 it matches the ffmpeg producer, otherwise it keeps the direct copy.

export function transcodeSrc(name, full = false) {
  return full
    ? `ffmpeg:${name}#video=h264`
    : `ffmpeg:${name}#video=h264#width=1280#height=720`;
}

/** True when any configured stream already carries the ffmpeg fallback. */
export function transcodeOn(streams) {
  for (const info of Object.values(streams || {})) {
    for (const prod of info?.producers || []) {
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
  const res = await fetch(`/api/streams?name=${encodeURIComponent(name)}&${qs}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/**
 * DELETE /api/streams by stream name.
 * Throws on non-2xx so callers can keep meta for streams that still exist —
 * a swallowed failure used to leave invisible orphans behind.
 */
export async function deleteStream(name) {
  if (!name) return;
  const res = await fetch(`/api/streams?src=${encodeURIComponent(name)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}
