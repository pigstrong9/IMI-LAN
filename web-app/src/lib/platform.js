// Platform detection — ported verbatim from the top of web/app.js.
// These flags decide player mode, QR helper origin, fullscreen API and window chrome.
import { timeoutSignal } from './utils.js';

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

// Phones (not tablets/desktops): min screen side ≤ 640px. Used to rotate the
// immersive views only where rotating makes sense.
export const IS_PHONE = (() => {
  try {
    const w = Math.round(screen.width || window.innerWidth || 0);
    const h = Math.round(screen.height || window.innerHeight || 0);
    return Math.min(w, h) > 0 && Math.min(w, h) <= 640;
  } catch { return false; }
})();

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
      signal: timeoutSignal(6000),
    });
  } catch { /* helper not running */ }
}

export function sleepHelper() {
  if (!CTL_PORT) return;
  helperWakeAt = 0;
  fetch(`http://127.0.0.1:${CTL_PORT}/helper/sleep`, {
    cache: 'no-store',
    signal: timeoutSignal(2000),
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

/* ------------------------------------------------------------------
   Landscape for immersive views (single-camera viewer / wall mode).
   The APK rotates the Activity through IMIShell.setOrientation; mobile
   browsers only allow Screen Orientation locks inside a fullscreen
   session (iOS Safari ignores them entirely), so the attempt is
   best-effort and silently ignored when unsupported.
   ------------------------------------------------------------------ */
let landscapeHolds = 0;
let landscapeOwnsFs = false;

function applyLandscape(on) {
  if (window.IMIShell?.setOrientation) {
    try { window.IMIShell.setOrientation(on ? 'landscape' : 'auto'); return; } catch { /* fall through */ }
  }
  try {
    if (!on) {
      screen.orientation?.unlock?.();
      // Only leave fullscreen when the rotation is what put us there — wall
      // mode's own fullscreen must survive closing the viewer.
      if (landscapeOwnsFs && document.fullscreenElement) exitWebFullscreen();
      landscapeOwnsFs = false;
      return;
    }
    // A fullscreen request from the caller (wall mode) may still be in flight:
    // swallow its rejection and attempt the lock anyway.
    const el = document.documentElement;
    const enter = (!document.fullscreenElement && el.requestFullscreen)
      ? el.requestFullscreen({ navigationUI: 'hide' }).then(() => { landscapeOwnsFs = true; }, () => {})
      : Promise.resolve();
    enter.then(() => screen.orientation?.lock?.('landscape')).catch(() => { /* gesture denied */ });
  } catch { /* no Screen Orientation API */ }
}

/**
 * Hold landscape until the returned release() runs. Ref-counted so opening the
 * viewer on top of wall mode (or closing it again) never unlocks the other.
 */
export function holdLandscape() {
  if (!IS_PHONE) return () => {};
  landscapeHolds += 1;
  if (landscapeHolds === 1) applyLandscape(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    landscapeHolds = Math.max(0, landscapeHolds - 1);
    if (landscapeHolds === 0) applyLandscape(false);
  };
}
