// WebRTC 预热：把「首个 RTCPeerConnection 构造」的同步开销挪到启动屏后面。
//
// 背景（安装版桌面端 Electron 实测）：应用页 FCP 236ms 就画好了，但随后出现
// 唯一一次 1842ms 长任务，来自 video-rtc.js onwebrtc() 里首个
// `new RTCPeerConnection()` 的同步构造（第 2 个起只要 1ms）。对照 headless
// Edge：加 --disable-gpu 时首个构造 4ms、不禁 GPU 1173ms —— 说明瓶颈是
// GPU / WebRTC 管线首次初始化，不是 JS/CSS 体积。
//
// 思路：在启动屏已经画出第一帧、React 还没挂载的这段空档里，用和播放器
// 完全相同的配置构造一次 pc 并立即 close()（只走一次管线建链，不留连接）。
// 之后真实播放器再 new RTCPeerConnection 时直接命中已初始化的管线（构造从
// ~1.8s 降到 ~1ms）。实测口径：预热**不缩短总耗时、也不提前首画面**——它把
// 这一次同步阻塞从「卡片已出现但主线程冻住」挪到「启动屏多停 ~1.8s」；
// 若要真正提前首画面，用 settings.forceMse（不建 PC）。启动屏的淡出依赖
// `#root` 有子节点（见 index.html 的 html.boot-done 观察器），所以推迟 mount
// 就等于让启动屏一直盖着。
//
// 纯 ESM，无 React / DOM 依赖，可在 Node 下直接单测。

/** 播放器（video-rtc.js）实际使用的 pcConfig，预热必须与之一致才能真正复用管线。 */
const WARM_CONFIG = {
  bundlePolicy: 'max-bundle',
  iceServers: [],
  sdpSemantics: 'unified-plan',
};

/**
 * 是否需要预热。
 *
 * 安卓壳（HAS_SHELL）与旧 Tauri（IS_TAURI）的播放器走 `'mse,mjpeg'`
 * （见 pickPlayerMode），根本不会构造 RTCPeerConnection，预热只会让低端
 * 平板白付一次管线初始化开销；没有 RTCPeerConnection 的环境自然跳过。
 * forceMse（实验开关 settings.forceMse）开启时桌面/浏览器同样走
 * `'mse,mjpeg'`，不会建 PC，也不要白预热。
 *
 * @param {{ hasShell?: boolean, isTauri?: boolean, forceMse?: boolean, hasRtc?: boolean }} [env]
 * @returns {boolean}
 */
export function shouldWarmRtc({
  hasShell = false,
  isTauri = false,
  forceMse = false,
  hasRtc = (typeof globalThis.RTCPeerConnection === 'function'),
} = {}) {
  return !hasShell && !isTauri && !forceMse && !!hasRtc;
}

/**
 * 构造一次 RTCPeerConnection 后立即关闭，仅用于预热 WebRTC/GPU 管线。
 *
 * 任何异常都必须吞掉：预热只是优化，绝不能阻塞或中断 React 挂载。
 *
 * @param {object} [config] 传给 RTCPeerConnection 的配置，默认与播放器一致
 * @returns {boolean} 预热是否成功（构造成功即视为成功，close 失败不影响）
 */
export function warmWebRtc(config = WARM_CONFIG) {
  if (typeof globalThis.RTCPeerConnection !== 'function') return false;
  try {
    const pc = new globalThis.RTCPeerConnection(config);
    try { pc.close(); } catch { /* close 失败无所谓，丢给 GC */ }
    return true;
  } catch {
    return false;
  }
}
