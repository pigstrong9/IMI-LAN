// Layout model shared by the header dropdown, the grid and the settings drawer.
// `layout` is the number of visible windows (NOT just a column count):
//   1x1 -> one live window, 1x2 -> two stacked, 2x2 -> four, 3x2 -> six, 3x3 -> nine.
// Keep `gridLayout` in sync for settings written by older builds.

export const LAYOUT_SPEC = {
  '1x1': { cols: 1, limit: 1 },
  '1x2': { cols: 1, limit: 2 },
  '2x2': { cols: 2, limit: 4 },
  '3x2': { cols: 3, limit: 6 },
  '3x3': { cols: 3, limit: 9 },
  all: { cols: 3, limit: 0 },
};

export const LAYOUT_LABELS = {
  '1x1': '1 窗口',
  '1x2': '2 窗口',
  '2x2': '4 窗口',
  '3x2': '6 窗口',
  '3x3': '9 窗口',
  all: '全部',
};

export const LAYOUT_KEYS = Object.keys(LAYOUT_SPEC);

export function layoutSpec(layout) {
  return LAYOUT_SPEC[layout] || LAYOUT_SPEC['2x2'];
}

export function gridRows(spec, visibleCount) {
  const cols = spec.cols || 1;
  // Fixed-slot layouts keep their slot grid even when fewer cameras are visible
  // (legacy behaviour): 2x2 always reserves 2 rows, so one card stays 16:9-ish
  // instead of stretching to the full stage height.
  const slots = spec.limit || visibleCount || 1;
  return Math.max(1, Math.ceil(slots / cols));
}

export function pickVisibleCameras(cameras, { layout, single, roomKey = '', roomLabel }) {
  let pool = cameras;
  if (roomKey && roomLabel) {
    const scoped = cameras.filter((cam) => roomLabel(cam.name) === roomKey);
    if (scoped.length) pool = scoped;
  }
  const spec = layoutSpec(layout);
  if (layout === '1x1') {
    const active = pool.find((cam) => cam.name === single) || pool[0];
    return active ? [active] : [];
  }
  return spec.limit ? pool.slice(0, spec.limit) : pool;
}
