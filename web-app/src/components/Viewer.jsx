import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Spinner } from '@heroui/react';
import VideoStreamElement, { pickPlayerMode } from '../player/VideoStreamElement.jsx';
import PtzPad from './PtzPad.jsx';
import TimelineDrawer from './TimelineDrawer.jsx';
import EventDrawer from './EventDrawer.jsx';
import { goLive, isPlaybackCapable, fetchTimeline } from '../lib/playback.js';
import { IS_TAURI, IS_PHONE, IS_TV, HAS_SHELL, setNativeFullscreen, exitWebFullscreen, requestWebFullscreen, holdLandscape } from '../lib/platform.js';
import { snapshot, download, safeFile, stamp } from '../lib/utils.js';
import { getStill, rememberStill } from '../lib/stills.js';
import { getCardVideo } from '../lib/liveVideos.js';
import { transcodeOn } from '../lib/transcode.js';
import { isFixedLensStreamName } from '../lib/dualLens.js';
import { useApp } from '../state/AppContext.jsx';
import { usePtzProbe } from '../state/useAppEngine.js';
import { useZoom } from '../state/useZoom.js';
import { IconMute, IconVolume, IconShot, IconCamera } from './Icons.jsx';
import { useModalFocus } from '../lib/useModalFocus.js';

function isCardVideoLive(v) {
  return !!(v && v.isConnected && v.readyState >= 2 && v.videoWidth > 0 && !v.paused && !v.ended);
}

function acquireCardStream(cardVideo, { muted, allowCapture }) {
  if (!isCardVideoLive(cardVideo)) return null;
  // 1) WebRTC MediaStream: zero-copy share directly with 0ms switch latency.
  if (typeof MediaStream !== 'undefined' && cardVideo.srcObject instanceof MediaStream) {
    const ms = cardVideo.srcObject;
    const hasVideo = ms.getVideoTracks().some((t) => t.readyState === 'live');
    const audioOk = muted || ms.getAudioTracks().some((t) => t.readyState === 'live');
    if (hasVideo && audioOk) return { stream: ms, owned: false, cardVideo };
    return null;
  }
  // 2) MSE <video> on desktop Chromium/Electron: captureStream() delivers live
  //    frames immediately without opening a new WebSocket or waiting for a keyframe.
  if (allowCapture && typeof cardVideo.captureStream === 'function') {
    try {
      const ms = cardVideo.captureStream();
      const hasVideo = ms.getVideoTracks().some((t) => t.readyState === 'live');
      const audioOk = muted || ms.getAudioTracks().some((t) => t.readyState === 'live');
      if (hasVideo && audioOk) return { stream: ms, owned: true, cardVideo };
      ms.getTracks().forEach((t) => t.stop());
    } catch { /* fall back to own player */ }
  }
  return null;
}

/**
 * Fullscreen single-camera viewer.
 * Mirrors openViewer/stepViewer/closeViewer and the global keydown handler.
 */
export default function Viewer({ cameras, initialIndex = 0, initialPtzOpen = false, initialChromeHidden = false, onClose, onQuality, onActiveChange, demo = false }) {
  const { state, toast, dispatch } = useApp();
  const forceH264 = transcodeOn(state.streams);
  const [index, setIndex] = useState(initialIndex);
  // Double-click entry starts immersive (hidden chrome); single taps toggle
  // chrome (2026-12-01 tablet feedback: 单击切换显隐). PTZ entry keeps chrome
  // so the pad is visible.
  const [chromeVisible, setChromeVisible] = useState(!initialChromeHidden || !!initialPtzOpen);
  const [live, setLive] = useState(demo);
  const [slow, setSlow] = useState(false);
  // 连接失败/超时（playstatus 错误文本或播放器 onError）：与 CameraCard 的 err 对齐，
  // 失败后停掉「正在连接…」并给重试入口，而不是让大屏无限转圈。
  const [errored, setErrored] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [ptzOpen, setPtzOpen] = useState(!!initialPtzOpen);
  const [zoomOn, setZoomOn] = useState(false);
  const {
    surfaceRef: zoomSurfaceRef,
    targetRef: zoomTargetRef,
    zoomed,
    scale: zoomScale,
    hudVisible: zoomHudVisible,
    zoomBy,
    reset: zoomReset,
  } = useZoom(zoomOn, { onExit: () => setZoomOn(false) });
  const [recording, setRecording] = useState(false);
  // SD-card playback (design §6.3): the drawer owns the timeline, Viewer owns
  // the open flag and the "back to live" handshake on close/switch.
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [timelinePlayback, setTimelinePlayback] = useState(false);
  const timelineNameRef = useRef('');
  const timelinePlaybackRef = useRef(false);
  timelinePlaybackRef.current = timelinePlayback;
  const stageRef = useRef(null);
  const bindStage = useCallback((node) => {
    stageRef.current = node;
    zoomSurfaceRef.current = node;
  }, [zoomSurfaceRef]);
  const playerRef = useRef(null);
  const mirrorVideoRef = useRef(null);
  const recorderRef = useRef(null);
  const tapRef = useRef(0);
  const webFsOwnedRef = useRef(false);
  const [fallbackFor, setFallbackFor] = useState('');
  // Native system PiP is unavailable in iOS Home Screen web apps (WebKit
  // bug 303885). Keep the viewer mounted but shrink it into an in-page
  // floating window instead of failing with a raw browser error.
  const [miniPlayer, setMiniPlayer] = useState(false);
  // Android 壳的系统级画中画（Activity.enterPictureInPictureMode）。
  // WebView 里没有 web PiP API，所以这是安卓端唯一「切到别的 App 也能看」的小窗。
  const [pipMode, setPipMode] = useState(false);
  // Mirrored in a ref so callbacks (event listeners) can read the current value
  // without re-subscribing on every toggle.
  const miniRef = useRef(false);
  miniRef.current = miniPlayer;

  const safeIndex = cameras.length ? Math.min(Math.max(0, index), cameras.length - 1) : 0;
  const camera = cameras[safeIndex];
  const muted = state.audioName !== camera?.name;
  // 壳里声音由 AudioBridge 出声，这里恒静音，避免开/关声音时重建播放器
  const elementMuted = (HAS_SHELL || IS_TAURI) ? true : muted;
  const playerMode = pickPlayerMode({ isTauri: IS_TAURI, hasShell: HAS_SHELL, forceMse: !!state.settings.forceMse });
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  // Exclusive audio follows the watched camera: opening or switching the viewer
  // while sound is on moves the audio source here. Opening while all is muted
  // stays silent (no surprise autoplay sound).
  useEffect(() => {
    if (state.audioName && camera?.name && state.audioName !== camera.name) {
      dispatch({ type: 'audio', name: camera.name });
    }
  }, [camera?.name, state.audioName, dispatch]);
  // Let the dashboard know which camera the fullscreen viewer shows, so the
  // transcoded stream can run at full resolution for that camera only.
  useEffect(() => {
    onActiveChange?.(camera?.name || '');
  }, [camera?.name, onActiveChange]);
  const displayName = state.meta[camera?.name]?.name || camera?.name || '摄像头';
  // Fixed second lens has no PTZ: keep the hook order stable and skip the probe.
  // Fall back to the stream name because meta identity is per-browser.
  const fixedLens = state.meta[camera?.name]?.lens_role === 'fixed'
    || isFixedLensStreamName(camera?.name);
  const ptzSpec = usePtzProbe(camera?.name, { disabled: fixedLens });
  const ptzOk = !fixedLens && !!ptzSpec?.spec?.supported && Array.isArray(ptzSpec.spec.dirs) && ptzSpec.spec.dirs.length > 0;
  const quality = state.meta[camera?.name]?.quality || state.settings.quality || 'sd';
  // Phones: the viewer exists to inspect one camera, so show the whole frame
  // (letterboxed) instead of cropping a 16:9 feed into a 2.2:1 screen.
  const contain = state.settings.display === 'fit' || IS_PHONE;

  // SD-card playback entry: only Xiaomi MISS streams expose a timeline.
  const playbackCapable = !demo && !!camera && isPlaybackCapable(camera, state.meta[camera?.name]);
  const cloudMeta = camera ? state.meta[camera.name] : null;
  // Cloud events need the Xiaomi account (user/region) and a camera did/model.
  const cloudCapable = !demo && !!camera && !!state.user && !!state.region && !!cloudMeta?.did;

  // Optional background timeline refresh while the viewer is open but the
  // timeline drawer is closed. The drawer runs its own timer when open; the
  // engine enforces single-flight + cooldown either way.
  useEffect(() => {
    if (!state.settings.timelineAutoRefresh || timelineOpen || demo || !playbackCapable || !camera?.name) {
      return undefined;
    }
    const timer = setInterval(() => {
      fetchTimeline(camera.name, { refresh: true }).catch(() => {});
    }, 5 * 60 * 1000);
    return () => clearInterval(timer);
  }, [state.settings.timelineAutoRefresh, timelineOpen, demo, playbackCapable, camera?.name]);

  // Put the camera back into live mode (ignoring "no active session" errors)
  // when the drawer closes, the camera changes, or the viewer unmounts.
  const returnTimelineToLive = useCallback(() => {
    const target = timelineNameRef.current;
    if (!timelinePlaybackRef.current || !target) return;
    timelinePlaybackRef.current = false;
    setTimelinePlayback(false);
    goLive(target).catch(() => {});
  }, []);
  const closeTimeline = useCallback(() => {
    returnTimelineToLive();
    setTimelineOpen(false);
  }, [returnTimelineToLive]);
  const openTimeline = useCallback(() => {
    setEventsOpen(false);
    timelineNameRef.current = camera?.name || '';
    setTimelineOpen(true);
  }, [camera?.name]);
  const closeEvents = useCallback(() => setEventsOpen(false), []);
  const openEvents = useCallback(() => {
    closeTimeline();
    setEventsOpen(true);
  }, [closeTimeline]);

  // Viewer unmount: never leave the camera stuck in playback mode.
  useEffect(() => () => {
    const target = timelineNameRef.current;
    if (timelinePlaybackRef.current && target) {
      timelinePlaybackRef.current = false;
      goLive(target).catch(() => {});
    }
  }, []);

  // Safety net for external camera changes (list refresh, clamp, etc.):
  // the drawer only ever points at the camera it was opened for.
  const timelineCamRef = useRef(camera?.name);
  useEffect(() => {
    if (timelineCamRef.current !== camera?.name) {
      timelineCamRef.current = camera?.name;
      closeTimeline();
    }
  }, [camera?.name, closeTimeline]);

  const mirrorKey = `${camera?.name || ''}|${muted ? 'm' : 'a'}|${quality}`;
  const mirrorFallback = fallbackFor === mirrorKey;
  const sourceCardVideo = (!demo && !mirrorFallback && camera) ? getCardVideo(camera.name) : null;
  const canTryMirror = !!(
    isCardVideoLive(sourceCardVideo)
    && (
      (typeof MediaStream !== 'undefined' && sourceCardVideo.srcObject instanceof MediaStream)
      || (!HAS_SHELL && typeof sourceCardVideo.captureStream === 'function')
    )
  );

  const getActiveVideo = useCallback(
    () => (canTryMirror ? mirrorVideoRef.current : playerRef.current?.video) || null,
    [canTryMirror],
  );

  // Keep the cached cover frame fresh while live, so a reload shows the last
  // frame instead of a black stage (mirrors the CameraCard sampler).
  useEffect(() => {
    if (!live || demo || !camera?.name) return undefined;
    const capture = () => {
      const v = getActiveVideo();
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
  }, [live, demo, camera?.name, getActiveVideo]);

  const stopRecorder = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch { /* noop */ }
    }
  }, []);

  const retryViewer = useCallback(() => {
    setErrored(false);
    setSlow(false);
    setAttempt((n) => n + 1);
  }, []);

  // Clamp index or close if the camera list shrinks while viewer is open.
  useEffect(() => {
    if (!cameras.length) {
      onClose?.();
    } else if (index >= cameras.length) {
      setIndex(cameras.length - 1);
    }
  }, [cameras.length, index, onClose]);

  // Reset live indicator synchronously before paint (and before mirror's markLive)
  // whenever the active camera changes, and stop any active recording on switch/unmount.
  useLayoutEffect(() => {
    setLive(demo);
    setErrored(false);
    setAttempt(0);
    return () => { stopRecorder(); };
  }, [camera?.name, demo, stopRecorder]);

  // 运行期切换播放模式（MSE 实验开关）时播放器会重建，但 live/errored/slow 仍是旧值
  // 会让大屏停在「LIVE + 空白舞台」或残留失败态；一并复位到连接中。
  const playerModeRef = useRef(playerMode);
  useEffect(() => {
    if (playerModeRef.current === playerMode) return;
    playerModeRef.current = playerMode;
    setLive(demo);
    setErrored(false);
    setSlow(false);
  }, [playerMode, demo]);

  // Instant mirror of the already-playing background card stream (0ms switch).
  useLayoutEffect(() => {
    if (!canTryMirror || !camera?.name) return undefined;
    const v = mirrorVideoRef.current;
    const cardVideo = getCardVideo(camera.name);
    const acquired = v ? acquireCardStream(cardVideo, { muted, allowCapture: !HAS_SHELL }) : null;
    if (!v || !acquired) {
      setFallbackFor(mirrorKey);
      return undefined;
    }

    let active = true;
    let prevCardMuted = null;
    // Prevent double-echo audio when unmuted:
    // - WebRTC shared stream: mute background card while Viewer outputs audio.
    // - MSE captureStream: muting cardVideo silences captured audio in Chromium,
    //   so keep cardVideo unmuted and mute mirrorVideo.
    if (!muted) {
      if (!acquired.owned) {
        prevCardMuted = cardVideo.muted;
        cardVideo.muted = true;
        v.muted = false;
      } else {
        v.muted = true;
      }
    } else {
      v.muted = true;
    }

    const fallback = () => {
      if (!active) return;
      active = false;
      setLive(false);
      setFallbackFor(mirrorKey);
    };

    const markLive = () => {
      if (!active) return;
      clearTimeout(watchdog);
      setLive(true);
      try { rememberStill(camera.name, cardVideo); } catch { /* noop */ }
    };

    const watchdog = setTimeout(() => {
      if (active && (v.readyState < 2 || !v.videoWidth)) fallback();
    }, 600);

    const vTracks = acquired.stream.getVideoTracks();
    vTracks.forEach((t) => t.addEventListener('ended', fallback));
    cardVideo.addEventListener('emptied', fallback);
    cardVideo.addEventListener('error', fallback);
    v.addEventListener('loadeddata', markLive);
    v.addEventListener('playing', markLive);

    v.srcObject = acquired.stream;
    v.play().catch(() => {});
    if (v.readyState >= 2 && v.videoWidth > 0) markLive();

    return () => {
      active = false;
      clearTimeout(watchdog);
      try { rememberStill(camera.name, v); } catch { /* noop */ }
      vTracks.forEach((t) => t.removeEventListener('ended', fallback));
      cardVideo.removeEventListener('emptied', fallback);
      cardVideo.removeEventListener('error', fallback);
      v.removeEventListener('loadeddata', markLive);
      v.removeEventListener('playing', markLive);
      if (prevCardMuted !== null && cardVideo.isConnected) {
        cardVideo.muted = mutedRef.current;
      }
      v.srcObject = null;
      if (acquired.owned) {
        acquired.stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, [canTryMirror, camera?.name, muted, mirrorKey]);

  const primeSwitch = useCallback((nextIndex) => {
    const curV = getActiveVideo();
    if (camera?.name && curV) {
      try { rememberStill(camera.name, curV); } catch { /* noop */ }
    }
    const nextCam = cameras[nextIndex];
    if (nextCam?.name) {
      const nextCard = getCardVideo(nextCam.name);
      if (isCardVideoLive(nextCard)) {
        try { rememberStill(nextCam.name, nextCard); } catch { /* noop */ }
      }
    }
  }, [camera?.name, cameras, getActiveVideo]);

  const selectIndex = useCallback((nextIndex) => {
    primeSwitch(nextIndex);
    stopRecorder();
    closeTimeline();
    setEventsOpen(false);
    setLive(demo);
    setIndex(nextIndex);
    setPtzOpen(false);
    setZoomOn(false);
    zoomReset();
  }, [primeSwitch, stopRecorder, closeTimeline, demo, zoomReset]);

  const step = useCallback((dir) => {
    const n = cameras.length;
    if (!n) return;
    const nextIndex = (safeIndex + dir + n) % n;
    primeSwitch(nextIndex);
    stopRecorder();
    closeTimeline();
    setEventsOpen(false);
    setLive(demo);
    setIndex(nextIndex);
    setPtzOpen(false);
    setZoomOn(false);
    zoomReset();
  }, [cameras.length, safeIndex, primeSwitch, stopRecorder, closeTimeline, demo, zoomReset]);

  // Global shortcuts: ←→ step, space mute, f fullscreen, 1-9 direct, Esc close
  useEffect(() => {
    const onKey = (ev) => {
      // Drawers are modal: their own Esc/arrow handling must win, and viewer
      // shortcuts must not switch cameras behind the open drawer.
      if (timelineOpen || eventsOpen) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      // TV: arrows move D-pad focus (filmstrip / actions / PTZ), not the channel.
      if (IS_TV && ev.key.startsWith('Arrow')) return;
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') { ev.preventDefault(); step(-1); }
      else if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') { ev.preventDefault(); step(1); }
      else if (ev.key === ' ') { ev.preventDefault(); dispatch({ type: 'audio', name: muted ? camera?.name : null }); }
      else if (ev.key === 'f' || ev.key === 'F') {
        ev.preventDefault();
        if (document.fullscreenElement) exitWebFullscreen();
        else { requestWebFullscreen(stageRef.current); webFsOwnedRef.current = true; }
      } else if (/^[1-9]$/.test(ev.key) && Number(ev.key) <= cameras.length) {
        ev.preventDefault(); selectIndex(Number(ev.key) - 1);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        if (document.fullscreenElement) { exitWebFullscreen(); webFsOwnedRef.current = false; }
        else onClose?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [step, selectIndex, cameras.length, onClose, dispatch, muted, camera?.name, timelineOpen, eventsOpen]);

  // TV: land the D-pad on the camera strip so OK/left/right feel natural.
  useEffect(() => {
    if (!IS_TV) return undefined;
    const timer = setTimeout(() => {
      const el = document.querySelector('.viewer .filmstrip button.on')
        || document.querySelector('.viewer .filmstrip button')
        || document.querySelector('.viewer .viewer-actions button');
      el?.focus?.();
    }, 100);
    return () => clearTimeout(timer);
  }, []);

  // Keep the fallback <video> in sync when mute is toggled from the grid/header.
  // (In mirror mode, useLayoutEffect manages muting to prevent double-echo audio.)
  useEffect(() => {
    if (canTryMirror) return;
    const v = playerRef.current?.video;
    if (v) v.muted = elementMuted;
  }, [elementMuted, live, canTryMirror]);

  // Legacy viewerSlow: after 12s without a picture, say so instead of spinning.
  // Once the stream has failed (errored) wait for the user to retry instead.
  useEffect(() => {
    setSlow(false);
    if (live || errored) return undefined;
    const t = setTimeout(() => setSlow(true), 12000);
    return () => clearTimeout(t);
  }, [live, index, errored]);

  // Shell fullscreen + keep-screen on entry; restore on exit.
  // Only leave page fullscreen when this viewer opened it (F key) — wall mode
  // owns its own fullscreen session and must keep it after the viewer closes.
  useEffect(() => {
    setNativeFullscreen(true);
    return () => {
      setNativeFullscreen(false);
      if (webFsOwnedRef.current && document.fullscreenElement) exitWebFullscreen();
      webFsOwnedRef.current = false;
    };
  }, []);

  // Phones: the main screen is portrait-locked, so the viewer asks for
  // landscape itself (released on close → back to portrait). Released again in
  // mini mode too — a floating window shouldn't keep the whole app sideways.
  useEffect(() => {
    if (miniPlayer) return undefined;
    return holdLandscape();
  }, [miniPlayer]);

  // In-app mini player: keep the stream alive and shrink the viewer into a
  // floating window. Used when system PiP is unavailable (iOS home-screen PWA)
  // or when the Android shell reports it cannot enter PiP.
  const toggleMini = useCallback(() => {
    const next = !miniRef.current;
    setMiniPlayer(next);
    toast(next ? '系统画中画不可用，已切换为应用内小窗' : '已返回大屏');
  }, [toast]);

  // 系统小窗被放大回全屏（或按 X 关掉）时，壳会推 imi-pip 事件回来；
  // 进不去时壳推 imi-pip-unavailable，这里回退到应用内小窗。
  useEffect(() => {
    const onPip = (e) => setPipMode(!!e.detail);
    const onUnavailable = () => {
      setPipMode(false);
      toggleMini();
    };
    window.addEventListener('imi-pip', onPip);
    window.addEventListener('imi-pip-unavailable', onUnavailable);
    return () => {
      window.removeEventListener('imi-pip', onPip);
      window.removeEventListener('imi-pip-unavailable', onUnavailable);
    };
  }, [toggleMini]);

  // Single tap toggles chrome visibility; double-tap exits fullscreen (or resets zoom).
  // Guard the first 350ms after mount so a trailing tap from opening via double-tap
  // cannot immediately reveal the toolbar.
  const mountedAtRef = useRef(Date.now());
  const showTimer = useRef(0);
  const handleSurfaceClick = (e) => {
    if (e?.target?.closest?.('.zoom-hud')) return;
    const now = Date.now();
    if (now - mountedAtRef.current < 350) return;
    if (now - tapRef.current < 320) {
      tapRef.current = 0;
      clearTimeout(showTimer.current);
      if (zoomed || zoomOn) { zoomReset(); setZoomOn(false); return; }
      onClose?.();
      return;
    }
    tapRef.current = now;
    clearTimeout(showTimer.current);
    showTimer.current = setTimeout(() => {
      setChromeVisible((v) => !v);
    }, 260);
  };
  useEffect(() => () => clearTimeout(showTimer.current), []);

  const doSnapshot = () => {
    const v = getActiveVideo();
    if (!v) { toast('画面还没准备好', true); return; }
    snapshot(v, displayName, toast);
  };

  const toggleRecord = () => {
    const v = getActiveVideo();
    const canCapture = !!(v && ((typeof MediaStream !== 'undefined' && v.srcObject instanceof MediaStream) || v.captureStream));
    if (!canCapture) { toast('当前浏览器不支持录制', true); return; }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
      return;
    }
    try {
      const stream = (typeof MediaStream !== 'undefined' && v.srcObject instanceof MediaStream)
        ? v.srcObject
        : v.captureStream();
      const hasAudio = stream.getAudioTracks().length > 0;
      const types = hasAudio
        ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
        : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
      const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks = [];
      rec.addEventListener('dataavailable', (e) => { if (e.data?.size) chunks.push(e.data); });
      rec.addEventListener('stop', () => {
        if (recorderRef.current === rec) recorderRef.current = null;
        setRecording(false);
        if (!chunks.length) return;
        download(new Blob(chunks, { type: mime || 'video/webm' }), `${safeFile(displayName)}_${stamp()}.webm`, toast);
      });
      recorderRef.current = rec;
      rec.start(1000);
      setRecording(true);
      toast('开始录制，再点一次保存');
    } catch (e) {
      toast('录制失败：' + e.message, true);
    }
  };

  const doPip = async () => {
    const v = getActiveVideo();
    if (!v) { toast('画面还没准备好', true); return; }

    // Android shell: WebView never exposes the web PiP API
    // (document.pictureInPictureEnabled === false), so ask the Activity for
    // real system PiP instead of degrading to the in-page window.
    // The bridge call is fire-and-forget (it must not block the JS bridge
    // thread): success comes back as imi-pip, failure as imi-pip-unavailable,
    // which falls back to the in-app mini player below.
    if (HAS_SHELL && window.IMIShell?.enterPip) {
      // 先收起工具栏：小窗的 viewport 只有几百 px，晚一帧就会先闪一下
      // 缩成一团的顶栏和缩略图条。
      setPipMode(true);
      try {
        window.IMIShell.enterPip();
        return;
      } catch { setPipMode(false); /* fall through to the web APIs below */ }
    }

    // WebKit's prefixed API works in Safari on iOS (and in some WebViews)
    // where the standard requestPictureInPicture() is blocked.
    if (typeof v.webkitSetPresentationMode === 'function'
      && (!v.webkitSupportsPresentationMode || v.webkitSupportsPresentationMode('picture-in-picture'))) {
      const leaving = v.webkitPresentationMode === 'picture-in-picture';
      try {
        v.webkitSetPresentationMode(leaving ? 'inline' : 'picture-in-picture');
        return;
      } catch { /* fall through to the in-page mini player */ }
    }

    const standardAvailable = typeof v.requestPictureInPicture === 'function'
      && document.pictureInPictureEnabled !== false;
    if (standardAvailable) {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else await v.requestPictureInPicture();
        return;
      } catch { /* iOS standalone PWA throws NotSupportedError here */ }
    }

    // Fallback: keep the stream alive and shrink the viewer into a floating
    // in-page window. Works in every environment, including standalone PWA.
    toggleMini();
  };

  const viewerRef = useRef(null);
  useModalFocus(!miniPlayer, viewerRef);
  const viewerStill = !live && camera ? getStill(camera.name) : '';

  return (
    <div ref={viewerRef} tabIndex={-1} className={`viewer${miniPlayer ? ' is-mini' : ''}${pipMode ? ' is-pip' : ''}${timelineOpen ? ' timeline-open' : ''}`} role="dialog" aria-modal={miniPlayer ? 'false' : 'true'} aria-label={`查看 ${displayName}`} data-testid="viewer">
      <div
        ref={bindStage}
        className="viewer-stage"
        onClick={handleSurfaceClick}
      >
        <div ref={zoomTargetRef} className="viewer-zoom-surface">
          {!live && camera && viewerStill && (
            <img className="viewer-still" src={viewerStill} alt="" style={{ objectFit: contain ? 'contain' : 'cover' }} />
          )}
          {!live && camera && !demo && viewerStill && !slow && !errored && (
            <div className="viewer-connecting-chip" aria-hidden="true">
              <Spinner size="sm" color="current" />
              <span>正在连接…</span>
            </div>
          )}
          {!live && camera && !demo && !viewerStill && !slow && !errored && (
            <div className="viewer-connecting" aria-hidden="true">
              <Spinner size="lg" color="accent" />
              <span className="viewer-connecting-name">{displayName}</span>
              <span className="viewer-connecting-hint">正在连接…</span>
            </div>
          )}
          {!live && camera && !demo && errored && (
            <div className="viewer-error" role="status">
              <span>连接失败</span>
              <button type="button" onClick={retryViewer}>重试</button>
            </div>
          )}
          {!demo && camera && canTryMirror && (
            <video
              key={camera.name}
              ref={mirrorVideoRef}
              className="viewer-mirror"
              autoPlay
              playsInline
              muted
              style={{ objectFit: contain ? 'contain' : 'cover' }}
            />
          )}
          {!demo && camera && !canTryMirror && (
            <VideoStreamElement
              key={camera.name}
              ref={playerRef}
              className="player-host"
              name={camera.name}
              mode={playerMode}
              media="video,audio"
              forceH264={forceH264}
              reloadKey={`${attempt}:${state.reloadEpoch || 0}`}
              muted={elementMuted}
              visibilityCheck={state.settings.keepAlive === false}
              contain={contain}
              onStatus={(text) => {
                if (!text) return;
                setLive(false);
                setErrored(true);
                setSlow(false);
              }}
              onError={() => {
                setLive(false);
                setErrored(true);
                setSlow(false);
              }}
              onReady={() => {
                setLive(true);
                setErrored(false);
                const v = playerRef.current?.video;
                if (camera?.name && v) {
                  try { rememberStill(camera.name, v); } catch { /* noop */ }
                }
              }}
            />
          )}
          {demo && <div className="viewer-scene-empty"><IconCamera size={40} /><span>{displayName}</span></div>}
        </div>
        {zoomHudVisible && (
          <div className="zoom-hud" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
            <button type="button" aria-label="缩小" onClick={() => zoomBy(1 / 1.25)}>−</button>
            <button type="button" aria-label="复位" className={!zoomed ? 'at-fit' : ''} onClick={() => { zoomReset(); setZoomOn(false); }}>{Math.round(zoomScale * 100)}%</button>
            <button type="button" aria-label="放大" onClick={() => zoomBy(1.25)}>+</button>
          </div>
        )}
        {slow && !live && !errored && <div className="viewer-slow">连接较慢，正在重试…</div>}
      </div>

      {chromeVisible && (
        <>
          <div className="viewer-top">
            <div className="viewer-title">
              {live ? <span className="live-pill"><i />LIVE</span> : errored ? (
                <span className="state-pill err">失败</span>
              ) : (
                <span className="state-pill wait">
                  <Spinner size="sm" color="current" className="state-pill-spinner" aria-label="正在连接" />
                  {slow ? '较慢…' : '连接中'}
                </span>
              )}
              <b>{displayName}</b>
              <span className="model-chip">{camera?.model || camera?.name}</span>
            </div>
            <div className="viewer-actions">
              <button type="button" title={muted ? '开启声音' : '静音'} aria-label={muted ? '开启声音' : '静音'} className={!muted ? 'on' : ''} onClick={() => dispatch({ type: 'audio', name: muted ? camera?.name : null })}>
                {muted ? <IconMute size={17} /> : <IconVolume size={17} />}
              </button>
              <button type="button" title="截图" aria-label="截图" onClick={doSnapshot}><IconShot size={17} /></button>
              <button type="button" title={recording ? '停止录制' : '录制'} aria-label="录制" className={recording ? 'on' : ''} onClick={toggleRecord}>
                <span className="rec-dot" />
              </button>
              <button type="button" title="画中画" aria-label="画中画" onClick={doPip}>
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="5" width="18" height="14" rx="2" /><rect x="12" y="11" width="7" height="6" rx="1" /></svg>
              </button>
              <button type="button" title="缩放" aria-label="缩放" className={zoomOn ? 'on' : ''} onClick={() => setZoomOn((z) => !z)}>
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5 5M8 10.5h5M10.5 8v5" strokeLinecap="round" /></svg>
              </button>
              {ptzOk && <button type="button" title="云台控制" aria-label="云台控制" aria-pressed={ptzOpen} className={ptzOpen ? 'on' : ''} onClick={() => setPtzOpen((p) => !p)}>
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M12 5v14M5 12h14M12 5l-2 2M12 5l2 2M12 19l-2-2M12 19l2-2M5 12l2-2M5 12l2 2M19 12l-2-2M19 12l-2 2" strokeLinecap="round" /></svg>
              </button>}
              {playbackCapable && (
                <button type="button" title="回看 SD 卡录像" aria-label="回看 SD 卡录像" aria-pressed={timelineOpen}
                  className={`timeline-entry${timelineOpen ? ' on' : ''}`} onClick={timelineOpen ? closeTimeline : openTimeline}>
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" strokeLinecap="round" /></svg>
                </button>
              )}
              {cloudCapable && (
                <button type="button" title="云端事件" aria-label="云端事件" aria-pressed={eventsOpen}
                  className={`event-entry${eventsOpen ? ' on' : ''}`} onClick={openEvents}>
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M6 9a6 6 0 0 1 12 0c0 4 1.4 5.4 2 6H4c.6-.6 2-2 2-6Z" strokeLinejoin="round" /><path d="M9.5 19a2.5 2.5 0 0 0 5 0" strokeLinecap="round" /></svg>
                </button>
              )}
              <button type="button" className="quality-chip" title="切换画质" aria-label="切换画质"
                onClick={() => onQuality?.(camera, quality === 'hd' ? 'sd' : 'hd')}>
                {quality === 'hd' ? '高清' : '流畅'}
              </button>
              <button type="button" title="关闭" aria-label="关闭" onClick={onClose}>
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
              </button>
            </div>
          </div>

          {ptzOpen && ptzOk && <PtzPad cameraName={camera?.name} spec={ptzSpec} onCollapse={() => setPtzOpen(false)} />}

          <div className="viewer-bottom">
            <div className="filmstrip">
              {cameras.map((cam, i) => (
                <button key={cam.name} type="button" className={i === safeIndex ? 'on' : ''} onClick={() => selectIndex(i)}>
                  {cam.online !== false && <i className="dot" />}{state.meta[cam.name]?.name || cam.name}
                </button>
              ))}
            </div>
            <span className="viewer-hint">{IS_TV ? '方向键选择 · OK 确认 · 返回退出' : '← → 切换 · 数字键直达 · F 全屏 · Esc 退出'}</span>
          </div>
        </>
      )}
      {playbackCapable && camera && (
        <TimelineDrawer
          isOpen={timelineOpen}
          onClose={closeTimeline}
          name={camera.name}
          displayName={displayName}
          onPlaybackChange={setTimelinePlayback}
        />
      )}

      {cloudCapable && camera && (
        <EventDrawer
          isOpen={eventsOpen}
          onClose={closeEvents}
          name={camera.name}
          displayName={displayName}
          userID={state.user}
          region={state.region}
          meta={cloudMeta}
        />
      )}

      {miniPlayer && (
        <div className="mini-actions">
          <button type="button" aria-label="返回大屏" onClick={() => setMiniPlayer(false)}>
            返回大屏
          </button>
          <button type="button" aria-label="关闭" onClick={onClose}>
            关闭
          </button>
        </div>
      )}
    </div>
  );
}
