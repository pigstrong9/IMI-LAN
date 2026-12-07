import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Chip, Drawer, Spinner, ToggleButton, ToggleButtonGroup } from '@heroui/react';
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

function EventThumb({ url }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!url) return undefined;
    const controller = new AbortController();
    let objectUrl = '';
    loadEventThumb(url, controller.signal)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {});
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);
  return src ? <img src={src} alt="" /> : <span className="event-thumb-empty" />;
}

/**
 * Xiaomi cloud event drawer: event list/grid, thumbnails and clip playback.
 * Clips come from the engine as short MP4 segments. Browsers without HEVC
 * (Edge/Chrome on Windows) request `codec=h264`; the engine transcodes each
 * segment server-side.
 */
export default function EventDrawer({ isOpen = false, onClose, name, displayName, userID, region, meta }) {
  const did = String(meta?.did || '');
  const model = String(meta?.model || '');
  const [load, setLoad] = useState('idle'); // idle|loading|ready|error
  const [events, setEvents] = useState([]);
  const [days, setDays] = useState([]);
  const [day, setDay] = useState('');
  const [error, setError] = useState(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const [selected, setSelected] = useState(null);
  const [clip, setClip] = useState(null);
  const [segIndex, setSegIndex] = useState(0);
  const [clipBusy, setClipBusy] = useState(false);
  const [segmentLoading, setSegmentLoading] = useState(false);
  const [playerError, setPlayerError] = useState('');
  const videoRef = useRef(null);
  const blobUrlRef = useRef('');
  const loadSeqRef = useRef(0);
  const segCacheRef = useRef(new Map());
  const segFetchesRef = useRef(new Map());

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
    const v = videoRef.current;
    if (!v) return;
    try { v.pause(); } catch { /* noop */ }
    v.removeAttribute('src');
    try { v.load(); } catch { /* noop */ }
  }, []);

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
    stopVideo();
    clearSegmentCache();

    fetchEvents({ id: userID, region, did, model, days: 7 })
      .then((data) => {
        if (!alive) return;
        const list = Array.isArray(data?.events) ? data.events : [];
        const dayList = eventDayList(list).length ? eventDayList(list) : (Array.isArray(data?.days) ? data.days : []);
        setEvents(list);
        setDays(dayList);
        setDay(dayList[0] || '');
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
    // Unmounting the grid aborts queued thumbnail fetches (see EventThumb), so
    // the clip segment can use the freed browser connections.
    stopVideo();
    clearSegmentCache();
    setSelected(ev);
    setClip(null);
    setSegIndex(0);
    setPlayerError('');
    setClipBusy(true);
    try {
      const res = await fetch(ev.clip_url, { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!Array.isArray(data?.segments) || !data.segments.length) throw new Error('没有可播放的片段');
      setClip(data);
    } catch (err) {
      setPlayerError(err.message || '片段加载失败');
    } finally {
      setClipBusy(false);
    }
  }, [stopVideo, clearSegmentCache]);

  const backToList = useCallback(() => {
    stopVideo();
    clearSegmentCache();
    setSelected(null);
    setClip(null);
    setSegIndex(0);
    setPlayerError('');
  }, [stopVideo, clearSegmentCache]);

  const onSegmentEnded = useCallback(() => {
    setSegIndex((i) => {
      if (i + 1 < segments.length) return i + 1;
      const v = videoRef.current;
      if (v) { try { v.pause(); } catch { /* noop */ } }
      return i;
    });
  }, [segments.length]);

  const dayEvents = useMemo(
    () => events.filter((ev) => ev.day === day),
    [events, day],
  );

  const handleOpenChange = (open) => {
    if (!open) onClose?.();
  };

  return (
    <Drawer.Backdrop isOpen={isOpen} onOpenChange={handleOpenChange}>
      <Drawer.Content placement="bottom">
        <Drawer.Dialog className="event-dialog" aria-label={`云端事件 ${displayName || name || ''}`}>
          <Drawer.Handle />
          <Drawer.CloseTrigger className="min-h-11 min-w-11" />
          <Drawer.Header>
            <Drawer.Heading className="flex items-center gap-2 pr-10">
              <span>云端事件</span>
              {displayName && <span className="truncate text-sm font-normal text-muted">{displayName}</span>}
            </Drawer.Heading>
          </Drawer.Header>

          <Drawer.Body className="flex flex-col gap-3 overflow-y-auto">
            {load === 'loading' && (
              <div className="event-loading"><Spinner color="accent" /><span>正在读取云端事件…</span></div>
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

            {load === 'ready' && !events.length && (
              <Alert status="warning">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>最近没有云端事件</Alert.Title>
                  <Alert.Description>可尝试在米家中开启事件录像/消息提醒。</Alert.Description>
                </Alert.Content>
              </Alert>
            )}

            {load === 'ready' && events.length > 0 && (
              <>
                {selected ? (
                  <div className="event-player">
                    <video
                      ref={videoRef}
                      controls
                      autoPlay
                      playsInline
                      muted
                      poster={selected.img_url || undefined}
                      onEnded={onSegmentEnded}
                      onError={() => setPlayerError(hevc ? '片段加载失败' : '当前设备不支持 HEVC，且服务端转码不可用')}
                    />
                    {segmentLoading && (
                      <div className="event-poster-hint" data-testid="event-segment-loading">
                        <Spinner size="sm" color="accent" />
                        正在从云端加载片段…
                      </div>
                    )}
                    <div className="event-player-bar">
                      <div className="event-player-meta">
                        <b>{eventLabel(selected)}</b>
                        <span>
                          {selected.day} {eventClock(selected)} · {eventDuration(selected)}
                          {segments.length > 0 ? ` · 片段 ${segIndex + 1}/${segments.length}` : ''}
                        </span>
                      </div>
                      <Button size="sm" variant="secondary" className="min-h-10" onPress={backToList}>返回列表</Button>
                    </div>
                    {clipBusy && <div className="event-loading small"><Spinner size="sm" color="accent" />正在解密片段…</div>}
                    {playerError && (
                      <Alert status="warning" className="mt-2">
                        <Alert.Indicator />
                        <Alert.Content>
                          <Alert.Title>无法播放</Alert.Title>
                          <Alert.Description>{playerError}</Alert.Description>
                        </Alert.Content>
                      </Alert>
                    )}
                  </div>
                ) : (
                  <>
                    {days.length > 0 && (
                      <ToggleButtonGroup
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={[day]}
                        onSelectionChange={(keys) => {
                          const next = [...keys][0];
                          if (next) setDay(String(next));
                        }}
                        aria-label="事件日期"
                        className="flex-wrap"
                      >
                        {days.map((d) => (
                          <ToggleButton key={d} id={d} className="min-h-9">
                            {d.slice(5).replace('-', '/')}
                          </ToggleButton>
                        ))}
                      </ToggleButtonGroup>
                    )}

                    <div className="event-grid">
                      {dayEvents.map((ev) => (
                        <button key={ev.file_id} type="button" className="event-card" onClick={() => openEvent(ev)}>
                          <span className="event-thumb">
                            <EventThumb url={ev.img_url} />
                          </span>
                          <span className="event-card-row">
                            <span className="event-card-time">{eventClock(ev)}</span>
                            {ev.is_alarm && <Chip size="sm" color="danger" variant="soft">告警</Chip>}
                          </span>
                          <span className="event-card-label">{eventLabel(ev)}</span>
                          <span className="event-card-duration">{eventDuration(ev)}</span>
                        </button>
                      ))}
                    </div>
                    {!dayEvents.length && (
                      <p className="set-hint">这一天没有事件，切到其他日期看看。</p>
                    )}
                  </>
                )}
              </>
            )}
          </Drawer.Body>
        </Drawer.Dialog>
      </Drawer.Content>
    </Drawer.Backdrop>
  );
}
