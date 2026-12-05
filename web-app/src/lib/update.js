// Version check — ported from legacy web/update.js.
// Only checks + returns a release URL; never downloads or installs.

const REPO = 'pigstrong9/IMI-LAN';
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
export const PROJECT_PAGE = `https://github.com/${REPO}`;
export const ISSUES_PAGE = `${PROJECT_PAGE}/issues/new/choose`;
const CHECK_TIMEOUT_MS = 8000;
const MIRROR_TIMEOUT_MS = 12000;
const API_SOURCES = ['', 'https://gh-proxy.com/'];
const LAST_OK_KEY = 'imi.update.lastApiSource';

// 下载 / 发布页优先走镜像：实测 gh-proxy 能代理 releases 页面（text/html）
// 与资产下载。只镜像 github.com 链接，GitHub 主页 / Issue 保持直连
// （要登录、代理反而添乱），已带前缀的保持原样。
export const MIRROR_PREFIX = 'https://gh-proxy.com/';

export function mirrorUrl(url) {
  if (typeof url !== 'string' || !url) return url;
  if (url.startsWith(MIRROR_PREFIX)) return url;
  return /^https:\/\/github\.com\//i.test(url) ? MIRROR_PREFIX + url : url;
}

export function openExternal(url) {
  const win = window.open(url, '_blank');
  if (win) {
    try { win.opener = null; } catch { /* noop */ }
    return;
  }
  // Popup blocked / window.open unavailable: an anchor click still leaves in the
  // same user gesture, while location.href would navigate the app away from itself.
  // APK and Electron intercept external navigation and open the system browser.
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function openReleases(url = RELEASES_PAGE) {
  openExternal(mirrorUrl(url));
}

export function parseVer(tag) {
  if (typeof tag !== 'string') return null;
  const t = tag.trim();
  if (!t) return null;
  const body = (t[0] === 'v' || t[0] === 'V') ? t.slice(1) : t;
  if (!body) return null;
  const parts = body.split('.');
  const nums = [];
  for (const p of parts) { if (!/^\d+$/.test(p)) return null; nums.push(Number(p)); }
  return nums.length ? nums : null;
}

export function isNewer(remote, local) {
  const r = parseVer(remote), l = parseVer(local);
  if (!r || !l) return false;
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const a = r[i] ?? 0, b = l[i] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
}

export function appVersion() {
  const q = new URLSearchParams(location.search);
  const fromUrl = (q.get('appVer') || '').trim();
  if (fromUrl) return fromUrl;
  const m = navigator.userAgent.match(/IMI-LAN-Android\/([0-9][0-9.]*)/i);
  return m ? m[1] : '';
}

function promotedSources() {
  let last = '';
  try { last = localStorage.getItem(LAST_OK_KEY) || ''; } catch {}
  if (!last || !API_SOURCES.includes(last)) return API_SOURCES;
  return [last, ...API_SOURCES.filter((s) => s !== last)];
}

async function fetchFromSource(prefix) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), prefix ? MIRROR_TIMEOUT_MS : CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(prefix + API_LATEST, {
      cache: 'no-store', signal: ctrl.signal,
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const tag = String(data.tag_name || '').trim();
    if (!tag) throw new Error('empty tag');
    return tag;
  } finally { clearTimeout(timer); }
}

let inFlight = null;

/** Returns { available, tag, current, url, reason? } or throws if all sources fail. */
export function checkUpdate() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const local = appVersion();
    if (!local) return { available: false, reason: 'no-local-version', url: RELEASES_PAGE };
    let lastErr;
    for (const prefix of promotedSources()) {
      try {
        const tag = await fetchFromSource(prefix);
        try { localStorage.setItem(LAST_OK_KEY, prefix); } catch {}
        return { available: isNewer(tag, local), tag, current: local, url: RELEASES_PAGE };
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('all sources failed');
  })().finally(() => { inFlight = null; });
  return inFlight;
}
