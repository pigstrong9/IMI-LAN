import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dropdown, Spinner } from '@heroui/react';
import VideoStreamElement, { pickPlayerMode } from '../player/VideoStreamElement.jsx';
import TimelineDrawer from './TimelineDrawer.jsx';
import EventDrawer from './EventDrawer.jsx';
import { goLive, isPlaybackCapable } from '../lib/playback.js';
import { IS_TAURI, HAS_SHELL, IS_TV } from '../lib/platform.js';
import { IconMute, IconVolume, IconShot, IconExpand, IconCamera, IconPause, IconPlay, IconTrash, IconZoom, IconPtz, IconMore } from './Icons.jsx';
import { snapshot } from '../lib/utils.js';
import { signalTip } from '../lib/signal.js';
import { getStill, rememberStill } from '../lib/stills.js';
import { registerCardVideo, unregisterCardVideo } from '../lib/liveVideos.js';
import { transcodeOn } from '../lib/transcode.js';
import { isDoorbellModel, secondaryStreamName, isFixedLensStreamName, LENS_ROLE } from '../lib/dualLens.js';
import { useApp } from '../state/AppContext.jsx';
import { usePtzProbe } from '../state/useAppEngine.js';
import { useZoom } from '../state/useZoom.js';
import { copyDiagnostic, explainStreamError, isAuthExpired, recordStreamError } from '../lib/diagnostics.js';
import ErrorHelp from './ErrorHelp.jsx';

const CONNECT_TIMEOUT_MS = 30000;
const SLOW_HINT_MS = 12000;

/** Codec the player is actually decoding (MSE mime or the WebRTC answer SDP). */
function playerCodec(el) {
  if (!el) return '';
  const mse = String(el.mseCodecs || '');
  if (/hvc1|hev1/i.test(mse)) return 'H265';
  if (/avc1/i.test(mse)) return 'H264';
  const sdp = el.pc?.remoteDescription?.sdp || '';
  if (/H265\/90000/.test(sdp)) return 'H265';
  if (/H264\/90000/.test(sdp)) return 'H264';
  return '';
}

// Waiting-for-picture placeholder: a theme-aware (light/dark) skeleton with the
// brand-coloured HeroUI spinner, shown until the stream paints its first frame.
// Only the `connecting` state spins / claims "正在连接…": after a failure or a
// timeout the skeleton keeps just the camera name (the error badge in the bar
// carries the retry action), so the tile never lies about a connection that is
// not happening.
function ConnectingPlaceholder({ name, connecting = true, slow = false }) {
  const hint = slow ? '较慢…' : '正在连接…';
  return (
    <div className={`card-connecting${connecting ? '' : ' card-connecting--quiet'}`} aria-hidden="true">
      {connecting && <Spinner size="lg" color="accent" />}
      <span className="card-connecting-name">{name}</span>
      {connecting && <span className="card-connecting-hint">{hint}</span>}
    </div>
  );
}

function Signal({ level = 0, ip = '', rate = null }) {
  const tip = signalTip(level, ip, rate);
  return (
    <span className="signal" title={tip}>
      {[1, 2, 3, 4, 5].map((i) => (
        <i key={i} className={i <= level ? 'on' : ''} style={{ height: 4 + i * 1.6 }} />
      ))}
    </span>
  );
}

function CameraCard({ camera, compact = false, wall = false, onOpen, onStateChange, onDelete, onQuality, onOpenPtz, onToggleLens, demo = false, recording = false }) {
  const { toast, state, dispatch } = useApp();
  const playerRef = useRef(null);
  const [status, setStatus] = useState('connecting'); // connecting | live | err | timeout
  const [errorText, setErrorText] = useState('');
  const [helpInfo, setHelpInfo] = useState(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [phoneNarrow, setPhoneNarrow] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [mode, setMode] = useState('');
  const [codec, setCodec] = useState('');
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const [signal, setSignal] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const audioOn = state.audioName === camera.name;
  const muted = !audioOn;
  // 壳里声音由 Dashboard 的 AudioBridge（纯音频 WebRTC）播放，MSE 播放器恒静音：
  // 这样开/关声音不会重建视频播放器，画面不会闪。
  const elementMuted = (HAS_SHELL || IS_TAURI) ? true : muted;
  const playerMode = pickPlayerMode({ isTauri: IS_TAURI, hasShell: HAS_SHELL, forceMse: !!state.settings.forceMse });
  const forceH264 = transcodeOn(state.streams);
  const paused = state.paused.has(camera.name);
  const quality = state.meta[camera.name]?.quality || state.settings.quality || 'sd';
  const lensMeta = state.meta[camera.name] || {};
  // Lens identity may be missing on a second client (meta is per-browser while
  // streams are engine-wide). Fall back to the stream name so the card never
  // treats a live fixed lens as a primary one — reconcileLensMeta normally
  // repairs meta, this is the render-time belt-and-braces.
  const fixedLens = lensMeta.lens_role === LENS_ROLE.FIXED || isFixedLensStreamName(camera.name);
  const ptzSpec = usePtzProbe(camera.name, { disabled: fixedLens });
  const ptzOk = !fixedLens && !!ptzSpec?.spec?.supported && Array.isArray(ptzSpec.spec.dirs) && ptzSpec.spec.dirs.length > 0;
  // Label must come from the same fact the action uses (streams), otherwise a
  // second client shows "启用第 2 镜头" and the click deletes the live stream.
  const secondLensOn = !fixedLens && !!state.streams?.[secondaryStreamName(camera.name)];
  // Device identity can come from the card row (parsed out of the producer URL)
  // even when meta has not been filled by a cloud sync yet — on a second client
  // meta only carries what reconcileLensMeta rebuilt.
  const lensDid = lensMeta.did || camera.did;
  const lensModel = lensMeta.model || camera.model;
  const lensCapable = !demo && !fixedLens && !isDoorbellModel(lensModel)
    && !!(lensDid && lensModel)
    && !!(lensMeta.src || camera.src || state.streamUrls?.[camera.name]);

  const [zoomOn, setZoomOn] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [timelinePlayback, setTimelinePlayback] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);
  const timelineNameRef = useRef('');
  const timelinePlaybackRef = useRef(false);
  timelinePlaybackRef.current = timelinePlayback;
  const {
    surfaceRef: zoomSurfaceRef,
    targetRef: zoomTargetRef,
    zoomed: cardZoomed,
    scale: zoomScale,
    hudVisible: zoomHudVisible,
    zoomBy,
    reset: zoomReset,
  } = useZoom(zoomOn, { onExit: () => setZoomOn(false) });

  const toggleZoom = () => {
    setZoomOn((prev) => {
      const next = !prev;
      if (next) toast('缩放模式：滚轮/双指缩放，拖动平移，双击复位并退出（平时可 Ctrl+滚轮缩放、Ctrl+拖动平移）');
      return next;
    });
  };

  const displayName = state.meta[camera.name]?.name || camera.name;
  const cardMeta = state.meta[camera.name];
  const togglePause = () => dispatch({ type: 'paused', name: camera.name, add: !paused });

  // 1-window card entries: SD playback and cloud events without opening the
  // full-screen Viewer first. Hidden in compact grids / wall mode.
  const timelineCapable = !demo && !compact && !wall && isPlaybackCapable(camera, cardMeta);
  const eventCapable = !demo && !compact && !wall && !!state.user && !!state.region && !!cardMeta?.did;

  const returnCardToLive = useCallback(() => {
    const target = timelineNameRef.current;
    if (!timelinePlaybackRef.current || !target) return;
    timelinePlaybackRef.current = false;
    setTimelinePlayback(false);
    goLive(target).catch(() => {});
  }, []);
  const closeCardTimeline = useCallback(() => {
    returnCardToLive();
    setTimelineOpen(false);
  }, [returnCardToLive]);
  const openCardTimeline = useCallback(() => {
    setEventsOpen(false);
    timelineNameRef.current = camera.name;
    setTimelineOpen(true);
  }, [camera.name]);
  const closeCardEvents = useCallback(() => setEventsOpen(false), []);
  const openCardEvents = useCallback(() => {
    closeCardTimeline();
    setEventsOpen(true);
  }, [closeCardTimeline]);
  const openFullscreen = useCallback((...args) => {
    closeCardTimeline();
    setEventsOpen(false);
    onOpen?.(...args);
  }, [closeCardTimeline, onOpen]);

  useEffect(() => () => {
    const target = timelineNameRef.current;
    if (timelinePlaybackRef.current && target) {
      timelinePlaybackRef.current = false;
      goLive(target).catch(() => {});
    }
  }, []);

  const cardNameRef = useRef(camera.name);
  useEffect(() => {
    if (cardNameRef.current !== camera.name) {
      closeCardTimeline();
      setEventsOpen(false);
      cardNameRef.current = camera.name;
    }
  }, [camera.name, closeCardTimeline]);

  useEffect(() => {
    if (compact || wall) {
      closeCardTimeline();
      setEventsOpen(false);
    }
  }, [compact, wall, closeCardTimeline]);

  // 进入大屏统一要求双击：桌面用 dblclick，触屏「快速点两下」。
  // 原先触屏单击即打开，滚动列表时手指一滑就跳进全屏查看器；README 与落地页
  // 一直写的是「双击任意画面进入大屏」，这里按文档口径收敛手势。
  // 触屏走 touchstart/touchend 自行配对，不用合成 click：WebView 里 dblclick
  // 不可靠，click 还可能被双指缩放/双击缩放吞掉（.card-media 已加
  // touch-action:manipulation 关掉双击缩放）。
  const DOUBLE_TAP_MS = 320;
  const TAP_MOVE_PX = 12;
  const TAP_LONG_MS = 400;
  const lastTapRef = useRef(0);
  const openedAtRef = useRef(0);
  const openFromSurface = (e) => {
    if (zoomOn || cardZoomed) return;
    if (e?.target?.closest?.('button, .card-actions, .paused-mask, .zoom-hud')) return;
    // 触屏双击已经打开过：忽略浏览器随后补发的 dblclick，避免重复进入。
    if (Date.now() - openedAtRef.current < 500) return;
    openedAtRef.current = Date.now();
    openFullscreen(camera, 'surface');
  };
  const touchStartRef = useRef(null);
  const handleTouchStart = (e) => {
    const t = e.touches?.[0];
    touchStartRef.current = t ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
  };
  const handleTouchEnd = (e) => {
    if (zoomOn || cardZoomed) return;
    if (e?.target?.closest?.('button, .card-actions, .paused-mask, .zoom-hud')) return;
    const s = touchStartRef.current;
    touchStartRef.current = null;
    if (!s) return;
    const t = e.changedTouches?.[0];
    const multiTouch = (e.touches?.length || 0) > 0 || (e.changedTouches?.length || 0) > 1;
    const travelled = t ? Math.hypot(t.clientX - s.x, t.clientY - s.y) : 0;
    // 拖动（滚动列表 / 平移画面）、长按、双指都不算点击。
    if (multiTouch || travelled > TAP_MOVE_PX || Date.now() - s.at > TAP_LONG_MS) {
      lastTapRef.current = 0;
      return;
    }
    const now = Date.now();
    if (now - lastTapRef.current < DOUBLE_TAP_MS) {
      lastTapRef.current = 0;
      openFromSurface(e);
      return;
    }
    lastTapRef.current = now;
  };

  const retry = useCallback(() => {
    setReady(false);
    setSlow(false);
    setStatus('connecting');
    setErrorText('');
    setHelpInfo(null);
    setHelpOpen(false);
    setCodec('');
    setAttempt((n) => n + 1);
  }, []);

  const handleStatus = useCallback((text) => {
    if (!text) return;
    const info = explainStreamError(text);
    recordStreamError(info.code);
    setHelpInfo(info);
    setStatus('err');
    setSlow(false);
    setErrorText(String(text));
    setReady(false);
    setCodec('');
    unregisterCardVideo(camera.name, playerRef.current?.video);
    // 凭据失效只能靠扫码恢复：通知 Dashboard 弹登录框（全局去重）。
    // 同账号多摄像头会先后失败，事件本身由 Dashboard 侧节流。
    if (isAuthExpired(info)) {
      window.dispatchEvent(new CustomEvent('imi-auth-expired', { detail: { name: camera.name } }));
    }
  }, [camera.name]);

  const handleMode = useCallback((text) => {
    const m = String(text || '').toUpperCase();
    setMode(m === 'LOADING' ? '' : m);
    setCodec(playerCodec(playerRef.current?.el));
  }, []);

  const handleReady = useCallback(() => {
    setReady(true);
    setSlow(false);
    setStatus('live');
    setErrorText('');
    setHelpInfo(null);
    setCodec(playerCodec(playerRef.current?.el));
    const v = playerRef.current?.video;
    if (v) {
      registerCardVideo(camera.name, v);
      try { rememberStill(camera.name, v); } catch { /* noop */ }
    }
  }, [camera.name]);

  const handleError = useCallback((raw) => {
    // raw 由 VideoStreamElement 传 MediaError 文本（如 MEDIA_ERR_DECODE codecs=hvc1...）。
    // 之前写死「播放器加载失败」，把所有解码/网络错误都吞成 E-200。
    const text = String(raw || '').trim() || '播放器加载失败';
    const info = explainStreamError(text);
    recordStreamError(info.code);
    setHelpInfo(info);
    setStatus('err');
    setSlow(false);
    setErrorText(text);
    setReady(false);
    setCodec('');
    unregisterCardVideo(camera.name, playerRef.current?.video);
  }, [camera.name]);

  // Unregister the live video handle on unmount. (The old "save the final frame"
  // here was dead code: React detaches refs before passive cleanup, so
  // playerRef.current is already null; the 4s sampler + pagehide listener below
  // are the actual capture paths.)
  useEffect(() => () => {
    unregisterCardVideo(camera.name, playerRef.current?.video);
  }, [camera.name]);

  // Keep the cached cover close to the live picture: sample while playing and
  // on pagehide, so a reload (or a later reconnect) shows the *final* frame
  // rather than the frozen frame from when the stream first became ready.
  useEffect(() => {
    if (!ready || paused || demo) return undefined;
    const capture = () => {
      const v = playerRef.current?.video;
      if (v && v.videoWidth) {
        try { rememberStill(camera.name, v); } catch { /* noop */ }
      }
    };
    const timer = setInterval(capture, 4000);
    window.addEventListener('pagehide', capture);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', capture);
    };
  }, [ready, paused, demo, camera.name]);

  // Pausing unmounts the player; resuming must start from "connecting", not
  // keep the previous LIVE badge.
  const prevPaused = useRef(paused);
  useEffect(() => {
    if (prevPaused.current === paused) return;
    prevPaused.current = paused;
    unregisterCardVideo(camera.name);
    setReady(false);
    setStatus('connecting');
    setErrorText('');
    setHelpInfo(null);
    setHelpOpen(false);
    setCodec('');
    if (!paused) setAttempt((n) => n + 1);
  }, [paused, camera.name]);

  // 运行期切换播放模式（设置里的「MSE 播放（实验）」开关）时，VideoStreamElement 会
  // 因 mode 依赖变化重建，但 ready/status 不会自动复位 —— 旧状态会让卡片在重连的
  // 0.5~3s 内继续显示 LIVE 徽标 + 空白舞台（骨架/封面都被 ready 挡住）。这里复位成
  // 「连接中」，让占位/转圈重新出现，直到新播放器 onReady。
  const playerModeRef = useRef(playerMode);
  useEffect(() => {
    if (playerModeRef.current === playerMode) return;
    playerModeRef.current = playerMode;
    unregisterCardVideo(camera.name);
    setReady(false);
    setStatus('connecting');
    setSlow(false);
    setErrorText('');
    setHelpInfo(null);
    setHelpOpen(false);
    setCodec('');
    setMode('');
  }, [playerMode, camera.name]);

  // Report live state up so the sidebar/status bar reflect reality.
  useEffect(() => {
    onStateChange?.(camera.name, paused ? 'paused' : status);
  }, [status, camera.name, paused, onStateChange]);

  // First-load timeout + automatic retry with backoff (legacy card had the
  // same behaviour; before this the badge stayed on "连接中" forever).
  useEffect(() => {
    if (paused || status === 'live') { setSlow(false); return undefined; }
    if (status === 'connecting') {
      const slowTimer = setTimeout(() => setSlow(true), SLOW_HINT_MS);
      const t = setTimeout(() => setStatus('timeout'), CONNECT_TIMEOUT_MS);
      return () => { clearTimeout(slowTimer); clearTimeout(t); };
    }
    setSlow(false);
    // 帮助弹窗打开时暂停自动重试：retry() 会关闭弹窗，用户正在看 E-201
    // 的修复入口时不能被定时器抢走。关掉弹窗后 effect 重跑，重试继续。
    if (helpOpen) return undefined;
    const delay = Math.min(30000, 5000 * 2 ** Math.min(attempt, 3));
    const t = setTimeout(retry, delay);
    return () => clearTimeout(t);
  }, [status, attempt, retry, paused, helpOpen]);

  // Reset the local state whenever a new player instance is created.
  useEffect(() => {
    if (attempt === 0) return;
    setReady(false);
    setStatus('connecting');
    setErrorText('');
    setHelpInfo(null);
    setCodec('');
  }, [attempt]);

  // Live bitrate / signal from the engine EMA tick.
  const [rate, setRate] = useState(null);
  useEffect(() => {
    const onSignal = (ev) => {
      if (ev.detail.name !== camera.name) return;
      setSignal(ev.detail.level);
      setRate(ev.detail.rate);
    };
    window.addEventListener('imi-signal', onSignal);
    return () => window.removeEventListener('imi-signal', onSignal);
  }, [camera.name]);

  const doSnapshot = () => {
    const video = playerRef.current?.video;
    if (!video) { toast('画面还没准备好', true); return; }
    snapshot(video, displayName, toast);
  };

  const toggleMute = () => {
    dispatch({ type: 'audio', name: audioOn ? null : camera.name });
  };

  // The player always negotiates audio, so switching the exclusive source only
  // flips `video.muted` — no reconnect. Re-apply after a (re)created player is
  // ready, because go2rtc may auto-mute when autoplay is initially blocked.
  useEffect(() => {
    const v = playerRef.current?.video;
    if (v) v.muted = elementMuted;
  }, [elementMuted, ready, camera.name]);

  const shownError = status === 'timeout'
    ? explainStreamError('i/o timeout')
    : (helpInfo || explainStreamError(errorText));

  // Phones hide the .card-sub help link (≤640px), so the error pill becomes the
  // guided-help entry there; ErrorHelp carries its own 重试. Subscribed instead
  // of read at render time so the behavior flips live with the CSS breakpoint.
  useEffect(() => {
    if (typeof matchMedia === 'undefined') return undefined;
    const mq = matchMedia('(max-width: 640px) and (pointer: coarse)');
    const sync = (e) => setPhoneNarrow(e.matches);
    sync(mq);
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  const openErrorHelp = () => { setHelpInfo(shownError); setHelpOpen(true); };

  const badge = paused
    ? <span className="state-pill">已暂停</span>
    : status === 'live'
    ? (compact ? null : <span className="live-pill"><i />LIVE</span>)
    : status === 'err' || status === 'timeout'
      ? (
        <button
          type="button"
          className="state-pill err"
          title={`${errorText || '连接超时'}，${phoneNarrow ? '点击查看处理步骤' : '点击重试'}`}
          onClick={phoneNarrow ? openErrorHelp : retry}
        >
          {status === 'timeout' ? '超时' : '失败'}
        </button>
      )
      : (
        <span className="state-pill wait">
          <Spinner size="sm" color="current" className="state-pill-spinner" aria-label="正在连接" />
          {slow ? '较慢…' : '连接中'}
        </span>
      );

  const onMoreAction = (key) => {
    const act = String(key);
    if (act === 'ptz') onOpenPtz?.(camera);
    else if (act === 'shot') doSnapshot();
    else if (act === 'zoom') toggleZoom();
    else if (act === 'lens') onToggleLens?.(camera);
    else if (act === 'delete') onDelete?.(camera);
  };

  // TV: the video surface itself is a D-pad stop; OK opens the fullscreen viewer.
  const tvMedia = IS_TV ? {
    tabIndex: 0,
    role: 'button',
    'aria-label': `打开 ${displayName}`,
    onKeyDown: (e) => {
      if (e.target !== e.currentTarget) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      openFullscreen(camera, 'surface');
    },
  } : {};

  // Wall mode must always show the complete frame. Cropping a tile hides exactly
  // what the wall exists to show, so it is exempt from the `display: fill` mode
  // (previously `&& !wall` forced cover and every tile was centre-cropped).
  const containMedia = wall || state.settings.display === 'fit';
  // Only "connecting" gets the spinner / "正在连接…" copy; err / timeout keep
  // the plain skeleton so a failed stream never looks like it is still retrying.
  const waiting = status === 'connecting';
  // Cover shown until the recreated player paints its first frame — after a
  // reload / app restart this comes back from localStorage (last frame before
  // the stream went away).
  const still = !ready && !paused ? getStill(camera.name) : '';

  return (
    <article className={`camera-card${status === 'live' ? ' live' : ''}${paused ? ' paused' : ''}`} data-name={camera.name}>
      <div ref={zoomSurfaceRef} className="card-media" {...tvMedia} onDoubleClick={openFromSurface}
        onTouchStart={handleTouchStart} onTouchEnd={handleTouchEnd}>
        <div ref={zoomTargetRef} className="card-zoom-surface">
          {!demo && !paused && (
            <VideoStreamElement
              ref={playerRef}
              className="player-host"
              name={camera.name}
              mode={playerMode}
              media="video,audio"
              forceH264={forceH264}
              muted={elementMuted}
              visibilityCheck={state.settings.keepAlive === false}
              contain={containMedia}
              reloadKey={`${attempt}:${state.reloadEpoch || 0}`}
              onStatus={handleStatus}
              onMode={handleMode}
              onReady={handleReady}
              onError={handleError}
            />
          )}
          {!ready && !paused && still && <img className="card-still" src={still} alt="" />}
          {!ready && !paused && still && waiting && (
            <div className="card-still-chip" aria-hidden="true">
              <Spinner size="sm" color="current" />
              <span>{slow ? '较慢…' : '正在连接…'}</span>
            </div>
          )}
          {!ready && !paused && !still && (
            <ConnectingPlaceholder name={displayName} connecting={waiting} slow={slow} />
          )}
        </div>
        {paused && (
          <div className="paused-mask">
            <button type="button" className="paused-play" aria-label="继续播放" onClick={togglePause}><IconPlay size={26} /></button>
            <span>已暂停</span>
          </div>
        )}
        {zoomHudVisible && (
          <div className="zoom-hud card-zoom-hud" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
            <button type="button" aria-label="缩小" onClick={() => zoomBy(1 / 1.25)}>−</button>
            <button type="button" aria-label="复位" className={!cardZoomed ? 'at-fit' : ''} onClick={() => { zoomReset(); setZoomOn(false); }}>{Math.round(zoomScale * 100)}%</button>
            <button type="button" aria-label="放大" onClick={() => zoomBy(1.25)}>+</button>
          </div>
        )}
      </div>

      <div className="card-bar" style={wall ? { display: 'none' } : undefined}>
        <div className="card-info">
          <div className="card-title" title={[displayName, camera.ip ? `IP ${camera.ip}` : '', mode, codec].filter(Boolean).join(' · ')}>
            {compact && status === 'live' && !paused && <i className="card-live-dot" aria-label="在线" />}
            {recording && <i className="card-rec-dot" aria-label="录制中" title="录制中" />}
            <b>{displayName}</b>
            {(status === 'err' && errorText) || status === 'timeout' ? (
              // 卡栏只放一个固定宽度的错误码徽标：完整原因/步骤在弹窗里看，
              // 挤压标题或被裁成「E-201 摄像头无响应 ·…」都不再出现。
              <button type="button" className="card-sub err mono help-link"
                aria-label={`${shownError.code} ${shownError.short}，查看详情`}
                title={`${shownError.title}：${shownError.reason}\n点击查看详情与处理步骤`}
                onClick={() => { setHelpInfo(shownError); setHelpOpen(true); }}>
                {shownError.code}
                {!compact && <span className="card-sub-label">{shownError.short}</span>}
              </button>
            ) : (
              <span className="card-ip mono">{camera.ip || ''}</span>
            )}
          </div>
          {badge}
        </div>
        <span className="card-meta mono">
          <Signal level={signal} ip={camera.ip} rate={rate} />
        </span>
        <span className="card-actions">
          <button type="button" title={paused ? '继续播放' : '暂停'} aria-label={paused ? '继续播放' : '暂停'} onClick={togglePause}>
            {paused ? <IconPlay size={14} /> : <IconPause size={14} />}
          </button>
          <button type="button" className="quality-tool" title="切换画质" aria-label="切换画质"
            onClick={() => onQuality?.(camera, quality === 'hd' ? 'sd' : 'hd')}>
            {quality === 'hd' ? '高清' : '流畅'}
          </button>
          <button type="button" title={muted ? '开启声音' : '静音'} aria-label={muted ? '开启声音' : '静音'} onClick={toggleMute}>
            {muted ? <IconMute size={14} /> : <IconVolume size={14} />}
          </button>
          {!compact && (
            <>
              <button type="button" title="截图" aria-label="截图" onClick={doSnapshot}><IconShot size={14} /></button>
              <button type="button" title="缩放/平移（平时可 Ctrl+滚轮缩放）" aria-label="缩放/平移" aria-pressed={zoomOn}
                className={zoomOn ? 'on' : ''} onClick={toggleZoom}><IconZoom size={14} /></button>
              {ptzOk && (
                <button type="button" title="云台控制" aria-label="云台控制" onClick={() => onOpenPtz?.(camera)}><IconPtz size={14} /></button>
              )}
              {timelineCapable && (
                <button type="button" title="回看 SD 卡录像" aria-label="回看 SD 卡录像" aria-pressed={timelineOpen}
                  className={timelineOpen ? 'on' : ''} onClick={openCardTimeline}>
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" strokeLinecap="round" /></svg>
                </button>
              )}
              {eventCapable && (
                <button type="button" title="云端事件" aria-label="云端事件" aria-pressed={eventsOpen}
                  className={eventsOpen ? 'on' : ''} onClick={openCardEvents}>
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M6 9a6 6 0 0 1 12 0c0 4 1.4 5.4 2 6H4c.6-.6 2-2 2-6Z" strokeLinejoin="round" /><path d="M9.5 19a2.5 2.5 0 0 0 5 0" strokeLinecap="round" /></svg>
                </button>
              )}
            </>
          )}
          <button type="button" title="全屏查看" aria-label="全屏查看" onClick={() => openFullscreen(camera, 'button')}><IconExpand size={14} /></button>
          {!compact && lensCapable && (
            <button type="button" title={secondLensOn ? '关闭第 2 镜头' : '启用第 2 镜头'}
              aria-label={secondLensOn ? '关闭第 2 镜头' : '启用第 2 镜头'}
              onClick={() => onToggleLens?.(camera)}><IconCamera size={14} /></button>
          )}
          {compact ? (
            <Dropdown>
              <Dropdown.Trigger className="card-more-btn" aria-label="更多操作" title="更多操作">
                <IconMore size={14} />
              </Dropdown.Trigger>
              <Dropdown.Popover placement="top end">
                <Dropdown.Menu aria-label="更多操作" onAction={onMoreAction}>
                  {ptzOk && (
                    <Dropdown.Item id="ptz" textValue="云台控制">
                      <span className="card-menu-item"><IconPtz size={14} />云台控制</span>
                    </Dropdown.Item>
                  )}
                  <Dropdown.Item id="shot" textValue="截图">
                    <span className="card-menu-item"><IconShot size={14} />截图</span>
                  </Dropdown.Item>
                  <Dropdown.Item id="zoom" textValue={zoomOn ? '退出缩放' : '缩放/平移'}>
                    <span className="card-menu-item"><IconZoom size={14} />{zoomOn ? '退出缩放' : '缩放/平移'}</span>
                  </Dropdown.Item>
                  {lensCapable && (
                    <Dropdown.Item id="lens" textValue={secondLensOn ? '关闭第 2 镜头' : '启用第 2 镜头'}>
                      <span className="card-menu-item">
                        <IconCamera size={14} />{secondLensOn ? '关闭第 2 镜头' : '启用第 2 镜头'}
                      </span>
                    </Dropdown.Item>
                  )}
                  <Dropdown.Item id="delete" textValue="删除摄像头" variant="danger">
                    <span className="card-menu-item danger"><IconTrash size={14} />删除摄像头</span>
                  </Dropdown.Item>
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown>
          ) : (
            <button type="button" title="删除摄像头" aria-label="删除摄像头" onClick={() => onDelete?.(camera)}><IconTrash size={14} /></button>
          )}
        </span>
      </div>
      {helpOpen && helpInfo && createPortal(
        // 挂到 body：卡片自身是 overflow:hidden，悬停还有 translateY(-2px)，
        // fixed 子元素会被这张卡片当作包含块并被裁掉——弹窗看起来就像「塞在
        // 小窗口里」。门户到 body 后才是真正的全屏弹层。
        <ErrorHelp
          info={helpInfo}
          cameraName={displayName}
          diagnosing={diagnosing}
          onClose={() => setHelpOpen(false)}
          onRetry={retry}
          onRelogin={isAuthExpired(shownError) ? () => {
            setHelpOpen(false);
            window.dispatchEvent(new CustomEvent('imi-relogin'));
          } : null}
          onDiagnose={async () => {
            setDiagnosing(true);
            await copyDiagnostic(state, toast);
            setDiagnosing(false);
          }}
        />,
        document.body,
      )}
      {timelineCapable && (
        <TimelineDrawer
          isOpen={timelineOpen}
          onClose={closeCardTimeline}
          name={camera.name}
          displayName={displayName}
          onPlaybackChange={setTimelinePlayback}
        />
      )}
      {eventCapable && createPortal(
        <EventDrawer
          isOpen={eventsOpen}
          onClose={closeCardEvents}
          name={camera.name}
          displayName={displayName}
          userID={state.user}
          region={state.region}
          meta={cardMeta}
        />,
        document.body,
      )}
    </article>
  );
}

// Memoized so a parent re-render doesn't redraw the whole grid; context
// updates (muted/paused/meta) still reach each card through useApp().
export default React.memo(CameraCard);
