import { useCallback, useEffect, useRef, useState } from 'react';

const ZOOM_MIN = 1;
const ZOOM_MAX = 4;
const WHEEL_FACTOR = 1.18;
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

/**
 * Pan/zoom for camera cards and the fullscreen viewer.
 * Ported from legacy createZoom() + commit 69d9ee9:
 *  - Ctrl/Cmd + wheel zooms around cursor AT ANY TIME (even when zoom mode is off)
 *  - When zoom mode is enabled, plain wheel also zooms and plain left-drag pans
 *  - When zoom mode is off but zoomed in, Ctrl/Cmd + left-drag pans
 *  - Grab cursor (`zoom-pan`) follows zoom mode or Ctrl/Cmd key while zoomed
 *  - Double-click while zoomed or in zoom mode resets to 100% and exits zoom mode
 *  - Two-finger pinch zooms around finger midpoint on touch devices
 */
export function useZoom(enabled, { onExit } = {}) {
  const surfaceRef = useRef(null);
  const targetRef = useRef(null);
  const enabledRef = useRef(!!enabled);
  enabledRef.current = !!enabled;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  const st = useRef({
    scale: 1,
    tx: 0,
    ty: 0,
    dragging: false,
    pointerId: null,
    sx: 0,
    sy: 0,
    stx: 0,
    sty: 0,
    panned: false,
  });
  const pointers = useRef(new Map());
  const pinch = useRef(null);
  const ctrlDownRef = useRef(false);
  const suppressClickUntilRef = useRef(0);

  const [scale, setScale] = useState(1);
  const [zoomed, setZoomed] = useState(false);

  // HUD numbers go through one rAF: pointermove/pinch call apply() every
  // frame and a setState per frame re-rendered every card during gestures.
  const hudRaf = useRef(0);
  const hudRef = useRef({ scale: 1, zoomed: false });

  const apply = useCallback(() => {
    const s = st.current;
    const atFit = Math.abs(s.scale - 1) < 1e-4;
    if (atFit) {
      s.scale = 1;
      s.tx = 0;
      s.ty = 0;
    }
    const el = surfaceRef.current;
    const target = targetRef.current || el;
    if (target) {
      target.style.transformOrigin = 'center center';
      target.style.transform = atFit && !s.tx && !s.ty
        ? ''
        : `translate(${s.tx}px, ${s.ty}px) scale(${s.scale})`;
    }
    if (el) {
      el.classList.toggle('zoom-on', enabledRef.current);
      el.classList.toggle('zoom-pan', enabledRef.current || (!atFit && ctrlDownRef.current));
      el.classList.toggle('zoom-drag', s.dragging);
    }
    hudRef.current = { scale: s.scale, zoomed: !atFit };
    if (!hudRaf.current) {
      hudRaf.current = requestAnimationFrame(() => {
        hudRaf.current = 0;
        setScale(hudRef.current.scale);
        setZoomed(hudRef.current.zoomed);
      });
    }
  }, []);

  useEffect(() => () => cancelAnimationFrame(hudRaf.current), []);

  const clampTxTy = useCallback(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const s = st.current;
    const maxX = Math.max(0, (s.scale - 1) * el.clientWidth / 2);
    const maxY = Math.max(0, (s.scale - 1) * el.clientHeight / 2);
    s.tx = clamp(s.tx, -maxX, maxX);
    s.ty = clamp(s.ty, -maxY, maxY);
  }, []);

  const zoomAt = useCallback((factor, clientX, clientY) => {
    const el = surfaceRef.current;
    if (!el) return;
    const s = st.current;
    let next = clamp(s.scale * factor, ZOOM_MIN, ZOOM_MAX);
    if (next <= 1.0001) next = 1;
    if (Math.abs(next - s.scale) < 0.001) {
      if (next === 1 && s.scale !== 1) {
        s.scale = 1;
        s.tx = 0;
        s.ty = 0;
        apply();
      }
      return;
    }
    const r = el.getBoundingClientRect();
    const dx = clientX - r.left - r.width / 2;
    const dy = clientY - r.top - r.height / 2;
    const k = next / s.scale;
    s.tx = dx - (dx - s.tx) * k;
    s.ty = dy - (dy - s.ty) * k;
    s.scale = next;
    clampTxTy();
    apply();
  }, [apply, clampTxTy]);

  const zoomBy = useCallback((factor) => {
    const el = surfaceRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    zoomAt(factor, r.left + r.width / 2, r.top + r.height / 2);
  }, [zoomAt]);

  const reset = useCallback(() => {
    const s = st.current;
    s.scale = 1;
    s.tx = 0;
    s.ty = 0;
    s.dragging = false;
    s.pointerId = null;
    s.panned = false;
    pinch.current = null;
    pointers.current.clear();
    apply();
  }, [apply]);

  // Keep classes/reset synced when `enabled` toggles.
  const prevEnabled = useRef(!!enabled);
  useEffect(() => {
    if (prevEnabled.current !== !!enabled) {
      prevEnabled.current = !!enabled;
      if (!enabled) {
        reset();
      } else {
        apply();
      }
    }
  }, [enabled, apply, reset]);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return undefined;

    const canPan = () => enabledRef.current || st.current.scale > 1;
    const isIgnoredTarget = (target) => !!target?.closest?.('button, .zoom-hud, .card-actions, .filmstrip, .viewer-actions, .paused-mask, [data-act]');

    const startDrag = (pointerId, x, y) => {
      const s = st.current;
      s.dragging = true;
      s.pointerId = pointerId;
      s.sx = x;
      s.sy = y;
      s.stx = s.tx;
      s.sty = s.ty;
      el.classList.add('zoom-drag');
    };

    const stopDrag = () => {
      const s = st.current;
      s.dragging = false;
      s.pointerId = null;
      el.classList.remove('zoom-drag');
    };

    const startPinch = () => {
      if (pointers.current.size < 2) return;
      const [a, b] = [...pointers.current.values()];
      const s = st.current;
      pinch.current = {
        dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        mx: (a.x + b.x) / 2,
        my: (a.y + b.y) / 2,
        scale: s.scale,
        tx: s.tx,
        ty: s.ty,
      };
    };

    const movePinch = () => {
      const p = pinch.current;
      if (!p || pointers.current.size < 2) return;
      const [a, b] = [...pointers.current.values()];
      const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      let next = clamp(p.scale * dist / p.dist, ZOOM_MIN, ZOOM_MAX);
      if (next <= 1.0001) next = 1;
      const r = el.getBoundingClientRect();
      const dx0 = p.mx - r.left - r.width / 2;
      const dy0 = p.my - r.top - r.height / 2;
      const dx1 = mx - r.left - r.width / 2;
      const dy1 = my - r.top - r.height / 2;
      const k = next / p.scale;
      const s = st.current;
      s.scale = next;
      s.tx = dx1 - (dx0 - p.tx) * k;
      s.ty = dy1 - (dy0 - p.ty) * k;
      clampTxTy();
      apply();
      pinch.current = { dist, mx, my, scale: s.scale, tx: s.tx, ty: s.ty };
    };

    const onWheel = (ev) => {
      const isCtrl = ev.ctrlKey || ev.metaKey;
      if (!isCtrl && !enabledRef.current) return;
      if (isIgnoredTarget(ev.target)) return;
      ev.preventDefault();
      zoomAt(ev.deltaY < 0 ? WHEEL_FACTOR : 1 / WHEEL_FACTOR, ev.clientX, ev.clientY);
    };

    const onDown = (ev) => {
      if (!canPan()) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (isIgnoredTarget(ev.target)) return;
      // Outside explicit zoom mode, only Ctrl/Cmd + mouse drag pans so plain clicks/dblclicks stay intact.
      if (!enabledRef.current && ev.pointerType === 'mouse' && !ev.ctrlKey && !ev.metaKey) return;
      pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      try { el.setPointerCapture?.(ev.pointerId); } catch { /* noop */ }
      if (pointers.current.size === 1) {
        st.current.panned = false;
        startDrag(ev.pointerId, ev.clientX, ev.clientY);
      } else if (pointers.current.size === 2) {
        stopDrag();
        startPinch();
      }
      ev.preventDefault();
    };

    const onMove = (ev) => {
      if (!canPan()) return;
      if (pointers.current.has(ev.pointerId)) {
        pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      }
      if (pointers.current.size >= 2) {
        st.current.panned = true;
        if (!pinch.current) startPinch();
        movePinch();
        ev.preventDefault();
        return;
      }
      const s = st.current;
      if (!s.dragging || ev.pointerId !== s.pointerId || s.scale <= 1) return;
      s.tx = s.stx + (ev.clientX - s.sx);
      s.ty = s.sty + (ev.clientY - s.sy);
      if (Math.abs(ev.clientX - s.sx) > 3 || Math.abs(ev.clientY - s.sy) > 3) s.panned = true;
      clampTxTy();
      apply();
    };

    const onUp = (ev) => {
      const panned = st.current.panned;
      st.current.panned = false;
      pointers.current.delete(ev.pointerId);
      try { el.releasePointerCapture?.(ev.pointerId); } catch { /* noop */ }
      if (pinch.current) {
        if (pointers.current.size >= 2) {
          startPinch();
        } else {
          pinch.current = null;
          stopDrag();
          if (pointers.current.size === 1) {
            const [id, pt] = pointers.current.entries().next().value;
            startDrag(id, pt.x, pt.y);
          }
        }
      } else if (st.current.dragging && ev.pointerId === st.current.pointerId) {
        stopDrag();
      }
      if (panned) suppressClickUntilRef.current = performance.now() + 350;
    };

    const onClickCapture = (ev) => {
      if (performance.now() >= suppressClickUntilRef.current) return;
      ev.preventDefault();
      ev.stopPropagation();
    };

    const onDblCapture = (ev) => {
      if (performance.now() < suppressClickUntilRef.current) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if ((!enabledRef.current && st.current.scale <= 1) || isIgnoredTarget(ev.target)) return;
      ev.preventDefault();
      ev.stopPropagation();
      reset();
      if (enabledRef.current) onExitRef.current?.();
    };

    const onCtrlKey = (ev) => {
      if (ev.key !== 'Control' && ev.key !== 'Meta') return;
      const down = ev.type === 'keydown';
      if (ctrlDownRef.current === down) return;
      ctrlDownRef.current = down;
      apply();
    };

    const onBlur = () => {
      if (!ctrlDownRef.current) return;
      ctrlDownRef.current = false;
      apply();
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('click', onClickCapture, true);
    el.addEventListener('dblclick', onDblCapture, true);
    window.addEventListener('keydown', onCtrlKey, true);
    window.addEventListener('keyup', onCtrlKey, true);
    window.addEventListener('blur', onBlur);

    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('click', onClickCapture, true);
      el.removeEventListener('dblclick', onDblCapture, true);
      window.removeEventListener('keydown', onCtrlKey, true);
      window.removeEventListener('keyup', onCtrlKey, true);
      window.removeEventListener('blur', onBlur);
      const target = targetRef.current || el;
      if (target) target.style.transform = '';
      el.classList.remove('zoom-on', 'zoom-pan', 'zoom-drag');
    };
  }, [apply, clampTxTy, reset, zoomAt]);

  const hudVisible = !!enabled || zoomed;
  return { surfaceRef, targetRef, zoomed, scale, hudVisible, zoomBy, reset };
}
