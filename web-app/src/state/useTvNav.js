import { useEffect } from 'react';
import { pickNextIndex } from '../lib/spatialNav.js';
import { IS_TV } from '../lib/platform.js';

const KEY_DIR = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

function visible(el) {
  if (!el || el.disabled) return false;
  if (el.closest('[aria-hidden="true"]')) return false;
  return shown(el);
}

/** Topmost layer owns the D-pad: modal > viewer > page. */
function scopeRoot() {
  const modals = [...document.querySelectorAll('.modal-backdrop')].filter(shown);
  if (modals.length) return modals[modals.length - 1];
  const viewers = [...document.querySelectorAll('.viewer')].filter(shown);
  if (viewers.length) return viewers[viewers.length - 1];
  return document;
}

function focusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter(visible);
}

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file']);

function isTextEntry(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName !== 'INPUT') return false;
  // HeroUI switches are checkbox inputs: arrows must still move focus.
  return !NON_TEXT_INPUTS.has((el.type || 'text').toLowerCase());
}

function isCheckable(el) {
  if (!el || el.tagName !== 'INPUT') return false;
  const type = (el.type || '').toLowerCase();
  return type === 'checkbox' || type === 'radio';
}

/** D-pad focus movement for Android TV / TV boxes (no touchscreen). */
export function useTvNav(enabled = IS_TV) {
  useEffect(() => {
    if (!enabled) return undefined;
    const onKey = (ev) => {
      if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const active = document.activeElement;
      // Remote OK arrives as Enter; checkboxes/switches only toggle on Space natively.
      if (ev.key === 'Enter' && isCheckable(active)) {
        ev.preventDefault();
        active.click();
        return;
      }
      const dir = KEY_DIR[ev.key];
      if (!dir) return;
      // Open dropdown menus / listboxes already implement arrow navigation.
      if ([...document.querySelectorAll('[role="menu"], [role="listbox"]')].some(shown)) return;
      // Let the caret move inside text fields.
      if (isTextEntry(active)) return;

      const els = focusables(scopeRoot());
      if (!els.length) return;
      if (!els.includes(active)) {
        ev.preventDefault();
        els[0].focus();
        return;
      }

      const next = pickNextIndex(
        els.map((el) => el.getBoundingClientRect()),
        active.getBoundingClientRect(),
        dir,
      );
      if (next >= 0) {
        ev.preventDefault();
        els[next].focus();
      }
      // No candidate: leave the event alone so the 1x1 arrow shortcut can step cameras.
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled]);
}
