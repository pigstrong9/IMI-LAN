// Platform detection — ported verbatim from the top of web/app.js.
// These flags decide player mode, QR helper origin, fullscreen API and window chrome.

const params = new URLSearchParams(location.search);

// Tauri: helper moved into the Rust backend, same-origin — no 19841/ctl port.
export const IS_TAURI = params.get('shell') === 'tauri';

// NAS gateway proxies the QR helper same-origin; desktop still uses 127.0.0.1:19841.
export const QR_ORIGIN = IS_TAURI
  ? ''
  : (['127.0.0.1', 'localhost', '[::1]', '::1'].includes(location.hostname)
    ? `${location.protocol}//127.0.0.1:19841`
    : '');

// Desktop helper is on-demand; the main process passes its control port.
export const CTL_PORT = IS_TAURI ? '' : (params.get('ctl') || '');

// Desktop page carries ?app=1 to tailor hints (tray restart vs running the bat).
export const IS_APP = params.has('app');

// Android WebView: H.265 main stream is unstable; default to sub-stream (usually H.264).
export const PREFER_SD = !!(window.IMIAndroid?.preferSD?.());

// Android shell injects IMIShell; page fullscreen hides the system bars.
export const HAS_SHELL = !!(window.IMIShell?.setFullscreen);

// Electron borderless window: preload injects IMIWin for drag region / window buttons.
export const IMI_WIN = window.IMIWin?.minimize ? window.IMIWin : null;
if (IMI_WIN) document.body.classList.add('is-electron');

let helperWakeAt = 0;

export async function wakeHelper() {
  if (!CTL_PORT) return;
  if (Date.now() - helperWakeAt < 4000) return;
  helperWakeAt = Date.now();
  try {
    await fetch(`http://127.0.0.1:${CTL_PORT}/helper/wake`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
  } catch { /* helper not running */ }
}

export function sleepHelper() {
  if (!CTL_PORT) return;
  helperWakeAt = 0;
  fetch(`http://127.0.0.1:${CTL_PORT}/helper/sleep`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
}

export function setNativeFullscreen(on) {
  try { window.IMIShell?.setFullscreen?.(!!on); } catch { /* noop */ }
}

export function requestWebFullscreen(el) {
  if (HAS_SHELL) return;
  el?.requestFullscreen?.().catch(() => {});
}

export function exitWebFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

export const platform = {
  IS_TAURI, QR_ORIGIN, CTL_PORT, IS_APP, PREFER_SD, HAS_SHELL, IMI_WIN,
  wakeHelper, sleepHelper, setNativeFullscreen, requestWebFullscreen, exitWebFullscreen,
};
