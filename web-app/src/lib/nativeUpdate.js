// Android in-app updater bridge (MainActivity.UpdateBridge, window.IMIUpdate).
// The shell injects the interface before the page loads, so the capability
// check can run once at import. Other platforms never see window.IMIUpdate
// and keep the GitHub-release-page flow in update.js.

const bridge = () => (typeof window === 'undefined' ? undefined : window.IMIUpdate);

export const HAS_NATIVE_UPDATE = !!(bridge() && bridge().downloadAndInstall);

/** Native status snapshot: { state, current, tag?, version?, progress?, source?, kind?, detail? } */
export function nativeStatus() {
  try {
    const raw = bridge()?.getStatus?.();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function nativeCheck(manual = true) {
  try { bridge()?.check?.(!!manual); } catch { /* noop */ }
}

export function nativeDownloadAndInstall() {
  try { bridge()?.downloadAndInstall?.(); } catch { /* noop */ }
}

export function nativeInstallPending() {
  try { bridge()?.installPending?.(); } catch { /* noop */ }
}

export function nativeOpenUnknownSources() {
  try { bridge()?.openUnknownSources?.(); } catch { /* noop */ }
}
