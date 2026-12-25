import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from './AppContext.jsx';
import { checkUpdate } from '../lib/update.js';
import { HAS_NATIVE_UPDATE, nativeCheck } from '../lib/nativeUpdate.js';
import { detectGatewayMode, gatewayCapability } from '../lib/api.js';
import { fetchServerCameraOrder, putServerCameraOrder, resolveCameraOrder } from '../lib/preferences.js';
import { IS_PHONE, HAS_SHELL, FORCE_WALL, holdLandscape } from '../lib/platform.js';

const BACKGROUND_IDLE_MS = 2 * 60 * 1000;
const HIDDEN_GRACE_MS = 4000;

/** Phone layout: decided once from the screen class (see IS_PHONE), so the
 *  same answer is used by the CSS breakpoint, the card density and the wall
 *  grid. Phones are locked to portrait by the APK shell. */
export function usePhoneLayout() {
  return IS_PHONE;
}

/** Background sleep + page visibility + silent update check. */
export function useAppFeatures({ onBgSleep, onBgWake }) {
  const { stateRef, dispatch } = useApp();
  const idleTimer = useRef(0);
  const graceTimer = useRef(0);
  const sleptRef = useRef(false);

  useEffect(() => {
    const clear = () => { clearTimeout(idleTimer.current); clearTimeout(graceTimer.current); };

    const onVis = () => {
      const hidden = document.hidden;
      dispatch({ type: 'patch', patch: { pageHidden: hidden } });
      clear();
      if (hidden) {
        graceTimer.current = setTimeout(() => {
          idleTimer.current = setTimeout(() => {
            sleptRef.current = true;
            onBgSleep?.();
          }, BACKGROUND_IDLE_MS - HIDDEN_GRACE_MS);
        }, HIDDEN_GRACE_MS);
      } else if (sleptRef.current) {
        sleptRef.current = false;
        onBgWake?.();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => { document.removeEventListener('visibilitychange', onVis); clear(); };
  }, [dispatch, onBgSleep, onBgWake]);

  // Silent update check on startup, once, no noise on failure.
  // Android goes through the native updater (it can do mirrors/download/install);
  // the web check stays for browsers, Electron and the fnOS gateway.
  //
  // The gateway probe runs first and on purpose: fnOS carries no ?appVer and no
  // Android UA, so appVersion() only knows the version after /__imi/health
  // answers. Checking earlier would degrade every fnOS install to a bare link.
  useEffect(() => {
    if (HAS_NATIVE_UPDATE) {
      nativeCheck(false);
      return undefined;
    }
    let cancelled = false;
    detectGatewayMode()
      .then(async (on) => {
        if (!on || cancelled) return;
        dispatch({ type: 'patch', patch: { gateway: true } });
        if (!gatewayCapability('preferences')) return;
        // 网关模式：摄像头顺序以服务端为准，所有设备共享一份；
        // 服务端尚未配置时把本机已有顺序上报一次，避免升级后丢排序。
        const server = await fetchServerCameraOrder();
        if (cancelled) return;
        const { cameraOrder, upload } = resolveCameraOrder({
          server,
          local: stateRef.current.settings.cameraOrder || [],
        });
        dispatch({ type: 'settings', patch: { cameraOrder } });
        if (upload) {
          // 首次上报带 only_if_unconfigured：多端并发首开时先到者生效，
          // 后到者拿到服务端已有顺序并回填本端，避免互相覆盖/各端不一致。
          const saved = await putServerCameraOrder(cameraOrder, { onlyIfUnconfigured: true }).catch(() => null);
          if (!cancelled && saved && Array.isArray(saved.cameraOrder)) {
            dispatch({ type: 'settings', patch: { cameraOrder: saved.cameraOrder } });
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (cancelled) return;
        checkUpdate({ manual: false }).then((r) => {
          if (r.available) window.dispatchEvent(new CustomEvent('imi-update', { detail: r }));
        }).catch(() => {});
      });
    return () => { cancelled = true; };
  }, [stateRef, dispatch]);
}

/** Single-window swipe-to-switch (1x1 only, touch devices). */
export function useSwipeSwitch({ enabled, onStep, containerRef }) {
  const start = useRef(null);
  useEffect(() => {
    const host = containerRef.current;
    if (!host || !enabled) return undefined;
    const onStart = (ev) => {
      if (ev.touches.length !== 1) return;
      if (ev.target.closest('button, .card-actions, .filmstrip, .zoom-on')) return;
      start.current = { x: ev.touches[0].clientX, y: ev.touches[0].clientY, at: Date.now() };
    };
    const onEnd = (ev) => {
      const s = start.current;
      start.current = null;
      if (!s || Date.now() - s.at > 700) return;
      const t = ev.changedTouches?.[0];
      if (!t) return;
      const dx = t.clientX - s.x, dy = t.clientY - s.y;
      if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
      onStep?.(dx < 0 ? 1 : -1);
    };
    host.addEventListener('touchstart', onStart, { passive: true });
    host.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      host.removeEventListener('touchstart', onStart);
      host.removeEventListener('touchend', onEnd);
    };
  }, [enabled, onStep, containerRef]);
}

/** Wall mode (full-grid fullscreen) with Esc-to-exit and native fullscreen sync. */
export function useWallMode() {
  // `?wall=1` starts already open. Fullscreen is NOT requested here: browsers
  // reject requestFullscreen() without a user gesture, and the wall layout
  // already fills the viewport; kiosk / --start-fullscreen hides the chrome.
  const [wall, setWall] = useState(FORCE_WALL);
  // Unattended `?wall=1` boot (start page / kiosk) hides the exit × and cursor
  // until the pointer or a key wakes them; phones keep the × visible because a
  // browser tab has no Esc and no system back button.
  const [idle, setIdle] = useState(FORCE_WALL && !IS_PHONE);
  const enteredFsRef = useRef(false);
  const enter = useCallback(() => {
    setWall(true);
    setIdle(false);
    try { window.IMIShell?.setFullscreen?.(true); } catch {}
    // In the APK the shell owns fullscreen; the DOM request only fought with
    // WebChromeClient.onShowCustomView and left the status bar hidden on exit.
    if (HAS_SHELL) return;
    document.documentElement.requestFullscreen?.().then(() => {
      enteredFsRef.current = true;
    }).catch(() => {});
  }, []);
  const exit = useCallback(() => {
    enteredFsRef.current = false;
    setWall(false);
    setIdle(false);
    try { window.IMIShell?.setFullscreen?.(false); } catch {}
    if (!HAS_SHELL && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }, []);
  useEffect(() => {
    if (!wall || !idle) return undefined;
    const wake = () => setIdle(false);
    window.addEventListener('mousemove', wake, { passive: true });
    window.addEventListener('pointerdown', wake, { passive: true });
    window.addEventListener('touchstart', wake, { passive: true });
    window.addEventListener('keydown', wake);
    return () => {
      window.removeEventListener('mousemove', wake);
      window.removeEventListener('pointerdown', wake);
      window.removeEventListener('touchstart', wake);
      window.removeEventListener('keydown', wake);
    };
  }, [wall, idle]);
  useEffect(() => {
    const onKey = (e) => { if (wall && e.key === 'Escape') { e.preventDefault(); exit(); } };
    const onFsChange = () => {
      if (wall && enteredFsRef.current && !document.fullscreenElement) {
        enteredFsRef.current = false;
        setWall(false);
        try { window.IMIShell?.setFullscreen?.(false); } catch {}
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onFsChange);
    };
  }, [wall, exit]);

  // Wall mode is an immersive view: landscape on phones, portrait on exit.
  useEffect(() => (wall ? holdLandscape() : undefined), [wall]);

  return { wall, idle, enter, exit, toggle: () => (wall ? exit() : enter()) };
}

/** Focus trap for modal dialogs (Tab cycles within, Esc closes). */
export function useFocusTrap(active, ref, onEscape) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!active || !ref.current) return undefined;
    const prev = document.activeElement;
    const modal = ref.current;
    const focusables = () => Array.from(modal.querySelectorAll('button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])')).filter((el) => el.offsetParent !== null);
    focusables()[0]?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); onEscapeRef.current?.(); return; }
      if (e.key !== 'Tab') return;
      const f = focusables();
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    modal.addEventListener('keydown', onKey);
    return () => { modal.removeEventListener('keydown', onKey); prev?.focus?.(); };
  }, [active, ref]);
}
