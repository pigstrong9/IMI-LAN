import { useEffect, useRef } from 'react';

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'textarea:not([disabled])',
  'input:not([disabled])', 'select:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * aria-modal 弹层的最小焦点管理：打开时把焦点移入容器、Tab 循环留在内部，
 * 关闭后把焦点还给打开前的元素。容器需要 tabIndex={-1} 才能作为兜底焦点。
 */
export function useModalFocus(active, containerRef) {
  const prevRef = useRef(null);
  useEffect(() => {
    if (!active) return undefined;
    prevRef.current = typeof document !== 'undefined' ? document.activeElement : null;
    const root = containerRef.current;
    const focusFirst = () => {
      if (!root) return;
      const first = root.querySelector(FOCUSABLE);
      try { (first || root).focus({ preventScroll: true }); } catch { /* noop */ }
    };
    const t = setTimeout(focusFirst, 0);
    const onKey = (e) => {
      if (e.key !== 'Tab' || !root) return;
      const items = [...root.querySelectorAll(FOCUSABLE)]
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) {
        e.preventDefault();
        try { root.focus({ preventScroll: true }); } catch { /* noop */ }
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === root)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKey);
      const prev = prevRef.current;
      if (prev && typeof prev.focus === 'function') {
        try { prev.focus({ preventScroll: true }); } catch { /* noop */ }
      }
    };
  }, [active, containerRef]);
}
