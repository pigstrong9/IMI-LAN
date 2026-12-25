/**
 * Wall mode can be requested from the URL (`?wall=1`) so a browser start page
 * or kiosk opens straight on the camera wall instead of the normal dashboard.
 * Only the literal value `1` enables it; missing or other values keep the
 * default dashboard (so `?wall=0` cannot lock a normal tab into the wall).
 */
export function resolveWallMode(search = '') {
  return new URLSearchParams(search).get('wall') === '1';
}
