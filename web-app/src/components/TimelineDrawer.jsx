import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Calendar,
  Popover,
  ProgressBar,
  Slider,
  Spinner,
  ToggleButton,
  ToggleButtonGroup,
} from '@heroui/react';
import { parseDate } from '@internationalized/date';
import { useApp } from '../state/AppContext.jsx';
import {
  clampSeek,
  dayOf,
  dayStart,
  fetchPlaybackPos,
  fetchTimeline,
  formatClock,
  goLive,
  normalizeSpeed,
  positionToPercent,
  secondsOfDay,
  segmentInDay,
  seekPlayback,
} from '../lib/playback.js';

const SPEEDS = [1, 4, 16];

const DAY_SECONDS = 86400;

/** Left/width percentages of a run clipped to the selected local day. */
function segmentBox(seg, base) {
  const start = Math.max(Number(seg.start), base);
  const end = Math.min(Number(seg.end), base + DAY_SECONDS);
  if (!(end > start)) return null;
  return {
    left: `${((start - base) / DAY_SECONDS) * 100}%`,
    // Very short runs still need to stay visible (min ≈ 2.5 min).
    width: `${Math.max(((end - start) / DAY_SECONDS) * 100, 0.18)}%`,
  };
}

/**
 * SD-card playback drawer, rendered only from Viewer.
 * Design: docs/design/camdeck-port/02-sd-playback.md §6.2.
 *
 * Drag/click only previews; the seek POST is sent on release (Slider
 * onChangeEnd). While a seek is in flight the slider and speed chips are
 * disabled, and the 1s position poll pauses so it cannot fight the seek.
 */
export default function TimelineDrawer({ isOpen = false, onClose, name, displayName, onPlaybackChange }) {
  const { state } = useApp();
  const autoRefresh = !!state.settings.timelineAutoRefresh;
  const [load, setLoad] = useState('idle'); // idle | loading | ready | error
  const [timeline, setTimeline] = useState(null);
  const [error, setError] = useState(null);
  const [refreshError, setRefreshError] = useState(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [day, setDay] = useState('');
  const [speed, setSpeed] = useState(1);
  const [position, setPosition] = useState(null);
  const [draft, setDraft] = useState(null);
  const [seekBusy, setSeekBusy] = useState(false);
  const [seekError, setSeekError] = useState(null);
  const [hint, setHint] = useState('');
  const [progress, setProgress] = useState({ received: 0, total: 0 });
  const [refreshing, setRefreshing] = useState(false);
  const [fetchingTimeline, setFetchingTimeline] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [nowTick, setNowTick] = useState(Date.now());
  const [calendarOpen, setCalendarOpen] = useState(false);

  // Tablet UI uses body{zoom}; CSS zoom breaks React Aria's anchored popover
  // math, which can push the calendar above the viewport. Unzoom only while
  // the picker is open and restore whatever was there afterwards.
  useEffect(() => {
    if (!calendarOpen) return undefined;
    const body = document.body;
    const prev = body.style.zoom;
    body.style.zoom = '1';
    return () => { body.style.zoom = prev; };
  }, [calendarOpen]);

  // 关闭抽屉/切换摄像头时复位日历弹层：组件常驻挂载（isOpen=false 只是 return null），
  // 不复位的话 zoom effect 不会 cleanup，body.style.zoom 会永久停在内联 1（平板 1.15/uiScale 失效），
  // 下次打开抽屉还会自动弹出日历。
  useEffect(() => {
    if (!isOpen) setCalendarOpen(false);
  }, [isOpen, name]);

  // Refs keep async callbacks from depending on stale props/state.
  const nameRef = useRef(name);
  nameRef.current = name;
  const openRef = useRef(isOpen);
  openRef.current = isOpen;
  const busyRef = useRef(false);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;
  const cooldownRef = useRef(cooldownUntil);
  cooldownRef.current = cooldownUntil;
  const pollRef = useRef(0);
  const reqIdRef = useRef(0);
  const fetchingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (ev) => {
      if (ev.key !== 'Escape') return;
      if (ev.target?.closest?.('.timeline-date-popover, [data-slot="dropdown-popover"], [data-slot="date-picker-popover"], [role="menu"]')) return;
      ev.stopPropagation();
      onClose?.();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, onClose]);

  const isPlayback = !!position?.is_playback;
  const progressPct = progress.total > 0
    ? Math.min(100, Math.round((progress.received / progress.total) * 100))
    : null;
  const cooldownLeft = Math.max(0, cooldownUntil - nowTick);
  const canRefresh = !fetchingTimeline && !refreshing && cooldownLeft <= 0;

  useEffect(() => {
    onPlaybackChange?.(isPlayback);
  }, [isPlayback, onPlaybackChange]);

  const stopTimelinePoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = 0;
    }
  }, []);

  const applyTimelineResponse = useCallback((res) => {
    const data = res || {};
    setProgress({
      received: Number(data.progress?.received) || 0,
      total: Number(data.progress?.total) || 0,
    });
    setRefreshing(!!data.refreshing);
    if (data.cooldown_ms) setCooldownUntil(Date.now() + Number(data.cooldown_ms));
    setRefreshError(data.last_error ? new Error(data.last_error) : null);

    if (data.cached || !data.refreshing) {
      const segments = Array.isArray(data.segments) ? data.segments : [];
      const days = Array.isArray(data.days) ? data.days : [];
      setTimeline({ segments, days });
      setDay((prev) => (days.includes(prev) ? prev : (days[days.length - 1] || '')));
      setLoad('ready');
    } else {
      // First index fetch: keep the progress bar, do not flash an empty card.
      setLoad('loading');
    }
    return data;
  }, []);

  const startTimelinePoll = useCallback(() => {
    if (pollRef.current) return;
    pollRef.current = setInterval(async () => {
      if (!openRef.current || !nameRef.current) {
        stopTimelinePoll();
        return;
      }
      try {
        const res = await fetchTimeline(nameRef.current);
        if (!openRef.current) return;
        const data = applyTimelineResponse(res);
        if (!data.refreshing) stopTimelinePoll();
      } catch (err) {
        stopTimelinePoll();
        if (!openRef.current) return;
        if (timelineRef.current) {
          setRefreshError(err);
          setLoad('ready');
        } else {
          setError(err);
          setLoad('error');
        }
      }
    }, 700);
  }, [applyTimelineResponse, stopTimelinePoll]);

  const loadTimeline = useCallback(async ({ refresh = false } = {}) => {
    const target = nameRef.current;
    if (!target || fetchingRef.current) return;
    if (refresh && cooldownRef.current > Date.now()) return;

    const reqId = ++reqIdRef.current;
    fetchingRef.current = true;
    setFetchingTimeline(true);
    if (refresh) setRefreshError(null);
    if (!timelineRef.current) setLoad('loading');

    try {
      const res = await fetchTimeline(target, { refresh });
      if (reqId !== reqIdRef.current || !openRef.current) return;
      const data = applyTimelineResponse(res);
      if (data.refreshing) startTimelinePoll();
    } catch (err) {
      if (reqId !== reqIdRef.current || !openRef.current) return;
      if (timelineRef.current) {
        setRefreshError(err);
        setLoad('ready');
      } else {
        setError(err);
        setLoad('error');
      }
      setCooldownUntil(Date.now() + 10000);
    } finally {
      if (reqId === reqIdRef.current) {
        fetchingRef.current = false;
        setFetchingTimeline(false);
      }
    }
  }, [applyTimelineResponse, startTimelinePoll]);

  // Load timeline + current position whenever the drawer opens (or the stream
  // name changes while it is open). The API serves the persistent cache first;
  // only a missing/forced refresh touches the camera.
  useEffect(() => {
    if (!isOpen || !name) {
      stopTimelinePoll();
      return undefined;
    }

    let alive = true;
    reqIdRef.current++;
    stopTimelinePoll();
    setLoad('loading');
    setTimeline(null);
    timelineRef.current = null;
    setError(null);
    setRefreshError(null);
    setSeekError(null);
    setSeekBusy(false);
    setDraft(null);
    setHint('');
    setDay('');
    setPosition(null);
    setSpeed(1);
    setProgress({ received: 0, total: 0 });
    setRefreshing(false);
    setFetchingTimeline(false);
    setCooldownUntil(0);
    fetchingRef.current = false;

    loadTimeline({ refresh: false });
    fetchPlaybackPos(name)
      .then((pos) => {
        if (!alive || !pos) return;
        setPosition(pos);
        setSpeed(normalizeSpeed(pos.speed));
        if (pos.is_playback && pos.ts) {
          const posDay = dayOf(pos.ts);
          setDay((prev) => prev || posDay);
        }
      })
      .catch((err) => {
        if (alive && err?.status === 409) setHint(err.message);
      });

    return () => {
      alive = false;
      reqIdRef.current++;
      stopTimelinePoll();
    };
  }, [isOpen, name, reloadSeq, loadTimeline, stopTimelinePoll]);

  // Keep the cooldown text/disable state ticking without re-rendering constantly.
  useEffect(() => {
    if (!cooldownUntil || cooldownUntil <= Date.now()) return undefined;
    const timer = setInterval(() => {
      const now = Date.now();
      setNowTick(now);
      if (now >= cooldownUntil) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  // Optional low-frequency refresh. Off by default; when on, only while the
  // drawer is open. The engine still enforces single-flight + cooldown.
  useEffect(() => {
    if (!isOpen || !name || !autoRefresh) return undefined;
    const timer = setInterval(() => {
      if (!openRef.current || fetchingRef.current || refreshingRef.current) return;
      if (cooldownRef.current > Date.now()) return;
      loadTimeline({ refresh: true });
    }, 5 * 60 * 1000);
    return () => clearInterval(timer);
  }, [isOpen, name, autoRefresh, loadTimeline]);

  // Poll the playhead only while open *and* the camera is in playback.
  useEffect(() => {
    if (!isOpen || !name || !isPlayback || seekBusy) return undefined;
    let alive = true;
    const timer = setInterval(async () => {
      try {
        const pos = await fetchPlaybackPos(name);
        if (alive && pos) setPosition(pos);
      } catch (err) {
        if (alive && err?.status === 409) {
          setPosition((prev) => (prev ? { ...prev, is_playback: false } : prev));
          setHint(err.message);
        }
      }
    }, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, [isOpen, name, isPlayback, seekBusy]);

  const doSeek = useCallback(async (targetTs, nextSpeed) => {
    if (!nameRef.current) return;
    const sp = normalizeSpeed(nextSpeed);
    busyRef.current = true;
    setSeekBusy(true);
    setSeekError(null);
    try {
      const res = await seekPlayback(nameRef.current, targetTs, sp);
      setPosition({
        name: nameRef.current,
        ts: targetTs,
        start_time: Number(res?.file_start) || targetTs,
        speed: sp,
        is_playback: true,
        seeking: false,
        active: true,
      });
      setSpeed(sp);
      setHint('');
    } catch (err) {
      if (err?.status === 409) setHint(err.message);
      else setSeekError(err);
    } finally {
      busyRef.current = false;
      setSeekBusy(false);
      setDraft(null);
    }
  }, []);

  const submitSlider = useCallback((seconds) => {
    const base = dayStart(day);
    if (base == null || !timeline) { setDraft(null); return; }
    const snapped = clampSeek(timeline.segments, base + Math.round(Number(seconds) || 0));
    if (!snapped) { setDraft(null); return; }
    doSeek(snapped.start + snapped.offset, speed);
  }, [day, timeline, speed, doSeek]);

  const changeSpeed = useCallback((keys) => {
    const next = normalizeSpeed([...keys][0]);
    if (next === speed) return;
    setSpeed(next);
    // In playback: re-seek at the current timestamp with the new speed.
    if (position?.is_playback && Number(position.ts) > 0) {
      doSeek(Number(position.ts), next);
    }
  }, [speed, position?.is_playback, position?.ts, doSeek]);

  const backToLive = useCallback(async () => {
    if (!nameRef.current) return;
    busyRef.current = true;
    setSeekBusy(true);
    setSeekError(null);
    try {
      await goLive(nameRef.current);
      setPosition((prev) => ({ ...(prev || {}), name: nameRef.current, ts: 0, speed: 1, is_playback: false, seeking: false, active: true }));
      setSpeed(1);
      setHint('');
    } catch (err) {
      if (err?.status === 409) setHint(err.message);
      else setSeekError(err);
    } finally {
      busyRef.current = false;
      setSeekBusy(false);
      setDraft(null);
    }
  }, []);

  const base = dayStart(day);
  const daySegments = useMemo(
    () => (timeline && day ? timeline.segments.filter((seg) => segmentInDay(seg, day)) : []),
    [timeline, day],
  );

  const playheadTs = isPlayback && Number(position?.ts) > 0 ? Number(position.ts) : 0;
  const playheadSeconds = playheadTs && base != null && dayOf(playheadTs) === day
    ? secondsOfDay(playheadTs)
    : null;
  const sliderValue = draft != null ? draft : (playheadSeconds ?? 0);
  const sliderTs = base != null ? base + Math.round(sliderValue) : null;
  const playheadPct = playheadTs ? positionToPercent(playheadTs, day) : null;
  const hasDays = !!timeline?.days?.length;
  const dayIndex = timeline?.days ? timeline.days.indexOf(day) : -1;
  const canPrevDay = dayIndex > 0;
  const canNextDay = dayIndex >= 0 && dayIndex < (timeline?.days?.length || 0) - 1;
  const stepDay = (delta) => {
    const list = timeline?.days || [];
    const next = list[dayIndex + delta];
    if (next) {
      setDay(next);
      setDraft(null);
    }
  };
  const daySet = useMemo(() => new Set(timeline?.days || []), [timeline?.days]);
  const dateValue = useMemo(() => {
    if (!day) return null;
    try { return parseDate(day); } catch { return null; }
  }, [day]);
  const minDate = useMemo(() => {
    const list = timeline?.days || [];
    return list.length ? parseDate(list[0]) : null;
  }, [timeline?.days]);
  const maxDate = useMemo(() => {
    const list = timeline?.days || [];
    return list.length ? parseDate(list[list.length - 1]) : null;
  }, [timeline?.days]);
  const isDateUnavailable = useCallback((date) => !daySet.has(date.toString()), [daySet]);

  if (!isOpen) return null;

  return (
    <section
      className="timeline-panel"
      role="region"
      aria-label={`回看 ${displayName || name || ''}`}
    >
      <header className="timeline-panel-head">
        <div className="timeline-panel-title">
          <span>回看</span>
          {displayName && <b>{displayName}</b>}
        </div>
        {hasDays && (
          <div className="timeline-day-nav">
            <button
              type="button"
              className="timeline-day-step"
              aria-label="前一天"
              title="前一天"
              disabled={seekBusy || !canPrevDay}
              onClick={() => stepDay(-1)}
            >
              ‹
            </button>
            <Popover isOpen={calendarOpen} onOpenChange={setCalendarOpen}>
              <Popover.Trigger
                className="timeline-day-trigger"
                aria-label="选择日期"
                title="选择日期"
                data-testid="timeline-day"
              >
                <span>{day ? formatClock(day) : '--'}</span>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                  <rect x="3" y="5" width="18" height="16" rx="2" />
                  <path d="M8 3v4M16 3v4M3 10h18" strokeLinecap="round" />
                </svg>
              </Popover.Trigger>
              <Popover.Content placement="top start" className="timeline-date-popover">
                <Popover.Dialog aria-label="选择日期" className="timeline-date-dialog">
                  <Calendar
                    aria-label="选择日期"
                    value={dateValue}
                    minValue={minDate}
                    maxValue={maxDate}
                    isDateUnavailable={isDateUnavailable}
                    onChange={(value) => {
                      if (!value) return;
                      const next = value.toString();
                      if (!daySet.has(next)) return;
                      setDay(next);
                      setDraft(null);
                      setCalendarOpen(false);
                    }}
                  >
                    <Calendar.Header>
                      <Calendar.Heading />
                      <Calendar.NavButton slot="previous" />
                      <Calendar.NavButton slot="next" />
                    </Calendar.Header>
                    <Calendar.Grid>
                      <Calendar.GridHeader>
                        {(weekday) => <Calendar.HeaderCell>{weekday}</Calendar.HeaderCell>}
                      </Calendar.GridHeader>
                      <Calendar.GridBody>
                        {(date) => <Calendar.Cell date={date} />}
                      </Calendar.GridBody>
                    </Calendar.Grid>
                  </Calendar>
                </Popover.Dialog>
              </Popover.Content>
            </Popover>
            <button
              type="button"
              className="timeline-day-step"
              aria-label="后一天"
              title="后一天"
              disabled={seekBusy || !canNextDay}
              onClick={() => stepDay(1)}
            >
              ›
            </button>
          </div>
        )}
        <span className="timeline-clock" data-testid="timeline-clock">
          {sliderTs != null ? formatClock(sliderTs) : '--:--:--'}
        </span>
        <span className={`timeline-status${isPlayback ? ' on' : ''}`}>
          {isPlayback ? '回放中' : '实时画面'}
        </span>
        <div className="timeline-panel-actions">
          {seekBusy && <Spinner size="sm" color="accent" />}
          <ToggleButtonGroup
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[String(speed)]}
            onSelectionChange={changeSpeed}
            isDisabled={seekBusy}
            aria-label="回放倍速"
            className="timeline-speed"
          >
            {SPEEDS.map((sp) => (
              <ToggleButton key={sp} id={String(sp)}>
                {sp}×
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
          <Button
            size="sm"
            variant={isPlayback ? 'primary' : 'secondary'}
            className="min-h-8"
            isDisabled={!isPlayback || seekBusy}
            onPress={backToLive}
            data-testid="timeline-live"
          >
            看实时
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="min-h-8"
            isDisabled={!canRefresh}
            onPress={() => loadTimeline({ refresh: true })}
            data-testid="timeline-refresh"
          >
            {fetchingTimeline || refreshing
              ? '刷新中…'
              : cooldownLeft > 0
                ? `${Math.ceil(cooldownLeft / 1000)}s`
                : '刷新'}
          </Button>
          <button type="button" className="timeline-close" aria-label="关闭回看" title="关闭回看" onClick={onClose}>
            ×
          </button>
        </div>
      </header>

      <div className="timeline-panel-body">
            {(load === 'loading' || refreshing) && (
              <div className="timeline-progress" data-testid="timeline-progress">
                <ProgressBar.Root
                  aria-label="时间轴加载进度"
                  isIndeterminate={progressPct == null}
                  value={progressPct ?? undefined}
                  maxValue={100}
                  color="accent"
                  size="sm"
                >
                  <ProgressBar.Track>
                    <ProgressBar.Fill />
                  </ProgressBar.Track>
                </ProgressBar.Root>
                <span className="text-xs text-muted" data-testid="timeline-progress-text">
                  {progressPct != null ? `读取中 ${progressPct}%` : '正在读取 SD 卡时间轴…'}
                </span>
              </div>
            )}

            {load === 'error' && (
              <Alert status="danger">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>时间轴读取失败</Alert.Title>
                  <Alert.Description>{error?.message || '请稍后再试'}</Alert.Description>
                </Alert.Content>
                <Button size="sm" variant="secondary" onPress={() => setReloadSeq((n) => n + 1)}>重试</Button>
              </Alert>
            )}

            {load === 'ready' && !hasDays && !refreshing && (
              <Alert status="warning" data-testid="timeline-empty">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>SD 卡上没有录像</Alert.Title>
                  <Alert.Description>请确认摄像头已插入存储卡，并已在手机 App 开启卡录。</Alert.Description>
                </Alert.Content>
              </Alert>
            )}

            {load === 'ready' && hasDays && (
              <>
                <Slider
                    aria-label="24 小时时间轴"
                    minValue={0}
                    maxValue={DAY_SECONDS}
                    step={1}
                    value={sliderValue}
                    onChange={(v) => setDraft(Number(v) || 0)}
                    onChangeEnd={(v) => submitSlider(v)}
                    isDisabled={seekBusy}
                    className="timeline-slider"
                    data-testid="timeline-slider"
                  >
                    {/* No Slider.Fill: runs are discrete, so the track's
                        fill-edge borders must stay invisible. */}
                    <Slider.Track
                      className="timeline-track h-11"
                      style={{ borderInlineStartColor: 'transparent', borderInlineEndColor: 'transparent' }}
                    >
                      <div
                        className="timeline-segments"
                        aria-hidden="true"
                        onPointerDown={(ev) => {
                          if (ev.button !== 0 || base == null) return;
                          const rect = ev.currentTarget.getBoundingClientRect();
                          if (!rect.width) return;
                          const pct = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
                          ev.preventDefault();
                          ev.stopPropagation();
                          submitSlider(pct * DAY_SECONDS);
                        }}
                      >
                        {base != null && daySegments.map((seg) => {
                          const box = segmentBox(seg, base);
                          return box ? (
                            <span
                              key={`${seg.start}-${seg.end}-${seg.type}`}
                              className={`timeline-seg type-${seg.type}`}
                              style={box}
                            />
                          ) : null;
                        })}
                      </div>
                      {playheadPct != null && (
                        <span
                          className="timeline-playhead"
                          style={{ left: `${playheadPct}%` }}
                          aria-hidden="true"
                        />
                      )}
                      <Slider.Thumb className="timeline-thumb" />
                    </Slider.Track>
                    <Slider.Marks>
                      <Slider.Mark value={0}>0:00</Slider.Mark>
                      <Slider.Mark value={21600}>6:00</Slider.Mark>
                      <Slider.Mark value={43200}>12:00</Slider.Mark>
                      <Slider.Mark value={64800}>18:00</Slider.Mark>
                      <Slider.Mark value={86400}>24:00</Slider.Mark>
                    </Slider.Marks>
                  </Slider>

                {hint && (
                  <Alert status="warning" data-testid="timeline-hint">
                    <Alert.Indicator />
                    <Alert.Content>
                      <Alert.Title>{hint}</Alert.Title>
                      <Alert.Description>关闭回看后先播放实时画面，再打开回看。</Alert.Description>
                    </Alert.Content>
                  </Alert>
                )}

                {seekError && (
                  <Alert status="danger">
                    <Alert.Indicator />
                    <Alert.Content>
                      <Alert.Title>定位失败</Alert.Title>
                      <Alert.Description>{seekError.message}</Alert.Description>
                    </Alert.Content>
                  </Alert>
                )}

                {refreshError && (
                  <Alert status="warning" data-testid="timeline-refresh-error">
                    <Alert.Indicator />
                    <Alert.Content>
                      <Alert.Title>时间轴刷新失败</Alert.Title>
                      <Alert.Description>{refreshError.message}（正在显示上次缓存）</Alert.Description>
                    </Alert.Content>
                  </Alert>
                )}
              </>
            )}
      </div>
    </section>
  );
}
