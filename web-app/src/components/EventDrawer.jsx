import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Spinner } from '@heroui/react';
import {
  clipSegmentUrls,
  eventClock,
  eventDayList,
  eventDuration,
  eventLabel,
  fetchEvents,
  loadEventThumb,
  supportsHevc,
} from '../lib/events.js';
import './events.css';
import { useModalFocus } from '../lib/useModalFocus.js';

function EventThumb({ url }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!url) return undefined;
    const controller = new AbortController();
    let objectUrl = '';
    let alive = true;
    loadEventThumb(url, controller.signal)
      .then((blob) => {
        if (!alive || controller.signal.aborted) return; // 已卸载/切换：绝不创建无人回收的 object URL
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {});
    return () => {
      alive = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);
  return src ? <img src={src} alt="" /> : <span className="event-thumb-empty" />;
}

function dayShort(value) {
  return String(value || '').slice(5).replace('-', '/');
}

function fmtTime(value) {
  const n = Math.max(0, Number(value) || 0);
  const m = Math.floor(n / 60);
  const s = Math.floor(n % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Xiaomi cloud event screen: CamDeck-style player on the left and recording
 * list on the right. Clips are short MP4 segments; browsers without HEVC
 * request `codec=h264` and the engine transcodes each segment.
 */
export default function EventDrawer({ isOpen = false, onClose, name, displayName, userID, region, meta }) {
  const did = String(meta?.did || '');
  const model = String(meta?.model || '');
  const [load, setLoad] = useState('idle'); // idle|loading|ready|error
  const [events, setEvents] = useState([]);
  const [days, setDays] = useState([]);
  const [day, setDay] = useState(''); // '' = all
  const [error, setError] = useState(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const [selected, setSelected] = useState(null);
  const [clip, setClip] = useState(null);
  const [segIndex, setSegIndex] = useState(0);
  const [clipBusy, setClipBusy] = useState(false);
  const [segmentLoading, setSegmentLoading] = useState(false);
  const [playerError, setPlayerError] = useState('');

  const [playing, setPlaying] = useState(false);
  const [finished, setFinished] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rate, setRate] = useState(1);
  const [muted, setMuted] = useState(true);
  const [volume, setVolume] = useState(0);

  const videoRef = useRef(null);
  const drawerRef = useRef(null);
  useModalFocus(isOpen, drawerRef);
  const blobUrlRef = useRef('');
  const loadSeqRef = useRef(0);
  const segCacheRef = useRef(new Map());
  const segIndexRef = useRef(0);
  segIndexRef.current = segIndex;
  const segFetchesRef = useRef(new Map());
  const rateRef = useRef(1);
  const mutedRef = useRef(true);
  const volumeRef = useRef(0);

  const hevc = useMemo(() => supportsHevc(), []);

  const clearSegmentCache = useCallback(() => {
    for (const { controller } of segFetchesRef.current.values()) controller.abort();
    segFetchesRef.current.clear();
    for (const url of segCacheRef.current.values()) URL.revokeObjectURL(url);
    segCacheRef.current.clear();
  }, []);

  const stopVideo = useCallback(() => {
    loadSeqRef.current++;
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = '';
    }
    setPlaying(false);
    setFinished(false);
    setCurrentTime(0);
    setDuration(0);
    const v = videoRef.current;
    if (!v) return;
    try { v.pause(); } catch { /* noop */ }
    v.removeAttribute('src');
    try { v.load(); } catch { /* noop */ }
  }, []);

  useEffect(() => {
    rateRef.current = rate;
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }, [rate]);

  useEffect(() => {
    mutedRef.current = muted;
    volumeRef.current = volume;
    const v = videoRef.current;
    if (v) {
      v.muted = muted;
      v.volume = volume;
    }
  }, [muted, volume]);

  useEffect(() => {
    if (!isOpen || !userID || !did) return undefined;
    let alive = true;
    setLoad('loading');
    setEvents([]);
    setDays([]);
    setDay('');
    setError(null);
    setSelected(null);
    setClip(null);
    setSegIndex(0);
    setClipBusy(false);
    setPlayerError('');
    setRate(1);
    rateRef.current = 1;
    stopVideo();
    clearSegmentCache();

    fetchEvents({ id: userID, region, did, model, days: 7 }, { force: reloadSeq > 0 })
      .then((data) => {
        if (!alive) return;
        const list = Array.isArray(data?.events) ? data.events : [];
        const fromEvents = eventDayList(list);
        const dayList = fromEvents.length ? fromEvents : (Array.isArray(data?.days) ? data.days : []);
        setEvents(list);
        setDays(dayList);
        setLoad('ready');
      })
      .catch((err) => {
        if (!alive) return;
        setError(err);
        setLoad('error');
      });

    return () => {
      alive = false;
      stopVideo();
    };
  }, [isOpen, userID, region, did, model, reloadSeq, stopVideo, clearSegmentCache]);

  useEffect(() => {
    if (!isOpen) return undefined;
    return () => {
      stopVideo();
      clearSegmentCache();
      setSelected(null);
      setClip(null);
    };
  }, [isOpen, stopVideo, clearSegmentCache]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.stopPropagation();
      onClose?.();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, onClose]);

  const segments = useMemo(
    () => (clip ? clipSegmentUrls(clip, hevc ? '' : 'h264') : []),
    [clip, hevc],
  );

  const loadSegment = useCallback((index) => {
    const cached = segCacheRef.current.get(index);
    if (cached) return Promise.resolve(cached);
    const pending = segFetchesRef.current.get(index);
    if (pending) return pending.promise;
    const url = segments[index];
    if (!url) return Promise.reject(new Error('没有可播放的片段'));

    const controller = new AbortController();
    const entry = { controller, promise: null };
    const promise = (async () => {
      // Fetch to a blob instead of pointing <video src> at the API: Chromium
      // can stall forever on Range responses from the reverse-proxied segment
      // endpoint even though the MP4 itself is valid.
      const res = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const objectUrl = URL.createObjectURL(blob);
      segCacheRef.current.set(index, objectUrl);
      // 上限 6 段：超出时逐出最早且当前未在播放的片段并释放 objectURL，
      // 否则长事件顺序播放/拖进度会把整段录像的 Blob 全留在内存里
      while (segCacheRef.current.size > 6) {
        const oldest = segCacheRef.current.keys().next().value;
        if (oldest === index || oldest === segIndexRef.current) break;
        const oldUrl = segCacheRef.current.get(oldest);
        segCacheRef.current.delete(oldest);
        if (oldUrl) URL.revokeObjectURL(oldUrl);
      }
      return objectUrl;
    })();
    entry.promise = promise;
    segFetchesRef.current.set(index, entry);
    promise
      .catch(() => {})
      .finally(() => {
        if (segFetchesRef.current.get(index) === entry) segFetchesRef.current.delete(index);
      });
    return promise;
  }, [segments]);

  useEffect(() => {
    if (!selected || !segments.length) return undefined;
    const gen = ++loadSeqRef.current;
    const current = segIndex;
    setSegmentLoading(!segCacheRef.current.has(current));
    setPlayerError('');
    setFinished(false);

    // Prefetch the current and next two segments so short clips advance without
    // a spinner between every segment.
    for (let i = current; i < Math.min(current + 3, segments.length); i++) {
      loadSegment(i).catch(() => {});
    }

    loadSegment(current)
      .then((url) => {
        if (gen !== loadSeqRef.current) return;
        blobUrlRef.current = url;
        const v = videoRef.current;
        if (!v) return;
        v.src = url;
        v.load();
        v.playbackRate = rateRef.current;
        v.muted = mutedRef.current;
        v.volume = volumeRef.current;
        v.play().catch(() => {});
        setSegmentLoading(false);
      })
      .catch((err) => {
        if (gen !== loadSeqRef.current || err.name === 'AbortError') return;
        setSegmentLoading(false);
        setPlayerError(err.message || '片段加载失败');
      });

    return undefined;
  }, [selected, segments, segIndex, loadSegment]);

  const openEvent = useCallback(async (ev) => {
    if (!ev?.clip_url) return;
    // Unmounting the list rows aborts queued thumbnail fetches, freeing browser
    // connections for the segment requests.
    stopVideo();
    clearSegmentCache();
    const gen = loadSeqRef.current;
    setSelected(ev);
    setClip(null);
    setSegIndex(0);
    setPlayerError('');
    setFinished(false);
    setClipBusy(true);
    setRate(1);
    rateRef.current = 1;
    try {
      const res = await fetch(ev.clip_url, { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (gen !== loadSeqRef.current) return;
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!Array.isArray(data?.segments) || !data.segments.length) throw new Error('没有可播放的片段');
      setClip(data);
    } catch (err) {
      if (gen === loadSeqRef.current) setPlayerError(err.message || '片段加载失败');
    } finally {
      if (gen === loadSeqRef.current) setClipBusy(false);
    }
  }, [stopVideo, clearSegmentCache]);

  useEffect(() => {
    if (!isOpen || load !== 'ready' || !events.length || selected) return;
    openEvent(events[0]);
  }, [isOpen, load, events, selected, openEvent]);

  const selectTab = useCallback((nextDay) => {
    setDay(nextDay);
    const list = nextDay ? events.filter((ev) => ev.day === nextDay) : events;
    if (list.length) openEvent(list[0]);
  }, [events, openEvent]);

  const onSegmentEnded = useCallback(() => {
    setSegIndex((i) => {
      if (i + 1 < segments.length) return i + 1;
      setFinished(true);
      const v = videoRef.current;
      if (v) {
        try {
          v.loop = false;
          v.pause();
        } catch { /* noop */ }
      }
      return i;
    });
  }, [segments.length]);

  const listEvents = useMemo(
    () => (day ? events.filter((ev) => ev.day === day) : events),
    [events, day],
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (finished) {
      setFinished(false);
      if (segIndex === 0) {
        // The segment-loading effect won't rerun for a single-segment clip, so
        // restart the same <video> directly instead of relying on state change.
        if (v) {
          try { v.currentTime = 0; } catch { /* noop */ }
          v.play().catch(() => {});
        }
      } else {
        setSegIndex(0);
      }
      return;
    }
    if (!v) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  }, [finished, segIndex]);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    if (!next && volume === 0) setVolume(0.6);
  }, [muted, volume]);

  const changeVolume = useCallback((next) => {
    const value = Math.max(0, Math.min(1, Number(next) || 0));
    setVolume(value);
    setMuted(value === 0);
  }, []);

  const changeRate = useCallback((next) => {
    setRate(next);
    rateRef.current = next;
    if (videoRef.current) videoRef.current.playbackRate = next;
  }, []);

  const seekTo = useCallback((next) => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.duration)) return;
    const value = Math.max(0, Math.min(v.duration, Number(next) || 0));
    try { v.currentTime = value; } catch { /* noop */ }
    setCurrentTime(value);
  }, []);

  if (!isOpen) return null;

  const selectedTitle = selected
    ? `${eventLabel(selected)} · ${selected.day} ${eventClock(selected)}`
    : '选择右侧事件开始播放';
  const volumePct = Math.round((muted ? 0 : volume) * 100);

  return (
    <div className="event-page" role="dialog" aria-modal="true" aria-label={`云端事件 ${displayName || name || ''}`} ref={drawerRef} tabIndex={-1}>
      <header className="event-page-head">
        <div className="event-page-title">
          <span>云端事件</span>
          {displayName && <b>{displayName}</b>}
        </div>
        <div className="event-page-head-actions">
          {load === 'ready' && events.length > 0 && <span className="event-page-count">{events.length} 条</span>}
          <button type="button" className="event-page-close" aria-label="关闭云端事件" title="关闭" onClick={onClose}>×</button>
        </div>
      </header>

      <div className="event-page-body">
        <section className="event-player-pane">
          <div className="event-stage">
            {selected ? (
              <video
                ref={videoRef}
                playsInline
                muted={muted}
                loop={false}
                poster={selected.img_url || undefined}
                onTimeUpdate={(ev) => {
                  const v = ev.currentTarget;
                  setCurrentTime(Number(v.currentTime) || 0);
                  if (Number.isFinite(v.duration)) setDuration(v.duration);
                }}
                onLoadedMetadata={(ev) => {
                  const v = ev.currentTarget;
                  if (Number.isFinite(v.duration)) setDuration(v.duration);
                  setCurrentTime(Number(v.currentTime) || 0);
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={onSegmentEnded}
                onClick={togglePlay}
                onError={() => setPlayerError(hevc ? '片段加载失败' : '当前设备不支持 HEVC，且服务端转码不可用')}
              />
            ) : (
              <div className="event-stage-empty">
                <span className="event-stage-empty-icon" aria-hidden="true">▷</span>
                <span>{load === 'loading' ? '正在读取云端事件…' : '选择右侧事件开始播放'}</span>
              </div>
            )}

            {(clipBusy || segmentLoading) && (
              <div className="event-stage-hint" data-testid="event-segment-loading">
                <Spinner size="sm" color="accent" />
                {segmentLoading ? '正在从云端加载片段…' : '正在读取片段…'}
              </div>
            )}

            {playerError && (
              <div className="event-stage-alert">
                <Alert status="warning">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Title>无法播放</Alert.Title>
                    <Alert.Description>{playerError}</Alert.Description>
                  </Alert.Content>
                </Alert>
              </div>
            )}
          </div>

          <div className="event-progress">
            <input
              type="range"
              min="0"
              max={duration || 0}
              step="0.01"
              value={Math.min(currentTime, duration || 0)}
              onChange={(ev) => seekTo(ev.currentTarget.value)}
              disabled={!selected || !duration}
              aria-label="事件播放进度"
            />
          </div>

          <div className="event-controls">
            <button type="button" className="event-control-btn" aria-label={playing ? '暂停' : '播放'} title={playing ? '暂停' : '播放'} onClick={togglePlay} disabled={!selected}>
              {playing ? (
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1" /><rect x="14" y="4" width="4" height="16" rx="1" /></svg>
              ) : (
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 4.5v15l12-7.5Z" /></svg>
              )}
            </button>
            <span className="event-control-time">{fmtTime(currentTime)} / {fmtTime(duration)}</span>
            <span className="event-control-title" title={selectedTitle}>{selectedTitle}</span>
            <div className="event-rate" role="group" aria-label="播放倍速">
              {[1, 2].map((sp) => (
                <button key={sp} type="button" className={rate === sp ? 'on' : ''} onClick={() => changeRate(sp)} disabled={!selected}>
                  {sp}×
                </button>
              ))}
            </div>
            <button type="button" className="event-control-btn" aria-label={muted ? '开启声音' : '静音'} title={muted ? '开启声音' : '静音'} onClick={toggleMute}>
              {muted || volume === 0 ? (
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" strokeLinejoin="round" /><path d="M17 9l4 6M21 9l-4 6" strokeLinecap="round" /></svg>
              ) : (
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" strokeLinejoin="round" /><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" strokeLinecap="round" /></svg>
              )}
            </button>
            <input
              type="range"
              className="event-volume"
              min="0"
              max="1"
              step="0.01"
              value={muted ? 0 : volume}
              onChange={(ev) => changeVolume(ev.currentTarget.value)}
              aria-label="音量"
            />
            <span className="event-volume-pct">{volumePct}%</span>
            <button type="button" className="event-control-close" onClick={onClose}>关闭</button>
          </div>
        </section>

        <aside className="event-side">
          <div className="event-side-head">
            <b>录制记录</b>
            <button
              type="button"
              className="event-refresh"
              onClick={() => setReloadSeq((n) => n + 1)}
              disabled={load === 'loading'}
            >
              刷新
            </button>
          </div>

          <div className="event-tabs">
            <button type="button" className={!day ? 'on' : ''} onClick={() => selectTab('')}>全部</button>
            {days.map((d) => (
              <button key={d} type="button" className={day === d ? 'on' : ''} onClick={() => selectTab(d)}>
                {dayShort(d)}
              </button>
            ))}
          </div>

          <div className="event-list">
            {load === 'loading' && (
              <div className="event-list-state">
                <Spinner size="sm" color="accent" />
                <span>正在读取云端事件…</span>
              </div>
            )}

            {load === 'error' && (
              <Alert status="danger">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>事件读取失败</Alert.Title>
                  <Alert.Description>{error?.message || '请稍后再试'}</Alert.Description>
                </Alert.Content>
                <Button size="sm" variant="secondary" onPress={() => setReloadSeq((n) => n + 1)}>重试</Button>
              </Alert>
            )}

            {load === 'ready' && !listEvents.length && (
              <Alert status="warning">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>{day ? '这一天没有事件' : '最近没有云端事件'}</Alert.Title>
                  <Alert.Description>可尝试在手机 App 中开启事件录像/消息提醒。</Alert.Description>
                </Alert.Content>
              </Alert>
            )}

            {load === 'ready' && listEvents.map((ev) => (
              <button
                key={ev.file_id}
                type="button"
                className={`event-row${selected?.file_id === ev.file_id ? ' on' : ''}`}
                onClick={() => openEvent(ev)}
              >
                <span className="event-row-thumb">
                  <EventThumb url={ev.img_url} />
                </span>
                <span className="event-row-body">
                  <span className="event-row-title">{eventLabel(ev)}</span>
                  <span className="event-row-meta">
                    {dayShort(ev.day)} {eventClock(ev)} · {eventDuration(ev)}
                  </span>
                </span>
                {ev.is_alarm && <span className="event-row-alarm" title="告警" aria-label="告警" />}
              </button>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
