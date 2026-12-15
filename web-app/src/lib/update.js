// Version check — ported from legacy web/update.js.
// Only checks + returns a release URL; never downloads or installs.
//
// Two callers:
//   - silent (once per app load, throttled + cached): feeds the red dot on 设置
//   - manual (设置 → 检查更新): always re-fetches
// The Android APK does not use this file at all — it has a native updater
// (see lib/nativeUpdate.js and UpdateManager.kt).

import { getGatewayVersion } from './runtimeVersion.js';

const REPO = 'pigstrong9/IMI-LAN';
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
export const PROJECT_PAGE = `https://github.com/${REPO}`;
export const ISSUES_PAGE = `${PROJECT_PAGE}/issues/new/choose`;
const CHECK_TIMEOUT_MS = 8000;
const MIRROR_TIMEOUT_MS = 12000;

// 元数据源（取 releases/latest 的 JSON）：直连 + 镜像。
// 安卓侧对应的是 UpdateManager.API_SOURCES，但那边只有 2 项（直连 + gh-proxy）；
// 安卓另有 ASSET_SOURCES（4 项，镜像优先）用于下载 APK 资产。
// 本文件下载走固定 MIRROR_PREFIX（gh-proxy），没有资产源轮换，故只需这一份名单。
// 扩充镜像时三处一起看：这里、API_SOURCES、ASSET_SOURCES。
const API_SOURCES = [
  '',
  'https://gh-proxy.com/',
  'https://gh.monlor.com/',
  'https://ghfast.top/',
];

const LAST_OK_KEY = 'imi.update.lastApiSource';
const LAST_CHECK_KEY = 'imi.update.lastCheckAt';
const LAST_RESULT_KEY = 'imi.update.lastResult';
const DIAG_KEY = 'imi.update.diag';

/**
 * 静默检查的最小间隔：期间复用上次结果，不打 GitHub API。
 * 比安卓的 SILENT_MIN_INTERVAL_MS（10 分钟）长得多，是有意为之：
 * 网页每次刷新都是新进程内状态，而安卓只在进程存活期节流；网页靠 6 小时
 * 的 localStorage 缓存避免频繁触发 GitHub 未鉴权 API 限流（60 次/小时/IP）。
 */
const SILENT_INTERVAL_MS = 6 * 60 * 60 * 1000;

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
  if (m) return m[1];
  // fnOS gateway / plain browser: no URL param or UA marker; the health probe
  // records the gateway's compiled-in version (lib/runtimeVersion.js).
  return getGatewayVersion();
}

function readJSON(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}

function writeJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage may be unavailable */ }
}

function promotedSources() {
  let last = '';
  try { last = localStorage.getItem(LAST_OK_KEY) || ''; } catch { /* noop */ }
  if (!last || !API_SOURCES.includes(last)) return API_SOURCES;
  return [last, ...API_SOURCES.filter((s) => s !== last)];
}

/** 上次检查时间：静默检查据此节流；失败也写，避免墙内每次启动都白等超时。 */
function markChecked() {
  try { localStorage.setItem(LAST_CHECK_KEY, String(Date.now())); } catch { /* noop */ }
}

function checkedRecently() {
  let at = 0;
  try { at = Number(localStorage.getItem(LAST_CHECK_KEY) || 0); } catch { /* noop */ }
  return at > 0 && Date.now() - at < SILENT_INTERVAL_MS;
}

/**
 * 最近一次检查快照，供诊断报告读取：{ at, ok, reason?, tag?, current?, source? }
 * 失败也留痕，否则「从没见过更新提示」无法区分被墙、限流与真的最新。
 */
export function updateDiagnostics() {
  return readJSON(DIAG_KEY);
}

function recordDiag(patch) {
  writeJSON(DIAG_KEY, { at: new Date().toISOString(), ...patch });
}

function cacheResult(result) {
  const at = Date.now();
  writeJSON(LAST_RESULT_KEY, { at, result });
  try { localStorage.setItem(LAST_CHECK_KEY, String(at)); } catch { /* noop */ }
}

function cachedResult() {
  const hit = readJSON(LAST_RESULT_KEY);
  if (!hit || !hit.result) return null;
  if (Date.now() - (Number(hit.at) || 0) >= SILENT_INTERVAL_MS) return null;
  // 缓存结果里的 current 是生成时的本地版本；升级/换端后必须重新比对，不能复用旧结论
  if (!hit.result.current || hit.result.current !== appVersion()) return null;
  return hit.result;
}

/**
 * Which desktop package to hand the browser: .exe on Windows, .dmg on macOS.
 * The Electron preload reports the real platform; UA is only a fallback for
 * the rare case of an older shell that predates IMIWin.platform.
 */
function desktopPlatform() {
  const fromShell = typeof window !== 'undefined' ? window.IMIWin?.platform : '';
  if (fromShell === 'win32' || fromShell === 'darwin') return fromShell;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Windows NT/i.test(ua)) return 'win32';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'darwin';
  return '';
}

// 发布 tag 的合法形状：v1 / v1.2 / v1.2.3 / v1.2.3.4。
// tag_name 来自第三方镜像（API_SOURCES），必须先过格式校验再参与 URL 拼接，
// 否则构造 `../` 或任意字符串即可把下载地址改写到别的仓库（见 pickPlatformAsset）。
const TAG_RE = /^v?\d+(?:\.\d+){1,3}$/;

/**
 * Pick this platform's installer out of a release's assets.
 *   Windows: IMI-LAN-Setup-<ver>-win-x64.exe
 *   macOS:   IMI-LAN-<ver>-mac-arm64.dmg
 * Returns null in a plain browser — the caller falls back to the Release page.
 *
 * Security: tag 与资产 URL 必须都落在「本仓库 / 该 tag 的 releases/download 目录」，
 * 不能只校验 `https://github.com/` 前缀——否则被控镜像返回
 * `https://github.com/attacker/repo/releases/download/x/xxx.exe` 就能让
 * 桌面端把任意仓库的可执行文件当成本项目的更新包打开。
 */
export function pickPlatformAsset(assets, tag) {
  if (!Array.isArray(assets)) return null;
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) return null;
  const platform = desktopPlatform();
  const suffix = platform === 'win32' ? /\.exe$/i : platform === 'darwin' ? /\.dmg$/i : null;
  if (!suffix) return null;
  const ver = tag.replace(/^v/i, '');
  const prefix = `https://github.com/${REPO}/releases/download/${tag}/`;
  const files = assets.filter((a) => (
    typeof a?.name === 'string'
    && !/[\\/]/.test(a.name)
    && suffix.test(a.name)
    && a.name.includes(ver)
    && typeof a.browser_download_url === 'string'
    && a.browser_download_url.startsWith(prefix)
  ));
  if (!files.length) return null;
  const preferred = platform === 'win32'
    ? (files.find((a) => /setup|win/i.test(a.name)) || files[0])
    : (files.find((a) => /arm64|mac/i.test(a.name)) || files[0]);
  return {
    name: preferred.name,
    url: preferred.browser_download_url,
    size: Number(preferred.size) || 0,
  };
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
    if (!TAG_RE.test(tag)) throw new Error('bad tag');
    return { tag, asset: pickPlatformAsset(data.assets, tag) };
  } finally { clearTimeout(timer); }
}

let inFlight = null;

/**
 * Returns { available, tag, current, url, downloadUrl?, downloadName?, reason? }
 * or throws if every source fails.
 *
 * @param {{manual?: boolean}} options manual=true always re-fetches; the
 *   default silent path reuses a result younger than SILENT_INTERVAL_MS.
 */
export function checkUpdate({ manual = false } = {}) {
  if (!manual) {
    const hit = cachedResult();
    if (hit) return Promise.resolve(hit);
    if (checkedRecently()) return Promise.resolve({ available: false, reason: 'throttled', url: RELEASES_PAGE });
  }
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const local = appVersion();
    if (!local) {
      // 不缓存、不记时间：fnOS 的版本要等 /__imi/health 探测完才有，
      // 若在这里节流 6 小时，第一次探测前的空版本会把提示彻底闷死。
      const result = { available: false, reason: 'no-local-version', url: RELEASES_PAGE };
      recordDiag({ ok: false, reason: 'no-local-version' });
      return result;
    }
    let lastErr;
    for (const prefix of promotedSources()) {
      try {
        const { tag, asset } = await fetchFromSource(prefix);
        try { localStorage.setItem(LAST_OK_KEY, prefix); } catch { /* noop */ }
        const result = {
          available: isNewer(tag, local),
          tag,
          current: local,
          url: RELEASES_PAGE,
          // 桌面端直接下 EXE：调用方拼镜像前缀，省掉「打开 Release 页再点一次」
          downloadUrl: asset?.url || '',
          downloadName: asset?.name || '',
          downloadSize: asset?.size || 0,
        };
        cacheResult(result);
        recordDiag({ ok: true, tag, current: local, source: prefix || 'direct' });
        return result;
      } catch (e) { lastErr = e; }
    }
    markChecked();
    recordDiag({ ok: false, reason: String(lastErr?.message || 'all sources failed') });
    throw lastErr || new Error('all sources failed');
  })().finally(() => { inFlight = null; });
  return inFlight;
}
