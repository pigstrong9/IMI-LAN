import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { whenDefinedWithTimeout } from '../lib/domReady.js';

// Ensure the custom element is defined. video-stream.js imports video-rtc.js
// itself and calls customElements.define('video-stream', ...). This module is
// served verbatim from public/ (copied from web/ — do NOT modify that file).
//
// Vite forbids importing public/ files from source (even dynamic import): they
// are copied as-is and must be referenced via a script tag, exactly like the
// legacy index.html did. Injecting <script type="module"> works in both dev
// and production and preserves the original load semantics.
/** Reuse the release cache-busting stamp from index.html's app.js reference. */
function appAssetVersion() {
  try {
    const entry = Array.from(document.scripts).find((s) => /(^|\/)app\.js(\?|$)/.test(s.src));
    return entry ? (new URL(entry.src).searchParams.get('v') || '') : '';
  } catch {
    return '';
  }
}

let loadPromise = null;
// 等元素注册的上限：video-stream.js onload 但 video-rtc.js 取不到/求值失败时
// whenDefined 永不 resolve（顶层 await import 失败仍只触发 load、不触发 error）。
// 超时后清掉 loadPromise 并 reject，让上层走既有的 onError('player-ready-failed')
// 错误态，且下一次重试可以重新注入脚本，而不是整页刷新。
const REGISTER_TIMEOUT_MS = 8000;

// Owners of the global H.264-only flag (one entry per mounted video player).
// video-rtc.js reads window.IMI_FORCE_H264 when negotiating codecs.
const forceH264Owners = new Map();

function ensureRegistered() {
  if (typeof customElements === 'undefined') return Promise.resolve();
  if (customElements.get('video-stream')) return Promise.resolve();
  if (loadPromise) return loadPromise;

  loadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.type = 'module';
    const v = appAssetVersion();
    script.src = './video-stream.js' + (v ? '?v=' + encodeURIComponent(v) : '');
    script.onload = () => {
      if (customElements.get('video-stream')) {
        resolve();
        return;
      }
      // video-stream.js 用顶层 await 动态 import video-rtc.js；Chromium/Electron
      // 在顶层 await 完成前就可能触发 <script type=module> 的 load 事件，此时元素
      // 尚未注册。直接 createElement 会拿到未升级元素，el.src 变成普通属性、
      // onconnect 永不触发，画面会一直停在「连接中」。必须等 whenDefined 真正注册。
      // whenDefined 对合法名字永不 reject，且 TLA 失败时 onerror 不会触发，所以
      // 必须带超时：失败时复位 loadPromise，后续重试才能重新注入 <script>。
      whenDefinedWithTimeout(customElements, 'video-stream', REGISTER_TIMEOUT_MS).then(
        resolve,
        (err) => {
          loadPromise = null;
          reject(err);
        },
      );
    };
    script.onerror = () => {
      loadPromise = null;
      reject(new Error('failed to load video-stream.js'));
    };
    document.head.appendChild(script);
  });
  return loadPromise;
}

/**
 * React wrapper around go2rtc's <video-stream> custom element.
 *
 * Mirrors `makePlayer()` in the legacy web/app.js line-for-line:
 *  - mode / media / visibilityCheck / pcConfig are set BEFORE attach
 *  - src is set in a microtask after attach (connectedCallback creates <video>)
 *  - a 30ms poll waits for el.video, applies configure(), stops at 3s
 *  - destroy calls dispose() then removes the node
 *
 * Callback props are read through refs so a re-render never leaves a stale
 * closure on the element's event listeners.
 */
const VideoStreamElement = forwardRef(function VideoStreamElement(
  {
    name,
    mode,
    media = 'video,audio',
    muted = true,
    visibilityCheck = false,
    contain = false,
    reloadKey = 0,
    forceH264 = false,
    onConfigure,
    onReady,
    onError,
    onStatus,
    onMode,
    className,
    style,
  },
  ref,
) {
  const hostRef = useRef(null);
  const elRef = useRef(null);
  const apiRef = useRef(null);
  const [bgSleeping, setBgSleeping] = useState(false);

  // Latest props in refs — listeners are bound once and must not capture stale state.
  const cb = useRef({});
  cb.current = {
    muted, contain,
    onConfigure, onReady, onError, onStatus, onMode,
  };

  useImperativeHandle(ref, () => ({
    get el() { return elRef.current; },
    get video() { return elRef.current?.video ?? null; },
    destroy: () => apiRef.current?.destroy(),
  }), []);

  // Background sleep/wake: dispose detaches <video-stream> from the DOM, so we
  // toggle state and let the mount effect cleanly tear down and recreate it.
  useEffect(() => {
    const onBg = (ev) => setBgSleeping(!!ev.detail?.sleeping);
    window.addEventListener('imi-bg', onBg);
    return () => window.removeEventListener('imi-bg', onBg);
  }, []);

  // Update object-fit in place without tearing down the active stream.
  useEffect(() => {
    const v = elRef.current?.video;
    if (v) v.style.objectFit = contain ? 'contain' : 'cover';
  }, [contain]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !name || bgSleeping) return undefined;
    const owner = media.includes('video') ? {} : null;
    if (owner) {
      // Several players can be mounted at once; keep the global flag true
      // while *any* of them needs the H.264-only codec list, and restore it
      // when the last one goes away.
      forceH264Owners.set(owner, !!forceH264);
      window.IMI_FORCE_H264 = [...forceH264Owners.values()].some(Boolean);
    }

    let cancelled = false;

    const setup = async () => {
      // Element must be upgraded before we create it, otherwise `src` would be
      // a plain DOM attribute and connectedCallback would never open a stream.
      try {
        await ensureRegistered();
      } catch (e) {
        // Without the upgrade the card would sit on "连接中" forever: no
        // <video>, configure() never runs, and no error event ever fires.
        console.error('[VideoStreamElement]', e);
        if (!cancelled) cb.current.onError?.('player-ready-failed');
        return;
      }
      if (cancelled) return;

      const el = document.createElement('video-stream');
      elRef.current = el;

      // Legacy makePlayer defaults (platform override passed via `mode` prop).
      el.mode = mode || 'webrtc,mse,mjpeg';
      el.media = media;
      el.visibilityCheck = visibilityCheck;
      el.visibilityThreshold = 0.02;
      el.background = false;
      el.pcConfig = {
        bundlePolicy: 'max-bundle',
        iceServers: [],
        sdpSemantics: 'unified-plan',
      };
      // The host <video-stream> is an inline custom element; percentage
      // dimensions collapse when the flex/absolute chain above it has no
      // definite height. Pin it to the host div instead.
      el.style.display = 'block';
      el.style.position = 'absolute';
      el.style.inset = '0';
      el.style.width = '100%';
      el.style.height = '100%';

      const alive = () => !cancelled;

      const handleStatus = (ev) => { if (alive()) cb.current.onStatus?.(ev.detail); };
      const handleMode = (ev) => { if (alive()) cb.current.onMode?.(ev.detail); };
      el.addEventListener('playstatus', handleStatus);
      el.addEventListener('playmode', handleMode);

      let configured = false;
      const configure = () => {
        if (!alive() || configured) return false;
        const v = el.video;
        if (!v) return false;
        configured = true;

        const c = cb.current;
        v.controls = false;
        v.muted = c.muted !== false;
        c.onConfigure?.(v);
        v.playsInline = true;
        v.autoplay = true;
        v.style.objectFit = c.contain ? 'contain' : 'cover';
        // Transparent so the connecting-state placeholder behind the player
        // remains visible until real frames arrive (legacy used opaque #05080b).
        v.style.background = 'transparent';

        v.addEventListener('loadeddata', () => { if (alive()) cb.current.onReady?.(); });
        v.addEventListener('playing', () => { if (alive()) cb.current.onReady?.(); });
        v.addEventListener('error', () => {
            if (!alive()) return;
            // MDN MediaError.code — 保留可读文本，让上层能区分解码失败与网络失败，
            // 而不是统一显示「播放器加载失败」坠入 E-200。
            const names = { 1: 'MEDIA_ERR_ABORTED', 2: 'MEDIA_ERR_NETWORK', 3: 'MEDIA_ERR_DECODE', 4: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
            const code = v.error?.code;
            const codecs = el.mseCodecs || '';
            cb.current.onError?.(`${names[code] || 'MEDIA_ERR_UNKNOWN'}${codecs ? ` codecs=${codecs}` : ''}`);
        });
        v.addEventListener('stalled', () => {});
        // A re-attached player may already carry frames; don't wait for an
        // event that will never fire again.
        if (v.readyState >= 2 && v.videoWidth > 0) cb.current.onReady?.();
        return true;
      };

      let wait = 0;
      let waitCap = 0;

      apiRef.current = {
        el,
        get video() { return el.video; },
        destroy() {
          if (cancelled) return;
          cancelled = true;
          clearInterval(wait);
          clearTimeout(waitCap);
          el.removeEventListener('playstatus', handleStatus);
          el.removeEventListener('playmode', handleMode);
          try { el.dispose?.(); } catch { /* noop */ }
          if (el.parentNode) el.remove();
        },
      };

      // Attach so connectedCallback runs and creates <video>. Configure
      // immediately when available; fall back to polling only if delayed.
      host.appendChild(el);
      if (!configure()) {
        wait = setInterval(() => {
          if (!alive() || configure()) { clearInterval(wait); wait = 0; }
        }, 30);
        waitCap = setTimeout(() => { clearInterval(wait); wait = 0; }, 3000);
      }
      const setSrc = () => { if (alive()) el.src = '/api/ws?src=' + encodeURIComponent(name); };
      queueMicrotask(setSrc);
    };

    setup();

    return () => {
      // destroy() bails out when `cancelled` is already true, so it must run
      // first: otherwise the old element is never disposed and keeps streaming
      // (audio included) alongside the recreated one.
      apiRef.current?.destroy();
      cancelled = true;
      apiRef.current = null;
      elRef.current = null;
      if (owner) {
        forceH264Owners.delete(owner);
        window.IMI_FORCE_H264 = [...forceH264Owners.values()].some(Boolean);
      }
    };
    // Recreate the player when the stream identity, transport, media tracks,
    // background sleep state, or an explicit retry changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, mode, media, reloadKey, visibilityCheck, bgSleeping, forceH264]);

  return <div ref={hostRef} className={className} style={{ width: '100%', height: '100%', ...style }} />;
});

export default VideoStreamElement;

/**
 * Platform-aware mode picker, extracted from makePlayer:
 * shell WebViews (Android) must skip WebRTC (tablet MSE-channel issue), so
 * they start at MSE with MJPEG fallback. isTauri is vestigial — see platform.js.
 * forceMse is the experimental desktop/browser switch (settings.forceMse):
 * when on, skip WebRTC entirely and use the same 'mse,mjpeg' chain as the
 * Android shell, so first-frame latency can be compared without the ~1.8s
 * first RTCPeerConnection construction. Defaults to off.
 */
export function pickPlayerMode({ isTauri = false, hasShell = false, forceMse = false } = {}) {
  return (isTauri || hasShell || forceMse) ? 'mse,mjpeg' : 'webrtc,mse,mjpeg';
}
