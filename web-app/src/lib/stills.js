// Last good frame per camera — memory + localStorage.
//
// In-memory cache covers reconnects inside the page; mirroring every frame to
// localStorage (key `imi.still:<name>`) survives a full page reload, a WebView
// reload and — because the WebView's storage is the app's storage — a complete
// application restart. So the very first render after reopening the app shows
// the last frame as a cover instead of an empty placeholder while every stream
// reconnects.
//
// Frames are small (480px JPEG @0.6), but they still live in a shared quota:
// each entry is evicted oldest-first once MAX_PERSISTED cameras have covers,
// re-capturing a camera refreshes its position (approximate LRU — see persist),
// and a quota failure drops every other camera's cover and retries once.

const MAX = 12; // in-memory frames kept per page session
const MAX_PERSISTED = 12; // persisted frames kept in localStorage
const PREFIX = 'imi.still:';
const store = new Map();

// 删除/清空后的一小段冷却期：清理调用时卡片还挂在页面上（cameras 要等下一次
// /api/streams 才更新，最坏是 8s 轮询超时），这期间该卡的 4s 采样定时器仍可能
// 触发 rememberStill 把刚删掉的封面写回。墓碑按名字带过期时间（覆盖轮询窗口），
// 同名摄像头过一会儿重新添加仍能正常采样。
const FORGET_GUARD_MS = 15000;
const forgotten = new Map(); // name -> 解除时间戳

function markForgotten(name) {
  if (!name) return;
  forgotten.set(name, Date.now() + FORGET_GUARD_MS);
}

function isForgotten(name) {
  const until = forgotten.get(name);
  if (!until) return false;
  if (Date.now() < until) return true;
  forgotten.delete(name);
  return false;
}

/**
 * Resolve the backing storage.
 * @returns {Storage|null} localStorage, or null when unavailable/blocked
 *   (privacy mode, sandboxed WebView, `localStorage` getter throwing).
 */
function getStorage() {
  try {
    return typeof localStorage !== 'undefined' && localStorage ? localStorage : null;
  } catch {
    return null; // storage blocked (privacy mode / sandboxed WebView)
  }
}

/**
 * Every persisted still key currently in storage, in enumeration order. Because
 * persist() re-writes a touched key at the tail, that order is least-recently-
 * written first — the eviction queue.
 * @param {Storage} storage
 * @returns {string[]}
 */
function persistedKeys(storage) {
  const keys = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(PREFIX)) keys.push(k);
    }
  } catch { /* storage unreadable */ }
  return keys;
}

/**
 * Drop the oldest other covers until at most MAX_PERSISTED remain including
 * `keepKey`.
 * @param {Storage} storage
 * @param {string} keepKey the key that was just written (never evicted here)
 */
function trimPersisted(storage, keepKey) {
  const others = persistedKeys(storage).filter((k) => k !== keepKey);
  while (others.length >= MAX_PERSISTED) {
    const oldest = others.shift();
    try { storage.removeItem(oldest); } catch { /* noop */ }
  }
}

/**
 * Mirror one frame into localStorage, degrading to memory-only on failure.
 * @param {string} name camera/stream name
 * @param {string} url data URL of the frame
 */
function persist(name, url) {
  const storage = getStorage();
  if (!storage) return;
  const key = PREFIX + name;
  // Touch: drop the key before re-writing so it lands at the tail of the
  // enumeration order — that order is our eviction queue, so re-capturing a
  // camera keeps its cover alive (approximate LRU). Keep the previous frame in
  // hand: if the write then fails we can put it back instead of losing it.
  let previous = null;
  try { previous = storage.getItem(key); } catch { /* storage unreadable */ }
  try {
    storage.removeItem(key);
    storage.setItem(key, url);
  } catch {
    // Quota exceeded: drop other cameras' persisted frames and retry once.
    // (Never this key — it was already removed above and is what we retry.)
    try {
      persistedKeys(storage).forEach((k) => {
        if (k !== key) storage.removeItem(k);
      });
      storage.setItem(key, url);
    } catch {
      if (previous) {
        try { storage.setItem(key, previous); } catch { /* noop */ }
      }
      return; // storage unavailable — memory cache still has the frame
    }
  }
  trimPersisted(storage, key);
}

/**
 * Remove one camera's persisted cover.
 * @param {string} name
 */
function dropPersisted(name) {
  try { getStorage()?.removeItem(PREFIX + name); } catch { /* noop */ }
}

/** Remove every persisted cover. */
function dropAllPersisted() {
  const storage = getStorage();
  if (!storage) return;
  try {
    persistedKeys(storage).forEach((k) => storage.removeItem(k));
  } catch { /* noop */ }
}

/**
 * Insert into the in-memory cache, re-inserting at the tail so eviction drops
 * the least recently captured camera.
 * @param {string} name
 * @param {string} url
 */
function remember(name, url) {
  store.delete(name);
  store.set(name, url);
  if (store.size > MAX) store.delete(store.keys().next().value);
}

/**
 * Capture the current video frame as this camera's cover.
 * @param {string} name camera/stream name
 * @param {HTMLVideoElement|{videoWidth:number,videoHeight:number}} video
 */
export function rememberStill(name, video) {
  if (!name || !video || !video.videoWidth) return;
  if (isForgotten(name)) return; // 刚被删除/清空：忽略仍在途的过期采样写回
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

/**
 * Read a camera's cover frame synchronously (memory first, then localStorage).
 * @param {string} name
 * @returns {string} data URL, or '' when no frame has been captured yet
 */
export function getStill(name) {
  if (!name) return '';
  const cached = store.get(name);
  if (cached) return cached;
  // First read after a reload / app restart: restore the persisted frame
  // synchronously so the initial render already has a cover image.
  const storage = getStorage();
  if (!storage) return '';
  try {
    const saved = storage.getItem(PREFIX + name) || '';
    if (saved) remember(name, saved);
    return saved;
  } catch {
    return '';
  }
}

/** Drop every cached and persisted frame. */
export function clearStills() {
  // Collect every known name (memory + persisted) before wiping so a timer that
  // fires while the card is still unmounting cannot write a cover back.
  const names = new Set(store.keys());
  const storage = getStorage();
  if (storage) {
    for (const k of persistedKeys(storage)) names.add(k.slice(PREFIX.length));
  }
  for (const name of names) markForgotten(name);
  store.clear();
  dropAllPersisted();
}

/**
 * Drop one camera's cached frame (used when a stream is removed).
 * @param {string} name
 */
export function forgetStill(name) {
  markForgotten(name);
  store.delete(name);
  dropPersisted(name);
}

/**
 * Drop several cameras' cached frames at once.
 * @param {Iterable<string>} names
 */
export function forgetStills(names) {
  for (const name of names || []) {
    markForgotten(name);
    store.delete(name);
    dropPersisted(name);
  }
}
