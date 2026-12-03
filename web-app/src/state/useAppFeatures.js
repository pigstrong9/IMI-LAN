import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from './AppContext.jsx';
import { checkUpdate } from '../lib/update.js';
import { detectGatewayMode } from '../lib/api.js';
import { holdLandscape } from '../lib/platform.js';

const BACKGROUND_IDLE_MS = 2 * 60 * 1000;
const HIDDEN_GRACE_MS = 4000;

/** Live CSS media query match (used for the phone-only compact card layout). */
export function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => (
    typeof matchMedia !== 'undefined' ? matchMedia(query).matches : false
  ));
  useEffect(() => {
    if (typeof matchMedia === 'undefined') return undefined;
    const mq = matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    if (mq.addEventListener) mq.addEventListener('change', on);
    else mq.addListener?.(on);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', on);
      else mq.removeListener?.(on);
    };
  }, [query]);
  return matches;
}

/** Phone layout — must stay in sync with the phone/landscape blocks in
 *  dashboard.css. Landscape phones are wider than 640px, so they are matched
 *  by the short-and-touch query the CSS uses too. */
export function usePhoneLayout() {
  const narrow = useMediaQuery('(max-width: 640px)');
  const shortLandscape = useMediaQuery('(pointer: coarse) and (orientation: landscape) and (max-height: 520px)');
  return narrow || shortLandscape;
}

/** Background sleep + page visibility + silent update check. */
export function useAppFeatures({ onBgSleep, onBgWake }) {
  const { dispatch } = useApp();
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
  useEffect(() => {
    checkUpdate().then((r) => {
      if (r.available) window.dispatchEvent(new CustomEvent('imi-update', { detail: r }));
    }).catch(() => {});
  }, []);

  // fnOS gateway serves the UI behind its own login; expose a logout action.
  useEffect(() => {
    detectGatewayMode().then((on) => {
      if (on) dispatch({ type: 'patch', patch: { gateway: true } });
    }).catch(() => {});
  }, [dispatch]);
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
  const [wall, setWall] = useState(false);
  const enteredFsRef = useRef(false);
  const enter = useCallback(() => {
    setWall(true);
    try { window.IMIShell?.setFullscreen?.(true); } catch {}
    document.documentElement.requestFullscreen?.().then(() => {
      enteredFsRef.current = true;
    }).catch(() => {});
  }, []);
  const exit = useCallback(() => {
    enteredFsRef.current = false;
    setWall(false);
    try { window.IMIShell?.setFullscreen?.(false); } catch {}
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }, []);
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

  // Phones: a camera wall is watched in landscape, same as the single viewer.
  useEffect(() => (wall ? holdLandscape() : undefined), [wall]);

  return { wall, enter, exit, toggle: () => (wall ? exit() : enter()) };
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
