// Theme engine — ported from web/app.js, with DOM-specific updates removed.
// The React layer subscribes via useTheme() and applies data-theme itself.

let shellDark = null;

export function systemPrefersDark() {
  if (shellDark !== null) return shellDark;
  try {
    const bridge = window.IMIShell;
    if (bridge && typeof bridge.isNightMode === 'function') {
      const v = bridge.isNightMode();
      if (typeof v === 'boolean') return v;
    }
  } catch { /* desktop browser has no bridge */ }
  try { return matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; }
}

export function resolvedDark(mode) {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return systemPrefersDark();
}

export const THEME_ORDER = ['auto', 'light', 'dark'];

export function nextTheme(mode) {
  return THEME_ORDER[(THEME_ORDER.indexOf(mode) + 1) % THEME_ORDER.length];
}

/** Shell chrome follows the *effective* appearance, not the system setting. */
export function syncShellChrome(dark) {
  try { window.IMIShell?.setDarkChrome?.(!!dark); } catch { /* noop */ }
}

/**
 * Keep the Android shell callbacks working. The shell calls these when the
 * system theme changes (configChanges includes uiMode, so the page is not
 * recreated). `onResync` is provided by the React hook.
 */
export function registerShellThemeHooks(onResync) {
  const resync = () => onResync();
  window.__imiResyncTheme = resync;
  window.__imiSetSystemDark = (v) => {
    shellDark = typeof v === 'boolean' ? v : null;
    resync();
  };
  return () => {
    delete window.__imiResyncTheme;
    delete window.__imiSetSystemDark;
  };
}
