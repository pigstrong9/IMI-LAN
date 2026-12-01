import { useCallback, useEffect, useRef, useState } from 'react';

const ZOOM_MIN = 1;
const ZOOM_MAX = 4;
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

/**
 * Pan/zoom for the viewer surface. Ported from legacy createZoom():
 * Ctrl+wheel zoom around cursor, pointer drag pan, double-click reset,
 * pinch gesture, and a small HUD when zoomed.
 */
export function useZoom(enabled) {
  const surfaceRef = useRef(null);
  const st = useRef({ scale: 1, tx: 0, ty: 0 });
  const pointers = useRef(new Map());
  const pinch = useRef(null);
  const dragging = useRef(null);
  const [hud, setHud] = useState('');
  const [zoomed, setZoomed] = useState(false);

  const apply = useCallback(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const { scale, tx, ty } = st.current;
    el.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    el.style.transformOrigin = 'center center';
    el.classList.toggle('zoom-drag', !!dragging.current);
    setZoomed(scale > 1.0001);
    setHud(scale > 1.0001 ? `${Math.round(scale * 100)}% · 双击复位` : '');
  }, []);

  const clampTxTy = useCallback(() => {
    const s = st.current;
    const max = (s.scale - 1) * (surfaceRef.current?.clientWidth || 0) / 2;
    const maxY = (s.scale - 1) * (surfaceRef.current?.clientHeight || 0) / 2;
    s.tx = clamp(s.tx, -max, max);
    s.ty = clamp(s.ty, -maxY, maxY);
  }, []);

  const reset = useCallback(() => {
    st.current = { scale: 1, tx: 0, ty: 0 };
    pinch.current = null;
    pointers.current.clear();
    dragging.current = null;
    apply();
  }, [apply]);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el || !enabled) return undefined;

    const onWheel = (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      const r = el.getBoundingClientRect();
      const dx = ev.clientX - r.left - r.width / 2;
      const dy = ev.clientY - r.top - r.height / 2;
      const prev = st.current.scale;
      const next = clamp(prev * (ev.deltaY > 0 ? 0.9 : 1.1), ZOOM_MIN, ZOOM_MAX);
      const k = next / prev;
      st.current.tx = dx - (dx - st.current.tx) * k;
      st.current.ty = dy - (dy - st.current.ty) * k;
      st.current.scale = next;
      if (next <= 1.0001) { st.current.tx = st.current.ty = 0; }
      clampTxTy();
      apply();
    };

    const onDown = (ev) => {
      if (ev.target.closest('button, .filmstrip, .viewer-actions')) return;
      pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (pointers.current.size === 1) {
        dragging.current = { id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, tx: st.current.tx, ty: st.current.ty };
        el.setPointerCapture?.(ev.pointerId);
      } else if (pointers.current.size === 2) {
        const [a, b] = [...pointers.current.values()];
        pinch.current = { dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), scale: st.current.scale, tx: st.current.tx, ty: st.current.ty };
        dragging.current = null;
      }
    };

    const onMove = (ev) => {
      if (!pointers.current.has(ev.pointerId)) return;
      pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (pointers.current.size >= 2 && pinch.current) {
        const [a, b] = [...pointers.current.values()];
        const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        st.current.scale = clamp(pinch.current.scale * dist / pinch.current.dist, ZOOM_MIN, ZOOM_MAX);
        clampTxTy(); apply();
      } else if (dragging.current?.id === ev.pointerId && st.current.scale > 1) {
        st.current.tx = dragging.current.tx + (ev.clientX - dragging.current.sx);
        st.current.ty = dragging.current.ty + (ev.clientY - dragging.current.sy);
        clampTxTy(); apply();
      }
    };

    const onUp = (ev) => {
      pointers.current.delete(ev.pointerId);
      if (pointers.current.size < 2) pinch.current = null;
      if (dragging.current?.id === ev.pointerId) { dragging.current = null; apply(); }
    };

    const onDbl = () => { reset(); };

    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('dblclick', onDbl);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('dblclick', onDbl);
      el.style.transform = '';
    };
  }, [enabled, apply, clampTxTy, reset]);

  useEffect(() => { if (!enabled) reset(); }, [enabled, reset]);

  return { surfaceRef, zoomed, hud, reset };
}
