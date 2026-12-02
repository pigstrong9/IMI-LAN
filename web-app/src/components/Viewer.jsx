import React, { useCallback, useEffect, useRef, useState } from 'react';
import VideoStreamElement, { pickPlayerMode } from '../player/VideoStreamElement.jsx';
import PtzPad from './PtzPad.jsx';
import { IS_TAURI, HAS_SHELL, setNativeFullscreen, exitWebFullscreen, requestWebFullscreen } from '../lib/platform.js';
import { snapshot, download, safeFile, stamp } from '../lib/utils.js';
import { getStill } from '../lib/stills.js';
import { useApp } from '../state/AppContext.jsx';
import { usePtzProbe } from '../state/useAppEngine.js';
import { useZoom } from '../state/useZoom.js';
import { IconMute, IconVolume, IconShot, IconCamera } from './Icons.jsx';

/**
 * Fullscreen single-camera viewer.
 * Mirrors openViewer/stepViewer/closeViewer and the global keydown handler.
 */
export default function Viewer({ cameras, initialIndex = 0, initialPtzOpen = false, initialChromeHidden = false, onClose, onQuality, demo = false }) {
  const { state, toast, dispatch } = useApp();
  const [index, setIndex] = useState(initialIndex);
  // Double-click entry starts immersive (hidden chrome); single taps toggle
  // chrome (2026-12-01 tablet feedback: 单击切换显隐). PTZ entry keeps chrome
  // so the pad is visible.
  const [chromeVisible, setChromeVisible] = useState(!initialChromeHidden || !!initialPtzOpen);
  const muted = state.muted;
  const [live, setLive] = useState(demo);
  const [slow, setSlow] = useState(false);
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
  const stageRef = useRef(null);
  const bindStage = useCallback((node) => {
    stageRef.current = node;
    zoomSurfaceRef.current = node;
  }, [zoomSurfaceRef]);
  const playerRef = useRef(null);
  const recorderRef = useRef(null);
  const tapRef = useRef(0);

  const safeIndex = cameras.length ? Math.min(Math.max(0, index), cameras.length - 1) : 0;
  const camera = cameras[safeIndex];
  const displayName = state.meta[camera?.name]?.name || camera?.name || '摄像头';
  const ptzSpec = usePtzProbe(camera?.name);
  const ptzOk = !!ptzSpec?.spec?.supported && Array.isArray(ptzSpec.spec.dirs) && ptzSpec.spec.dirs.length > 0;
  const quality = state.meta[camera?.name]?.quality || state.settings.quality || 'sd';

  const stopRecorder = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch { /* noop */ }
    }
  }, []);

  // Clamp index or close if the camera list shrinks while viewer is open.
  useEffect(() => {
    if (!cameras.length) {
      onClose?.();
    } else if (index >= cameras.length) {
      setIndex(cameras.length - 1);
    }
  }, [cameras.length, index, onClose]);

  // Reset live indicator and stop any active recording when switching cameras or unmounting.
  useEffect(() => {
    setLive(demo);
    return () => { stopRecorder(); };
  }, [camera?.name, demo, stopRecorder]);

  const selectIndex = useCallback((nextIndex) => {
    stopRecorder();
    setIndex(nextIndex);
    setPtzOpen(false);
    setZoomOn(false);
    zoomReset();
  }, [stopRecorder, zoomReset]);

  const step = useCallback((dir) => {
    const n = cameras.length;
    if (!n) return;
    stopRecorder();
    setIndex((i) => (Math.min(Math.max(0, i), n - 1) + dir + n) % n);
    setPtzOpen(false);
    setZoomOn(false);
    zoomReset();
  }, [cameras.length, stopRecorder, zoomReset]);

  // Global shortcuts: ←→ step, space mute, f fullscreen, 1-9 direct, Esc close
  useEffect(() => {
    const onKey = (ev) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') { ev.preventDefault(); step(-1); }
      else if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') { ev.preventDefault(); step(1); }
      else if (ev.key === ' ') { ev.preventDefault(); dispatch({ type: 'muted', value: !muted }); }
      else if (ev.key === 'f' || ev.key === 'F') {
        ev.preventDefault();
        if (document.fullscreenElement) exitWebFullscreen();
        else requestWebFullscreen(stageRef.current);
      } else if (/^[1-9]$/.test(ev.key) && Number(ev.key) <= cameras.length) {
        ev.preventDefault(); selectIndex(Number(ev.key) - 1);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        if (document.fullscreenElement) exitWebFullscreen();
        else onClose?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [step, selectIndex, cameras.length, onClose, dispatch, muted]);

  // Keep the <video> in sync when mute is toggled from the grid/header.
  useEffect(() => {
    const v = playerRef.current?.video;
    if (v) v.muted = muted;
  }, [muted, live]);

  // Legacy viewerSlow: after 12s without a picture, say so instead of spinning.
  useEffect(() => {
    setSlow(false);
    if (live) return undefined;
    const t = setTimeout(() => setSlow(true), 12000);
    return () => clearTimeout(t);
  }, [live, index]);

  // Shell fullscreen + keep-screen on entry; restore on exit
  useEffect(() => {
    setNativeFullscreen(true);
    return () => { setNativeFullscreen(false); if (document.fullscreenElement) exitWebFullscreen(); };
  }, []);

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
    const v = playerRef.current?.video;
    if (!v) { toast('画面还没准备好', true); return; }
    snapshot(v, displayName, toast);
  };

  const toggleRecord = () => {
    const v = playerRef.current?.video;
    if (!v?.captureStream) { toast('当前浏览器不支持录制', true); return; }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
      return;
    }
    try {
      const stream = v.captureStream();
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
    const v = playerRef.current?.video;
    if (!v) { toast('画面还没准备好', true); return; }
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch (e) { toast('画中画不可用：' + e.message, true); }
  };

  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label={`查看 ${displayName}`} data-testid="viewer">
      <div
        ref={bindStage}
        className="viewer-stage"
        onClick={handleSurfaceClick}
      >
        <div ref={zoomTargetRef} className="viewer-zoom-surface">
          {!live && camera && getStill(camera.name) && <img className="viewer-still" src={getStill(camera.name)} alt="" />}
          {!demo && camera && (
            <VideoStreamElement
              ref={playerRef}
              className="player-host"
              name={camera.name}
              mode={pickPlayerMode({ isTauri: IS_TAURI, hasShell: HAS_SHELL })}
              muted={muted}
              visibilityCheck={state.settings.keepAlive === false}
              contain={state.settings.display === 'fit'}
              onStatus={() => setLive(false)}
              onReady={() => setLive(true)}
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
        {slow && !live && <div className="viewer-slow">连接较慢，正在重试…</div>}
      </div>

      {chromeVisible && (
        <>
          <div className="viewer-top">
            <div className="viewer-title">
              {live ? <span className="live-pill"><i />LIVE</span> : <span className="state-pill">连接中</span>}
              <b>{displayName}</b>
              <span className="model-chip">{camera?.model || camera?.name}</span>
            </div>
            <div className="viewer-actions">
              <button type="button" title={muted ? '开启声音' : '静音'} aria-label={muted ? '开启声音' : '静音'} className={!muted ? 'on' : ''} onClick={() => dispatch({ type: 'muted', value: !muted })}>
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
            <span className="viewer-hint">← → 切换 · 数字键直达 · F 全屏 · Esc 退出</span>
          </div>
        </>
      )}
    </div>
  );
}
