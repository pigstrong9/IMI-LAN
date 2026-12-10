// Last good frame per camera — memory only (legacy: ~25KB each, max 12).
// Used as a cover while reconnecting so cards don't flash black.

const MAX = 12;
const store = new Map();

export function rememberStill(name, video) {
  if (!video || !video.videoWidth) return;
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 480 / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  try {
    store.set(name, canvas.toDataURL('image/jpeg', 0.6));
    if (store.size > MAX) store.delete(store.keys().next().value);
  } catch { /* canvas tainted / memory pressure */ }
}

export function getStill(name) {
  return store.get(name) || '';
}

export function clearStills() {
  store.clear();
}

/** Drop one camera's cached frame (used when a stream is removed). */
export function forgetStill(name) {
  store.delete(name);
}

/** Drop several cameras' cached frames at once. */
export function forgetStills(names) {
  for (const name of names || []) store.delete(name);
}
