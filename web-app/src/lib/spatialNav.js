const AXIS = {
  left: [-1, 0],
  right: [1, 0],
  up: [0, -1],
  down: [0, 1],
};

const center = (r) => [(r.left + r.right) / 2, (r.top + r.bottom) / 2];

/**
 * Pick the focusable rectangle nearest to `cur` in `dir`. Coordinates are
 * viewport-relative (getBoundingClientRect), so a TV's D-pad maps directly to
 * screen geometry regardless of DOM order. Returns -1 when nothing lies ahead.
 */
export function pickNextIndex(rects, cur, dir) {
  const axis = AXIS[dir];
  if (!axis) return -1;
  const [dx, dy] = axis;
  const [cx, cy] = center(cur);
  let best = -1;
  let bestScore = Infinity;

  rects.forEach((r, i) => {
    if (r === cur) return;
    const [x, y] = center(r);
    const primary = dx !== 0 ? (x - cx) * dx : (y - cy) * dy;
    if (primary <= 1) return;

    const secondary = dx !== 0 ? Math.abs(y - cy) : Math.abs(x - cx);
    const overlap = dx !== 0
      ? Math.min(cur.bottom, r.bottom) - Math.max(cur.top, r.top)
      : Math.min(cur.right, r.right) - Math.max(cur.left, r.left);
    const misaligned = overlap > 0 ? 0 : secondary;
    const score = primary + secondary * 2 + misaligned;

    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });

  return best;
}
