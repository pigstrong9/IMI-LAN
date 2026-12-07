import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Chip,
  Drawer,
  Slider,
  Spinner,
  ToggleButton,
  ToggleButtonGroup,
} from '@heroui/react';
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

const LEGEND = [
  { type: 0, label: '普通' },
  { type: 1, label: '移动' },
  { type: 2, label: '告警' },
];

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
  const [load, setLoad] = useState('idle'); // idle | loading | ready | error
  const [timeline, setTimeline] = useState(null);
  const [error, setError] = useState(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [day, setDay] = useState('');
  const [speed, setSpeed] = useState(1);
  const [position, setPosition] = useState(null);
  const [draft, setDraft] = useState(null);
  const [seekBusy, setSeekBusy] = useState(false);
  const [seekError, setSeekError] = useState(null);
  const [hint, setHint] = useState('');

  // Refs keep async callbacks from depending on stale props/state.
  const nameRef = useRef(name);
  nameRef.current = name;
  const openRef = useRef(isOpen);
  openRef.current = isOpen;
  const busyRef = useRef(false);

  const isPlayback = !!position?.is_playback;

  useEffect(() => {
    onPlaybackChange?.(isPlayback);
  }, [isPlayback, onPlaybackChange]);

  // Load timeline + current position whenever the drawer opens (or the stream
  // name changes while it is open).
  useEffect(() => {
    if (!isOpen || !name) return undefined;
    let alive = true;
    setLoad('loading');
    setTimeline(null);
    setError(null);
    setSeekError(null);
    setSeekBusy(false);
    setDraft(null);
    setHint('');
    setDay('');
    setPosition(null);
    setSpeed(1);

    (async () => {
      const [tl, pos] = await Promise.allSettled([
        fetchTimeline(name),
        fetchPlaybackPos(name),
      ]);
      if (!alive) return;

      let current = null;
      if (pos.status === 'fulfilled') {
        current = pos.value || null;
        setPosition(current);
      } else if (pos.reason?.status === 409) {
        setHint(pos.reason.message);
      }

      if (tl.status === 'rejected') {
        setError(tl.reason);
        setLoad('error');
        return;
      }
      const res = tl.value || {};
      const segments = Array.isArray(res.segments) ? res.segments : [];
      const days = Array.isArray(res.days) ? res.days : [];
      setTimeline({ segments, days });
      const posDay = current?.is_playback && current?.ts ? dayOf(current.ts) : '';
      setDay(days.includes(posDay) ? posDay : (days[days.length - 1] || ''));
      setSpeed(normalizeSpeed(current?.speed));
      setLoad('ready');
    })();

    return () => { alive = false; };
  }, [isOpen, name, reloadSeq]);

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

  const handleOpenChange = (open) => {
    if (!open) onClose?.();
  };

  return (
    <Drawer.Backdrop isOpen={isOpen} onOpenChange={handleOpenChange}>
      <Drawer.Content placement="bottom">
        <Drawer.Dialog
          className="timeline-dialog h-[50dvh] max-h-[50dvh] p-4 sm:p-6"
          aria-label={`回看 ${displayName || name || ''}`}
        >
          <Drawer.Handle />
          <Drawer.CloseTrigger className="min-h-11 min-w-11" />
          <Drawer.Header>
            <Drawer.Heading className="flex items-center gap-2 pr-10">
              <span>回看</span>
              {displayName && <span className="truncate text-sm font-normal text-muted">{displayName}</span>}
            </Drawer.Heading>
          </Drawer.Header>

          <Drawer.Body className="flex flex-col gap-3">
            {load === 'loading' && (
              <div className="grid place-items-center gap-3 py-10 text-sm text-muted" data-testid="timeline-loading">
                <Spinner color="accent" />
                <span>正在读取 SD 卡时间轴…</span>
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

            {load === 'ready' && !hasDays && (
              <Alert status="warning" data-testid="timeline-empty">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>SD 卡上没有录像</Alert.Title>
                  <Alert.Description>请确认摄像头已插入存储卡，并已在米家开启卡录。</Alert.Description>
                </Alert.Content>
              </Alert>
            )}

            {load === 'ready' && hasDays && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <ToggleButtonGroup
                    selectionMode="single"
                    disallowEmptySelection
                    selectedKeys={[day]}
                    onSelectionChange={(keys) => {
                      const next = [...keys][0];
                      if (next) { setDay(String(next)); setDraft(null); }
                    }}
                    isDisabled={seekBusy}
                    className="flex-wrap"
                    aria-label="选择日期"
                  >
                    {timeline.days.map((d) => (
                      <ToggleButton key={d} id={d} className="min-h-11">
                        {formatClock(d)}
                      </ToggleButton>
                    ))}
                  </ToggleButtonGroup>
                  <Button
                    className="ms-auto min-h-11"
                    variant={isPlayback ? 'primary' : 'secondary'}
                    isDisabled={!isPlayback || seekBusy}
                    onPress={backToLive}
                    data-testid="timeline-live"
                  >
                    实时
                  </Button>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-muted">
                    <span className="font-mono tabular-nums" data-testid="timeline-clock">
                      {sliderTs != null ? formatClock(sliderTs) : '--:--:--'}
                    </span>
                    <Chip size="sm" variant="soft" color={isPlayback ? 'accent' : 'default'}>
                      {isPlayback ? '回放中' : '实时画面'}
                    </Chip>
                  </div>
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
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <span className="text-xs text-muted">倍速</span>
                  <ToggleButtonGroup
                    selectionMode="single"
                    disallowEmptySelection
                    selectedKeys={[String(speed)]}
                    onSelectionChange={changeSpeed}
                    isDisabled={seekBusy}
                    aria-label="回放倍速"
                  >
                    {SPEEDS.map((sp) => (
                      <ToggleButton key={sp} id={String(sp)} className="min-h-11 min-w-14">
                        {sp}×
                      </ToggleButton>
                    ))}
                  </ToggleButtonGroup>
                  {seekBusy && (
                    <span className="flex items-center gap-2 text-xs text-muted" data-testid="timeline-seeking">
                      <Spinner size="sm" color="accent" />
                      正在定位…
                    </span>
                  )}
                  <span className="ms-auto flex items-center gap-3 text-xs text-muted">
                    {LEGEND.map((item) => (
                      <span key={item.type} className="flex items-center gap-1.5">
                        <i className={`legend-dot type-${item.type}`} aria-hidden="true" />
                        {item.label}
                      </span>
                    ))}
                  </span>
                </div>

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
              </>
            )}
          </Drawer.Body>
        </Drawer.Dialog>
      </Drawer.Content>
    </Drawer.Backdrop>
  );
}
