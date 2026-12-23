// Last good frame per camera — memory + sessionStorage.
//
// In-memory cache covers reconnects inside the page; mirroring every frame to
// sessionStorage (survives a full page reload / WebView reload, cleared when
// the tab closes) lets the very first render after a reload show the final
// frame as a cover instead of flashing black while streams reconnect.

const MAX = 12;
const PREFIX = 'imi.still:';
const store = new Map();

function getSession() {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null; // storage blocked (privacy mode / sandboxed WebView)
  }
}

function persist(name, url) {
  const session = getSession();
  if (!session) return;
  const key = PREFIX + name;
  try {
    session.setItem(key, url);
  } catch {
    // Quota exceeded: drop other cameras' persisted frames and retry once.
    try {
      const keys = [];
      for (let i = 0; i < session.length; i += 1) {
        const k = session.key(i);
        if (k && k.startsWith(PREFIX) && k !== key) keys.push(k);
      }
      keys.forEach((k) => session.removeItem(k));
      session.setItem(key, url);
    } catch { /* storage unavailable */ }
  }
}

function dropPersisted(name) {
  try { getSession()?.removeItem(PREFIX + name); } catch { /* noop */ }
}

function dropAllPersisted() {
  const session = getSession();
  if (!session) return;
  try {
    const keys = [];
    for (let i = 0; i < session.length; i += 1) {
      const k = session.key(i);
      if (k && k.startsWith(PREFIX)) keys.push(k);
    }
    keys.forEach((k) => session.removeItem(k));
  } catch { /* noop */ }
}

function remember(name, url) {
  // Re-insert at the tail so eviction drops the least recently captured camera.
  store.delete(name);
  store.set(name, url);
  if (store.size > MAX) store.delete(store.keys().next().value);
}

export function rememberStill(name, video) {
  if (!name || !video || !video.videoWidth) return;
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 480 / video.videoWidth);
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  try {
    const url = canvas.toDataURL('image/jpeg', 0.6);
    remember(name, url);
    persist(name, url);
  } catch { /* canvas tainted / memory pressure */ }
}

export function getStill(name) {
  if (!name) return '';
  const cached = store.get(name);
  if (cached) return cached;
  // First read after a reload: restore the persisted frame synchronously so
  // the initial render already has a cover image (no black flash).
  const session = getSession();
  if (!session) return '';
  try {
    const saved = session.getItem(PREFIX + name) || '';
    if (saved) remember(name, saved);
    return saved;
  } catch {
    return '';
  }
}

export function clearStills() {
  store.clear();
  dropAllPersisted();
}

/** Drop one camera's cached frame (used when a stream is removed). */
export function forgetStill(name) {
  store.delete(name);
  dropPersisted(name);
}

/** Drop several cameras' cached frames at once. */
export function forgetStills(names) {
  for (const name of names || []) {
    store.delete(name);
    dropPersisted(name);
  }
}
