import React, { useCallback, useEffect, useRef, useState } from 'react';
import VideoStreamElement, { pickPlayerMode } from '../player/VideoStreamElement.jsx';
import { IS_TAURI, HAS_SHELL } from '../lib/platform.js';
import { IconMute, IconVolume, IconShot, IconExpand, IconCamera, IconPause, IconPlay, IconTrash, IconZoom, IconPtz } from './Icons.jsx';
import { snapshot } from '../lib/utils.js';
import { rememberStill } from '../lib/stills.js';
import { useApp } from '../state/AppContext.jsx';
import { usePtzProbe } from '../state/useAppEngine.js';
import { useZoom } from '../state/useZoom.js';

// Scene placeholder while the real stream is connecting — mirrors the
// gradient placeholders in the design mockup (design/heroui/index.html).
export const SCENE_BG = {
  living: 'linear-gradient(165deg,#57493a 0%,#342c25 48%,#17120f 100%)',
  bed: 'linear-gradient(160deg,#39455a 0%,#222b3b 50%,#0f141d 100%)',
  door: 'linear-gradient(155deg,#4a4d4f 0%,#2c2f31 52%,#141617 100%)',
  yard: 'linear-gradient(165deg,#243a2d 0%,#16251c 52%,#0a110c 100%)',
};

const CONNECT_TIMEOUT_MS = 30000;
const SLOW_HINT_MS = 12000;

function friendlyError(text) {
  const value = String(text || '');
  if (/i\/o timeout|timed? ?out/i.test(value)) return '摄像头无响应（局域网 UDP 超时）';
  if (/401|unauthorized|token|登录/i.test(value)) return '登录已失效，请重新登录';
  if (/codecs not matched/i.test(value)) return '编码不兼容，试试「流畅」画质';
  return value.slice(0, 48);
}

function ScenePlaceholder({ variant, name }) {
  return (
    <div className={`scene scene--${variant}`} aria-hidden="true">
      <div className="scene-glow" />
      <div className="scene-obj" />
      <div className="scene-noise" />
      <div className="scene-vignette" />
      <div className="scene-empty"><IconCamera size={26} /><span>{name}</span></div>
    </div>
  );
}

function Signal({ level = 0 }) {
  return (
    <span className="signal" title={`链路质量 ${level}/5`}>
      {[1, 2, 3, 4, 5].map((i) => (
        <i key={i} className={i <= level ? 'on' : ''} style={{ height: 4 + i * 1.6 }} />
      ))}
    </span>
  );
}

export default function CameraCard({ camera, onOpen, onStateChange, onDelete, onQuality, onOpenPtz, demo = false }) {
  const { toast, state, dispatch } = useApp();
  const playerRef = useRef(null);
  const [status, setStatus] = useState('connecting'); // connecting | live | err | timeout
  const [errorText, setErrorText] = useState('');
  const [mode, setMode] = useState('');
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const [signal, setSignal] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const muted = state.muted;
  const paused = state.paused.has(camera.name);
  const quality = state.meta[camera.name]?.quality || state.settings.quality || 'sd';
  const ptzSpec = usePtzProbe(camera.name);
  const ptzOk = !!ptzSpec?.spec?.supported && Array.isArray(ptzSpec.spec.dirs) && ptzSpec.spec.dirs.length > 0;

  const [zoomOn, setZoomOn] = useState(false);
  const { surfaceRef: zoomSurfaceRef, zoomed: cardZoomed, hud: zoomHud } = useZoom(zoomOn);

  const variant = camera.variant || 'living';
  const displayName = state.meta[camera.name]?.name || camera.name;
  const togglePause = () => dispatch({ type: 'paused', name: camera.name, add: !paused });

  // Legacy: double-click (desktop) or single tap (touch) opens the viewer.
  const openFromSurface = (e) => {
    if (zoomOn) return;
    if (e?.target?.closest?.('button, .card-actions, .paused-mask')) return;
    onOpen?.(camera, 'surface');
  };
  const openOnTap = (e) => {
    if (zoomOn) return;
    if (e?.target?.closest?.('button, .card-actions, .paused-mask')) return;
    if (typeof matchMedia === 'undefined' || !matchMedia('(pointer: coarse)').matches) return;
    onOpen?.(camera, 'surface');
  };

  const retry = useCallback(() => {
    setReady(false);
    setSlow(false);
    setStatus('connecting');
    setErrorText('');
    setAttempt((n) => n + 1);
  }, []);

  const handleStatus = useCallback((text) => {
    if (!text) return;
    setStatus('err');
    setSlow(false);
    setErrorText(String(text));
    setReady(false);
  }, []);

  const handleMode = useCallback((text) => {
    const m = String(text || '').toUpperCase();
    setMode(m === 'LOADING' ? '' : m);
  }, []);

  const handleReady = useCallback(() => {
    setReady(true);
    setSlow(false);
    setStatus('live');
    setErrorText('');
    try { rememberStill(camera.name, playerRef.current?.video); } catch { /* noop */ }
  }, [camera.name]);

  const handleError = useCallback(() => {
    setStatus('err');
    setSlow(false);
    setErrorText('播放器加载失败');
    setReady(false);
  }, []);

  // Pausing unmounts the player; resuming must start from "connecting", not
  // keep the previous LIVE badge.
  const prevPaused = useRef(paused);
  useEffect(() => {
    if (prevPaused.current === paused) return;
    prevPaused.current = paused;
    setReady(false);
    setStatus('connecting');
    setErrorText('');
    if (!paused) setAttempt((n) => n + 1);
  }, [paused]);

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
    const delay = Math.min(30000, 5000 * 2 ** Math.min(attempt, 3));
    const t = setTimeout(retry, delay);
    return () => clearTimeout(t);
  }, [status, attempt, retry, paused]);

  // Reset the local state whenever a new player instance is created.
  useEffect(() => {
    if (attempt === 0) return;
    setReady(false);
    setStatus('connecting');
    setErrorText('');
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

  // Live OSD clock (legacy tickClock).
  const [clock, setClock] = useState('');
  useEffect(() => {
    const tick = () => {
      const d = new Date();
      setClock(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}`);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);

  const doSnapshot = () => {
    const video = playerRef.current?.video;
    if (!video) { toast('画面还没准备好', true); return; }
    snapshot(video, displayName, toast);
  };

  const toggleMute = () => {
    dispatch({ type: 'muted', value: !muted });
  };

  // Keep the <video> in sync with global mute (legacy applyMute).
  useEffect(() => {
    const v = playerRef.current?.video;
    if (v) v.muted = muted;
  }, [muted, ready]);

  const badge = paused
    ? <span className="state-pill">已暂停</span>
    : status === 'live'
    ? <span className="live-pill"><i />LIVE</span>
    : status === 'err' || status === 'timeout'
      ? (
        <button type="button" className="state-pill err" title={`${errorText || '连接超时'}，点击重试`} onClick={retry}>
          {status === 'timeout' ? '连接超时' : '连接失败'}
        </button>
      )
      : slow
        ? <span className="state-pill wait">连接较慢…</span>
        : <span className="state-pill wait">连接中</span>;

  return (
    <article className={`camera-card${status === 'live' ? ' live' : ''}${paused ? ' paused' : ''}`} data-name={camera.name}>
      <div className="card-media" onDoubleClick={openFromSurface} onClick={openOnTap}>
        <div ref={zoomSurfaceRef} className="card-zoom-surface">
          {!demo && !paused && (
            <VideoStreamElement
              ref={playerRef}
              className="player-host"
              name={camera.name}
              mode={pickPlayerMode({ isTauri: IS_TAURI, hasShell: HAS_SHELL })}
              media={muted ? 'video' : 'video,audio'}
              muted={muted}
              visibilityCheck={state.settings.keepAlive === false}
              contain={state.settings.fit === 'contain'}
              reloadKey={attempt}
              onStatus={handleStatus}
              onMode={handleMode}
              onReady={handleReady}
              onError={handleError}
            />
          )}
          {!ready && !paused && <ScenePlaceholder variant={variant} name={displayName} />}
        </div>
        {paused && (
          <div className="paused-mask">
            <button type="button" className="paused-play" aria-label="继续播放" onClick={togglePause}><IconPlay size={26} /></button>
            <span>已暂停</span>
          </div>
        )}
        {zoomOn && zoomHud && <div className="zoom-hud card-zoom-hud">{zoomHud}</div>}
      </div>

      <div className="card-bar">
        <div className="card-info">
          <div className="card-title">
            <b>{displayName}</b>
            <span className="mono">
              {status === 'err' && errorText
                ? friendlyError(errorText)
                : status === 'timeout'
                  ? '摄像头无响应（局域网超时）'
                  : `${clock} · ${camera.ip || '局域网'} · ${mode || 'RTC'}`}
            </span>
          </div>
          {badge}
        </div>
        <span className="card-meta mono"><Signal level={signal} />{rate != null ? rate.toFixed(2) : '—'} Mbps</span>
        <span className="card-actions">
          <button type="button" title={paused ? '继续播放' : '暂停'} aria-label={paused ? '继续播放' : '暂停'} onClick={togglePause}>
            {paused ? <IconPlay size={15} /> : <IconPause size={15} />}
          </button>
          <button type="button" className="quality-tool" title="切换画质" aria-label="切换画质"
            onClick={() => onQuality?.(quality === 'hd' ? 'sd' : 'hd')}>
            {quality === 'hd' ? '高清' : '流畅'}
          </button>
          <button type="button" title={muted ? '开启声音' : '静音'} aria-label={muted ? '开启声音' : '静音'} onClick={toggleMute}>
            {muted ? <IconMute size={15} /> : <IconVolume size={15} />}
          </button>
          <button type="button" title="截图" aria-label="截图" onClick={doSnapshot}><IconShot size={15} /></button>
          <button type="button" title="缩放/平移" aria-label="缩放/平移" aria-pressed={zoomOn}
            className={zoomOn ? 'on' : ''} onClick={() => setZoomOn((z) => !z)}><IconZoom size={15} /></button>
          {ptzOk && (
            <button type="button" title="云台控制" aria-label="云台控制" onClick={() => onOpenPtz?.(camera)}><IconPtz size={15} /></button>
          )}
          <button type="button" title="全屏查看" aria-label="全屏查看" onClick={() => onOpen?.(camera, 'button')}><IconExpand size={15} /></button>
          <button type="button" title="删除摄像头" aria-label="删除摄像头" onClick={() => onDelete?.(camera)}><IconTrash size={15} /></button>
        </span>
      </div>
    </article>
  );
}
