// /api/streams 结构比较（2s 轮询 + 缓存写入门禁共用）。
//
// go2rtc 在同一处同时递增 bytes 与 packets/drops，且都序列化进 /api/streams
// （pkg/core/track.go: Receiver/Sender.MarshalJSON 输出 bytes + packets(+drops)）。
// 只归一化 bytes_recv/bytes 的话，只要有一路在播，这些计数器每帧都在变，
// sameStreams 恒为 false：不仅每 2s 重渲染，还会让 imi.streams 缓存每 2s 重写。
// 因此把这类累计计数器全部归一化，其余字段（producers/consumers/结构）仍严格比较。
const COUNTER_KEYS = new Set(['bytes_recv', 'bytes', 'packets', 'drops', 'bytes_send']);

export function sameStreams(a, b) {
  try {
    const norm = (v) => JSON.stringify(v, (k, x) => (COUNTER_KEYS.has(k) ? 0 : x));
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

// ---- 首屏流列表本地缓存（stale-while-revalidate）--------------------------------
// 冷启动时 useAppEngine 首轮要等 checkEngine(≤5s) → loadConfig(≤8s) → /api/streams，
// 期间 Dashboard 一张卡片都没有。缓存只为让 React 首帧就能画出上次的卡片；
// 它不是权威状态：真实 /api/streams 一回来就覆盖，清空操作也会移除它。
export const STREAMS_CACHE_KEY = 'imi.streams'; // 与 imi.settings / imi.meta 命名保持一致

/**
 * 读取上次成功拿到的流列表快照。缺失、JSON 损坏、形状不对（非 plain object）、
 * 空对象、逐行畸形一律返回 null / 清洗掉坏行 —— 调用方据此什么都不做。
 * 隐私模式/存储被禁用时静默降级。
 */
export function readStreamsCache() {
  try {
    const raw = localStorage.getItem(STREAMS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // 只接受 plain object：数组 / null / 原始值都视为损坏，不能派发进 state.streams
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // 逐行校验：行必须是对象，producers 若存在必须是数组（畸形行会让 transcodeOn
    // 等下游在渲染期抛 TypeError → ErrorBoundary，且刷新会复现同一份坏缓存）。
    const clean = {};
    for (const [name, info] of Object.entries(parsed)) {
      if (!info || typeof info !== 'object' || Array.isArray(info)) continue;
      if (Object.prototype.hasOwnProperty.call(info, 'producers') && !Array.isArray(info.producers)) continue;
      clean[name] = info;
    }
    // 空对象没有卡片可渲染，跳过（省掉一次无意义的 dispatch / onStreams）
    if (!Object.keys(clean).length) return null;
    return clean;
  } catch {
    return null;
  }
}

/** 覆盖写入流列表快照；quota 超限或存储被禁用时静默忽略。 */
export function writeStreamsCache(streamData) {
  try { localStorage.setItem(STREAMS_CACHE_KEY, JSON.stringify(streamData)); } catch { /* noop */ }
}

/** 清空/删除流之后移除快照，防止刷新页面时旧卡片从缓存复活。 */
export function removeStreamsCache() {
  try { localStorage.removeItem(STREAMS_CACHE_KEY); } catch { /* noop */ }
}
