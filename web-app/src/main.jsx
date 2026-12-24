import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { HAS_SHELL, IS_TAURI } from './lib/platform.js';
import { shouldWarmRtc, warmWebRtc } from './lib/rtcWarm.js';
import './styles.css';

/**
 * 在启动屏画出第一帧之后执行 fn（只执行一次）。
 *
 * 为什么等首帧：桌面端首个 RTCPeerConnection 构造是 ~1.8s 的同步长任务
 * （GPU / WebRTC 管线首次初始化，见 rtcWarm.js 注释）。index.html 的内联
 * 启动屏不依赖 JS/CSS bundle，DOM 就绪就已上屏；先用双 rAF 让浏览器把启动屏
 * 的第一帧真正画出来，再把这段阻塞放进去，用户看到的就是「启动屏多停 1.8s」
 * 而不是「黑屏 1.8s」。
 *
 * 为什么还要 250ms 兜底：页面隐藏 / 最小化时 rAF 会被节流甚至完全不触发，
 * 只等 rAF 会把挂载卡死；setTimeout 保证无论如何都能挂载。
 *
 * @param {() => void} fn 首帧后要执行的回调（幂等，只会跑一次）
 * @returns {void}
 */
function afterFirstPaint(fn) {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    fn();
  };
  // 非浏览器环境（没有 rAF）直接跑，别让挂载悬空
  if (typeof requestAnimationFrame !== 'function') { once(); return; }
  requestAnimationFrame(() => requestAnimationFrame(once));
  setTimeout(once, 250);
}

afterFirstPaint(() => {
  // 浏览器与桌面 Electron 的播放器模式是 'webrtc,mse,mjpeg'，首个 PC 构造很贵，
  // 预热能让真实播放器的构造降到 1ms（但总耗时不变、首画面不提前：只是把这次阻塞
  // 从挂载后的冻结挪到启动屏可见期间）；安卓壳（HAS_SHELL）与旧 Tauri（IS_TAURI）
  // 走 'mse,mjpeg' 不建 PC，跳过，避免低端平板白付构造开销。
  // 实验开关 settings.forceMse 开启时播放器同样不建 PC，预热也一并跳过（该模式才能
  // 真正把 PC 初始化从启动路径上去掉、提前首画面）。
  let forceMse = false;
  try {
    const s = JSON.parse(localStorage.getItem('imi.settings') || '{}');
    forceMse = !!(s && s.forceMse);
  } catch { /* localStorage 不可用或设置损坏：按默认关处理 */ }
  if (shouldWarmRtc({ hasShell: HAS_SHELL, isTauri: IS_TAURI, forceMse })) {
    try { warmWebRtc(); } catch { /* 预热失败绝不能影响挂载 */ }
  }
  createRoot(document.getElementById('root')).render(<App />);
});
