import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from './Modals.jsx';
import { useApp } from '../state/AppContext.jsx';
import { formatBytes } from '../lib/storage.js';
import { dayStart, formatClock } from '../lib/playback.js';
import {
  deleteRecordingFile,
  fetchRecordingFiles,
  fetchRecordingStatus,
  formatDuration,
  groupRecordingFilesByDate,
  recordingFileUrl,
} from '../lib/recording.js';

const DAY_SECONDS = 86400;
const SPEEDS = [1, 4, 16];

/** 20261220 → 2026-12-20（分组键 → playback 工具函数认识的日期格式） */
function dashDate(key) {
  const s = String(key || '');
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s;
}

/** 片段内进度 mm:ss（超过 1 小时带小时位） */
function fmtElapsed(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  const p = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

/** 默认选当日最新的「已完成」分片（跳过正在写入的 active 分片） */
function pickDefaultClip(clips) {
  for (let i = clips.length - 1; i >= 0; i -= 1) {
    if (!clips[i].active) return clips[i];
  }
  return clips[clips.length - 1] || null;
}

/**
 * 给升序分片补上 end：优先用网关给的 duration，缺失时用下一段起点推算；
 * 最后一段（可能是正在写入的分片）离现在很近就按已录时长算，否则兜底 60 秒。
 */
function withRanges(files) {
  const asc = [...(files || [])].sort((a, b) => Number(a.start) - Number(b.start));
  return asc.map((f, i) => {
    const start = Number(f.start);
    let dur = Number(f.duration) || 0;
    if (!dur && i < asc.length - 1) dur = Math.max(0, Number(asc[i + 1].start) - start);
    if (!dur) {
      const age = Math.floor(Date.now() / 1000) - start;
      dur = age > 0 && age < 3600 ? age : 60;
    }
    return { ...f, start, end: start + dur, dur };
  });
}

/**
 * 录像回看全屏页（对齐云端事件 event-page 的布局）：
 * 左侧大画面 + 底部 24 小时时间轴与控制条。分片数据来自网关 /recording/files，
 * 播放走 /recording/file（http.ServeContent 支持 Range）。
 */
export default function RecordingDrawer({ support, onClose }) {
  const { toast, state } = useApp();
  // 列表里显示米家设备中文名，请求与文件名仍用流名
  const displayName = (stream) => state?.meta?.[stream]?.name || stream;

  const [status, setStatus] = useState(null);
  const [camera, setCamera] = useState('');
  const [files, setFiles] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [day, setDay] = useState('');
  const [current, setCurrent] = useState(null);
  const [playSeq, setPlaySeq] = useState(0);
  const [videoPos, setVideoPos] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [videoError, setVideoError] = useState(false);
  // 浏览器解不了 HEVC 时，自动回退到网关转码回放（/recording/play）
  const [proxyFor, setProxyFor] = useState('');
  const [proxyLoading, setProxyLoading] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmName, setConfirmName] = useState('');

  const videoRef = useRef(null);
  const trackRef = useRef(null);
  const dragRef = useRef(false);
  const reqRef = useRef({ offset: 0, auto: false });
  const userPickedRef = useRef(false);
  const cameraRef = useRef('');
  cameraRef.current = camera;
  // 父组件每次渲染都会传入新的 support 对象；拿它做 effect 依赖会让录像页在父组件重渲染时
  // 反复重置（重新拉状态、清空 files、视频从头），这里用稳定的 key 做依赖、ref 取最新值。
  const supportRef = useRef(support);
  supportRef.current = support;
  const supportKey = `${support?.base || ''}|${support?.desktop ? 'd' : 'g'}`;

  useEffect(() => {
    let off = false;
    fetchRecordingStatus(supportRef.current)
      .then((st) => {
        if (off) return;
        setStatus(st);
        const cams = st.cameras || [];
        const first = cams.find((c) => c.enabled) || cams[0];
        if (first) setCamera(first.name);
        else setFiles([]);
      })
      .catch((e) => {
        if (off) return;
        setLoadError(e?.message || '读取录像状态失败');
        setFiles([]);
      });
    return () => { off = true; };
  }, [supportKey]);

  useEffect(() => {
    const onKey = (ev) => { if (ev.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const loadFiles = useCallback(async (cam, { quiet = false } = {}) => {
    if (!cam) return;
    try {
      const r = await fetchRecordingFiles(supportRef.current, cam);
      setFiles(r.files || []);
      setLoadError('');
    } catch (e) {
      if (!quiet) setLoadError(e?.message || '读取录像文件失败');
      setFiles([]);
    }
  }, [supportKey]);

  // 手动/自动刷新：只更新 status 与 files，不重置当前播放（同名片段原样保留）
  const refreshAll = useCallback(async ({ quiet = true } = {}) => {
    const cam = cameraRef.current;
    if (!cam) return;
    try {
      const [st, r] = await Promise.all([
        fetchRecordingStatus(supportRef.current),
        fetchRecordingFiles(supportRef.current, cam),
      ]);
      setStatus(st);
      setFiles(r.files || []);
      setLoadError('');
    } catch (e) {
      if (!quiet) toast(e?.message || '刷新失败', true);
    }
  }, [supportKey, toast]);

  // 打开期间每 15 秒静默刷新一次：录制中新产生的分片无需重新打开即可出现
  useEffect(() => {
    if (!camera) return undefined;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      refreshAll({ quiet: true });
    }, 15000);
    return () => clearInterval(timer);
  }, [camera, refreshAll]);

  // 切摄像头：清空播放状态后再拉取文件
  useEffect(() => {
    if (!camera) return;
    setFiles(null);
    setLoadError('');
    setDay('');
    setCurrent(null);
    setVideoPos(0);
    setPlaying(false);
    setVideoError(false);
    setProxyFor('');
    setProxyLoading(false);
    setDraft(null);
    userPickedRef.current = false;
    loadFiles(camera);
  }, [camera, loadFiles]);

  const groups = useMemo(() => groupRecordingFilesByDate(files || []), [files]);
  // groupRecordingFilesByDate 返回日期降序；导航用升序（旧 → 新）
  const days = useMemo(() => groups.map((g) => g.date).slice().reverse(), [groups]);

  useEffect(() => {
    if (!days.length) { setDay(''); return; }
    setDay((prev) => (days.includes(prev) ? prev : days[days.length - 1]));
  }, [days]);

  const activeName = useMemo(
    () => (status?.cameras || []).find((c) => c.name === camera)?.active_file || '',
    [status, camera],
  );

  const dayClips = useMemo(() => {
    const g = groups.find((x) => x.date === day);
    return withRanges(g?.files || []).map((c) => ({ ...c, active: !!activeName && c.name === activeName }));
  }, [groups, day, activeName]);

  // 数据刷新后让当前片段对齐到最新对象；未手动选择时默认落在当日最新的「已完成」分片。
  // 轮询刷新时保留当前片段（不打断播放）；只有当前还停在录制中的分片且用户没手动选过时才自动纠正。
  useEffect(() => {
    if (!dayClips.length) { setCurrent(null); return; }
    setCurrent((prev) => {
      if (!prev) return pickDefaultClip(dayClips);
      const same = dayClips.find((c) => c.name === prev.name);
      if (!same) return pickDefaultClip(dayClips);
      if (same.active && !userPickedRef.current) return pickDefaultClip(dayClips);
      return same;
    });
  }, [dayClips]);

  const playClip = useCallback((clip, { offset = 0, auto = true } = {}) => {
    if (!clip) return;
    userPickedRef.current = true;
    reqRef.current = { offset: Math.max(0, offset), auto };
    setVideoPos(Math.max(0, offset));
    setVideoError(false);
    setProxyFor('');
    setProxyLoading(false);
    setCurrent(clip);
    setPlaySeq((n) => n + 1);
  }, []);

  const selectAt = useCallback((sec) => {
    if (!dayClips.length) return;
    const base = dayStart(dashDate(day));
    if (base == null) return;
    const ts = base + sec;
    let clip = dayClips.find((c) => ts >= c.start && ts < c.end);
    let offset = clip ? ts - clip.start : 0;
    if (!clip) {
      let best = dayClips[0];
      let bestDist = Infinity;
      for (const c of dayClips) {
        const dist = ts < c.start ? c.start - ts : ts > c.end ? ts - c.end : 0;
        if (dist < bestDist) { bestDist = dist; best = c; }
      }
      clip = best;
      offset = ts > clip.end ? Math.max(0, clip.dur - 1) : 0;
    }
    playClip(clip, { offset, auto: true });
  }, [dayClips, day, playClip]);

  const handleMeta = (e) => {
    const v = e.currentTarget;
    v.playbackRate = speed;
    v.volume = volume;
    v.muted = muted;
    const req = reqRef.current;
    const maxOff = Number.isFinite(v.duration) ? Math.max(0, v.duration - 0.2) : req.offset;
    const off = Math.min(req.offset || 0, maxOff);
    if (off > 0) {
      try { v.currentTime = off; } catch { /* noop */ }
    }
    if (req.auto) {
      req.auto = false;
      v.play().catch(() => {});
    }
  };

  const handleVideoError = () => {
    if (!current) return;
    // 第一次失败：原片多为 HEVC，自动回退到网关转码回放再试一次
    if (proxyFor !== current.name) {
      reqRef.current = { offset: Math.max(0, Number(videoPos) || 0), auto: true };
      setProxyFor(current.name);
      setProxyLoading(true);
      setVideoError(false);
      setPlaySeq((n) => n + 1);
      return;
    }
    setProxyLoading(false);
    setVideoError(true);
  };

  const handleEnded = () => {
    const idx = dayClips.findIndex((c) => c.name === current?.name);
    if (idx >= 0 && idx < dayClips.length - 1) {
      const next = dayClips[idx + 1];
      if (!next.active) {
        playClip(next, { offset: 0, auto: true });
        return;
      }
    }
    setPlaying(false);
  };

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || current?.active) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  };

  const changeSpeed = (sp) => {
    setSpeed(sp);
    if (videoRef.current) videoRef.current.playbackRate = sp;
  };

  const changeVolume = (val) => {
    const v = Number(val);
    setVolume(v);
    setMuted(v === 0);
    if (videoRef.current) {
      videoRef.current.volume = v;
      videoRef.current.muted = v === 0;
    }
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (videoRef.current) videoRef.current.muted = next;
  };

  const remove = useCallback(async () => {
    const name = confirmName;
    setConfirmName('');
    if (!name) return;
    setBusy(true);
    try {
      await deleteRecordingFile(supportRef.current, camera, name);
      toast('已删除');
      setFiles((prev) => (prev || []).filter((f) => f.name !== name));
      if (current?.name === name) {
        setCurrent(null);
        setPlaying(false);
        setVideoPos(0);
      }
    } catch (e) {
      toast(e?.message || '删除失败', true);
    } finally {
      setBusy(false);
    }
  }, [camera, confirmName, current?.name, toast]);

  const dateStr = dashDate(day);
  const base = dayStart(dateStr);
  const dayIdx = days.indexOf(day);
  const canPrev = dayIdx > 0;
  const canNext = dayIdx >= 0 && dayIdx < days.length - 1;
  const stepDay = (delta) => {
    const next = days[dayIdx + delta];
    if (next) {
      userPickedRef.current = false;
      setDay(next);
    }
  };

  const currentStartSec = current && base != null ? Math.max(0, current.start - base) : null;
  const playSec = current && base != null
    ? Math.min(DAY_SECONDS, Math.max(0, currentStartSec + (Number(videoPos) || 0)))
    : null;
  const playPct = draft != null
    ? (draft / DAY_SECONDS) * 100
    : (playSec != null ? (playSec / DAY_SECONDS) * 100 : null);
  const clockTs = draft != null && base != null
    ? base + draft
    : (current ? current.start + (Number(videoPos) || 0) : null);

  const secFromClientX = (clientX) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect?.width) return 0;
    const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(pct * DAY_SECONDS);
  };
  const onTrackDown = (e) => {
    if (e.button !== 0 || !dayClips.length) return;
    e.preventDefault();
    dragRef.current = true;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* noop */ }
    setDraft(secFromClientX(e.clientX));
  };
  const onTrackMove = (e) => {
    if (dragRef.current) setDraft(secFromClientX(e.clientX));
  };
  const onTrackUp = (e) => {
    if (!dragRef.current) return;
    dragRef.current = false;
    const sec = secFromClientX(e.clientX);
    setDraft(null);
    selectAt(sec);
  };
  const onTrackCancel = () => {
    dragRef.current = false;
    setDraft(null);
  };
  const onTrackKey = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const from = playSec ?? 0;
    const next = Math.min(DAY_SECONDS, Math.max(0, from + (e.key === 'ArrowRight' ? 60 : -60)));
    selectAt(next);
  };

  const cams = status?.cameras || [];
  const hasData = files !== null && !loadError && groups.length > 0;

  return (
    <>
      <div className="event-page rec-page" role="dialog" aria-modal="true" aria-label="录像回看" data-testid="recording-drawer">
        <header className="event-page-head">
          <div className="event-page-title">
            <span>录像回看</span>
            {camera && <b>{displayName(camera)}</b>}
          </div>
          {cams.length > 0 && (
            <div className="rec-chips rec-head-cams">
              {cams.map((c) => (
                <button key={c.name} type="button" title={c.name} className={camera === c.name ? 'on' : ''}
                  onClick={() => setCamera(c.name)}>{displayName(c.name)}</button>
              ))}
            </div>
          )}
          {dateStr && (
            <div className="rec-tl-daynav">
              <button type="button" className="timeline-day-step" aria-label="前一天" title="前一天"
                disabled={!canPrev} onClick={() => stepDay(-1)}>‹</button>
              <span className="rec-tl-day" data-testid="rec-day">{formatClock(dateStr)}</span>
              <button type="button" className="timeline-day-step" aria-label="后一天" title="后一天"
                disabled={!canNext} onClick={() => stepDay(1)}>›</button>
            </div>
          )}
          <button type="button" className="event-refresh" aria-label="刷新录像列表" title="刷新"
            onClick={() => refreshAll({ quiet: false })}>刷新</button>
          <button type="button" className="event-page-close" aria-label="关闭" title="关闭" onClick={onClose}>×</button>
        </header>

        <div className="event-page-body">
          <section className="event-player-pane">
            <div className="event-stage rec-stage">
              {loadError ? (
                <div className="event-stage-empty">
                  <span>{loadError}</span>
                  <button type="button" className="event-control-close" onClick={() => loadFiles(camera)}>重试</button>
                </div>
              ) : files === null ? (
                <div className="event-stage-empty"><span>正在读取录像文件…</span></div>
              ) : groups.length === 0 ? (
                <div className="event-stage-empty">
                  <span className="event-stage-empty-icon" aria-hidden="true">▷</span>
                  <span>还没有录像文件。可在「设置 → 录像」中开启录制。</span>
                </div>
              ) : current && !current.active ? (
                <video
                  key={`${current.name}-${playSeq}`}
                  ref={videoRef}
                  playsInline
                  preload="metadata"
                  src={recordingFileUrl(support, camera, current.name, { inline: true, play: proxyFor === current.name })}
                  onClick={togglePlay}
                  onLoadedMetadata={handleMeta}
                  onCanPlay={() => setProxyLoading(false)}
                  onTimeUpdate={(e) => setVideoPos(e.currentTarget.currentTime || 0)}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onEnded={handleEnded}
                  onError={handleVideoError}
                />
              ) : current?.active ? (
                <div className="event-stage-empty">
                  <span>该片段正在录制中，录制完成后可回放</span>
                </div>
              ) : (
                <div className="event-stage-empty"><span>该日期没有录像</span></div>
              )}

              {proxyLoading && !videoError && (
                <div className="event-stage-hint">
                  <span>首次播放该片段需要服务端转码为 H.264，请稍候…</span>
                </div>
              )}
              {videoError && (
                <div className="event-stage-hint">
                  <span>无法在浏览器内播放该片段，请下载后用播放器打开。</span>
                </div>
              )}
            </div>

            {hasData && (
              <>
                <div className="rec-tl-wrap">
                  <div className="rec-tl-top">
                    <span className="rec-tl-clock" data-testid="rec-clock">{clockTs != null ? formatClock(clockTs) : '--:--:--'}</span>
                    <span className={`rec-tl-state${playing ? ' on' : ''}`}>{playing ? '回放中' : (current ? '已暂停' : '待播放')}</span>
                  </div>
                  <div
                    ref={trackRef}
                    className="rec-tl-track"
                    data-testid="rec-tl-track"
                    role="slider"
                    aria-label="录像时间轴"
                    aria-valuemin={0}
                    aria-valuemax={DAY_SECONDS}
                    aria-valuenow={Math.round(playSec ?? 0)}
                    tabIndex={0}
                    onPointerDown={onTrackDown}
                    onPointerMove={onTrackMove}
                    onPointerUp={onTrackUp}
                    onPointerCancel={onTrackCancel}
                    onKeyDown={onTrackKey}
                  >
                    {base != null && dayClips.map((c) => {
                      const s = Math.max(c.start, base);
                      const e = Math.min(c.end, base + DAY_SECONDS);
                      if (!(e > s)) return null;
                      const left = ((s - base) / DAY_SECONDS) * 100;
                      const width = Math.max(((e - s) / DAY_SECONDS) * 100, 0.25);
                      return (
                        <span
                          key={c.name}
                          className={`rec-tl-seg${current?.name === c.name ? ' on' : ''}`}
                          style={{ left: `${left}%`, width: `${width}%` }}
                        />
                      );
                    })}
                    {playPct != null && (
                      <span className="rec-tl-playhead" style={{ left: `${playPct}%` }} aria-hidden="true" />
                    )}
                  </div>
                  <div className="rec-tl-marks" aria-hidden="true">
                    <span>0:00</span><span>6:00</span><span>12:00</span><span>18:00</span><span>24:00</span>
                  </div>
                </div>

                <div className="event-controls rec-controls">
                  <button type="button" className="event-control-btn" aria-label={playing ? '暂停' : '播放'}
                    title={playing ? '暂停' : '播放'} onClick={togglePlay} disabled={!current || !!current.active}>
                    {playing ? (
                      <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1" /><rect x="14" y="4" width="4" height="16" rx="1" /></svg>
                    ) : (
                      <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 4.5v15l12-7.5Z" /></svg>
                    )}
                  </button>
                  <span className="event-control-time">
                    {fmtElapsed(videoPos)} / {fmtElapsed(current?.dur || 0)}
                  </span>
                  <span className="event-control-title">
                    {current ? `${formatClock(current.start)} – ${formatClock(current.end)} · ${formatDuration(current.dur)} · ${formatBytes(current.size)}` : '该日期没有录像'}
                  </span>
                  <div className="event-rate" role="group" aria-label="回放倍速">
                    {SPEEDS.map((sp) => (
                      <button key={sp} type="button" className={speed === sp ? 'on' : ''}
                        onClick={() => changeSpeed(sp)}>{sp}×</button>
                    ))}
                  </div>
                  <button type="button" className="event-control-btn" aria-label={muted ? '开启声音' : '静音'}
                    title={muted ? '开启声音' : '静音'} onClick={toggleMute}>
                    {muted || volume === 0 ? (
                      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" strokeLinejoin="round" /><path d="M17 9l4 6M21 9l-4 6" strokeLinecap="round" /></svg>
                    ) : (
                      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" strokeLinejoin="round" /><path d="M17 8.5a5 5 0 0 1 0 7M19.5 6a8.5 8.5 0 0 1 0 12" strokeLinecap="round" /></svg>
                    )}
                  </button>
                  <input
                    type="range"
                    className="event-volume"
                    min="0"
                    max="1"
                    step="0.05"
                    value={muted ? 0 : volume}
                    onChange={(e) => changeVolume(e.target.value)}
                    aria-label="音量"
                  />
                  <span className="event-volume-pct">{Math.round((muted ? 0 : volume) * 100)}%</span>
                  {current && !current.active && (
                    <a className="event-control-close rec-dl-link" href={recordingFileUrl(support, camera, current.name)} download={current.name}>下载</a>
                  )}
                  {current && !current.active && (
                    <button type="button" className="event-control-close" disabled={busy}
                      onClick={() => setConfirmName(current.name)} data-testid="rec-delete">删除</button>
                  )}
                  <button type="button" className="event-control-close" onClick={onClose}>关闭</button>
                </div>
              </>
            )}
          </section>
        </div>
      </div>

      <ConfirmDialog
        message={confirmName ? `删除录像 ${confirmName}？删除后无法恢复。` : ''}
        onConfirm={remove}
        onCancel={() => setConfirmName('')}
      />
    </>
  );
}
