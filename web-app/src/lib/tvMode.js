/**
 * TV UI is for remote-first, touch-less screens. Some tablets declare
 * leanback in their manifest, so the shell's isTv() alone is not enough:
 * a touchscreen means handheld and must keep the normal dashboard layout.
 * `?tv=1` still forces TV mode for desktop testing.
 */
export function resolveTvMode({ forced = false, shellTv = false, maxTouchPoints = 0 } = {}) {
  if (forced) return true;
  return !!shellTv && !(maxTouchPoints > 0);
}
