// Platform detection — ported verbatim from the top of web/app.js.
// These flags decide player mode, QR helper origin, fullscreen API and window chrome.
import { timeoutSignal } from './utils.js';
import { resolveTvMode } from './tvMode.js';
import { resolveWallMode } from './wallMode.js';

const params = new URLSearchParams(location.search);

// Vestigial: Tauri client removed (2026-12-03), nothing passes shell=tauri
// anymore; the flag stays so such URLs keep the same-origin path below.
export const IS_TAURI = params.get('shell') === 'tauri';

// NAS gateway proxies the QR helper same-origin; desktop still uses 127.0.0.1:19841.
export const QR_ORIGIN = IS_TAURI
  ? ''
  : (['127.0.0.1', 'localhost', '[::1]', '::1'].includes(location.hostname)
    ? `${location.protocol}//127.0.0.1:19841`
    : '');

// Desktop helper is on-demand; the main process passes its control port.
// 只接受合法的纯数字端口，防止 ?ctl=1234@evil/ 之类的 URL userinfo 注入把请求改道外部主机。
const rawCtl = params.get('ctl') || '';
export const CTL_PORT = (!IS_TAURI && /^\d{1,5}$/.test(rawCtl) && Number(rawCtl) >= 1 && Number(rawCtl) <= 65535)
  ? String(Number(rawCtl))
  : '';
// 主进程为 ctl 服务生成的一次性令牌（?ct=），防止本机其它进程无凭据触发 wake/sleep
const rawCt = params.get('ct') || '';
export const CTL_TOKEN = /^[0-9a-f]{8,64}$/i.test(rawCt) ? rawCt : '';

// Desktop page carries ?app=1 to tailor hints (tray restart vs running the bat).
export const IS_APP = params.has('app');

// Android WebView: H.265 main stream is unstable; default to sub-stream (usually H.264).
export const PREFER_SD = !!(window.IMIAndroid?.preferSD?.());

// Android shell injects IMIShell; page fullscreen hides the system bars.
export const HAS_SHELL = !!(window.IMIShell?.setFullscreen);

// Android TV / TV box: remote-first screens. The shell reports them by input
// hardware (no touch), not by leanback/uiMode flags — many Chinese boxes omit
// those. `?tv=1` forces TV mode for desktop testing of the D-pad focus layer
// and 10-foot styles. Touch devices never get the TV skin (some tablets report
// leanback by mistake).
export const IS_TV = resolveTvMode({
  forced: params.get('tv') === '1',
  shellTv: !!(window.IMIShell?.isTv?.()),
  maxTouchPoints: navigator.maxTouchPoints || 0,
});
if (IS_TV) document.body.classList.add('is-tv');

// `?wall=1` boots directly into wall mode (browser start page / kiosk). Wall
// state is not persisted, so the parameter is the only way to skip the
// dashboard; exiting with Esc / × only lasts until the next reload.
export const FORCE_WALL = resolveWallMode(location.search);

// The APK root view already pads for the status bar / nav bar, so the page must
// not add safe-area insets on top of that (it double-counted on real devices).
if (HAS_SHELL) document.documentElement.classList.add('shell-inset');

// Device class by screen size, not window width: phones are locked to portrait
// by the shell, tablets keep the desktop-ish layout and may rotate.
// < 600dp on the short side (≈ every phone, incl. foldables folded) is a phone;
// ≥ 600dp (7"+) is a tablet, matching Android's smallestScreenWidthDp rule.
// A detected TV is never a phone: TV boxes on monitors often report a small
// short side (1080p @ 320dpi = 960×540dp) but need the 10-foot layout.
export const IS_PHONE = (() => {
  if (IS_TV) return false;
  try {
    if (typeof matchMedia !== 'undefined' && !matchMedia('(pointer: coarse)').matches) return false;
    const w = Math.round(screen.width || window.innerWidth || 0);
    const h = Math.round(screen.height || window.innerHeight || 0);
    const shortSide = Math.min(w, h);
    return shortSide > 0 && shortSide < 600;
  } catch { return false; }
})();

// Electron borderless window: preload injects IMIWin for drag region / window buttons.
export const IMI_WIN = window.IMIWin?.minimize ? window.IMIWin : null;
if (IMI_WIN) document.body.classList.add('is-electron');

// Windows 桌面壳：preload 暴露了提权修复防火墙的桥，E-201 帮助里可以
// 直接给「修复网络权限」按钮；网页/安卓/飞牛没有这个能力，不显示。
export const CAN_FIX_FIREWALL = !!(IMI_WIN?.repairFirewall && IMI_WIN.platform === 'win32');

let helperWakeAt = 0;

export async function wakeHelper() {
  if (!CTL_PORT) return;
  if (Date.now() - helperWakeAt < 4000) return;
  helperWakeAt = Date.now();
  try {
    await fetch(new URL(`/helper/wake?ct=${encodeURIComponent(CTL_TOKEN)}`, `http://127.0.0.1:${CTL_PORT}`), {
      cache: 'no-store',
      signal: timeoutSignal(6000),
    });
  } catch { /* helper not running */ }
}

export function sleepHelper() {
  if (!CTL_PORT) return;
  helperWakeAt = 0;
  fetch(new URL(`/helper/sleep?ct=${encodeURIComponent(CTL_TOKEN)}`, `http://127.0.0.1:${CTL_PORT}`), {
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
   Immersive views may rotate to landscape on phones: the main screen is
   locked portrait by the shell, and only the single-camera viewer and wall
   mode ask for landscape — releasing returns to portrait (not "auto", or the
   list would start rotating with the device).
   Ref-counted so the viewer can open on top of wall mode without unlocking.
   ------------------------------------------------------------------ */
let landscapeHolds = 0;
let landscapeOwnsFs = false;
let landscapeGen = 0; // 代次：释放时 ++ 作废在途的 requestFullscreen

function applyLandscape(on) {
  if (window.IMIShell?.setOrientation) {
    try { window.IMIShell.setOrientation(on ? 'landscape' : 'portrait'); return; } catch { /* fall through */ }
  }
  try {
    if (!on) {
      landscapeGen += 1; // 作废在途的进入请求
      screen.orientation?.unlock?.();
      if (landscapeOwnsFs && document.fullscreenElement) exitWebFullscreen();
      landscapeOwnsFs = false;
      return;
    }
    const gen = ++landscapeGen;
    const el = document.documentElement;
    const enter = (!document.fullscreenElement && el.requestFullscreen)
      ? el.requestFullscreen({ navigationUI: 'hide' }).then(() => {
          if (gen !== landscapeGen) {
            // 已释放或又切换过一次：把这次迟到的全屏撤回去
            if (document.fullscreenElement) exitWebFullscreen();
            return false;
          }
          landscapeOwnsFs = true;
          return true;
        }, () => false)
      : Promise.resolve(true);
    enter.then((mine) => {
      if (!mine || gen !== landscapeGen) return;
      screen.orientation?.lock?.('landscape')?.catch?.(() => {});
      return undefined;
    }).catch(() => { /* gesture denied */ });
  } catch { /* no Screen Orientation API */ }
}

/** Hold landscape until the returned release() runs (phones only). */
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
