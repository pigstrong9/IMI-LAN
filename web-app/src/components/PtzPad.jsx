import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../state/AppContext.jsx';
import { streamDid } from '../state/useAppEngine.js';
import { haptic, timeoutSignal } from '../lib/utils.js';

// Ported verbatim from web/app.js PTZ constants.
const PTZ_HOLD_MAX = 15000;
const PTZ_REPEAT_MS = 700;
const PTZ_STEP_DELAY = { 1: 0, 2: 170, 3: 380 };

const ALL_DIRS = [
  { key: 'left_up', label: '左上', rot: -45 },
  { key: 'up', label: '上', rot: 0 },
  { key: 'right_up', label: '右上', rot: 45 },
  { key: 'left', label: '左', rot: -90 },
  null, // hub
  { key: 'right', label: '右', rot: 90 },
  { key: 'left_down', label: '左下', rot: -135 },
  { key: 'down', label: '下', rot: 180 },
  { key: 'right_down', label: '右下', rot: 135 },
];

function flipDir(dir, flip) {
  if (!flip || flip === 'none' || !dir) return dir;
  let h = '', v = '';
  String(dir).split('_').forEach((part) => {
    if (part === 'up' || part === 'down') v = part;
    else if (part === 'left' || part === 'right') h = part;
  });
  if (flip.includes('h')) h = h === 'left' ? 'right' : h === 'right' ? 'left' : h;
  if (flip.includes('v')) v = v === 'up' ? 'down' : v === 'down' ? 'up' : v;
  if (v && h) return h + '_' + v;
  return v || h || dir;
}

/**
 * PTZ pad with press-and-hold semantics. The legacy protocol treats a move
 * command as "keep turning", so releasing MUST send a stop — delayed by the
 * configured step length, with a 15s hard cap and immediate stop on blur.
 */
export default function PtzPad({ cameraName, spec, onCollapse }) {
  const { state, stateRef, toast } = useApp();
  const dirInfo = spec?.spec || {};
  const supported = Array.isArray(dirInfo.dirs) ? dirInfo.dirs : [];
  const channel = dirInfo.channel || '';
  // Unsupported directions keep their grid cell empty; only the centre is a hub.
  const slots = ALL_DIRS.map((d, i) => {
    if (i === 4) return { kind: 'hub', key: 'hub' };
    if (!d || !supported.includes(d.key)) return { kind: 'empty', key: `empty-${i}` };
    return { kind: 'dir', key: d.key, dir: d };
  });
  const timers = useRef({ press: 0, repeat: 0, hold: 0, stop: 0 });
  const movingRef = useRef(false);
  const movePromiseRef = useRef(Promise.resolve());
  const activeRef = useRef(null);
  const inFlightRef = useRef(0);
  const mountedRef = useRef(true);
  const [active, setActive] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const stepMs = () => PTZ_STEP_DELAY[Math.round(Number(state.settings.ptzStep) || 1)] ?? 0;

  const sendStop = useCallback(() => {
    if (!cameraName || channel !== 'miss') return Promise.resolve();
    const send = () => {
      const s = stateRef.current;
      const q = new URLSearchParams({
        name: cameraName, move: 'stop', region: s.region || 'cn',
      });
      const did = streamDid(s, cameraName);
      if (did) q.set('did', did);
      if (s.user) q.set('id', s.user);
      // Bounded: a hung move must never queue a stop forever (motor safety).
      return fetch('/ptz?' + q.toString(), { cache: 'no-store', keepalive: true, signal: timeoutSignal(4000) }).catch(() => {});
    };
    const prev = movePromiseRef.current || Promise.resolve();
    movePromiseRef.current = null;
    return prev.then(send, send);
  }, [cameraName, channel, stateRef]);

  const clearTimers = useCallback(() => {
    clearTimeout(timers.current.press);
    clearInterval(timers.current.repeat);
    clearTimeout(timers.current.hold);
    timers.current.press = timers.current.repeat = timers.current.hold = 0;
  }, []);

  // Immediate stop — used on collapse, unmount, visibility change and switching.
  const stopNow = useCallback(() => {
    const owed = !!timers.current.stop || movingRef.current;
    clearTimeout(timers.current.stop);
    timers.current.stop = 0;
    clearTimers();
    movingRef.current = false;
    activeRef.current = null;
    setActive('');
    if (owed) sendStop();
  }, [clearTimers, sendStop]);

  useEffect(() => () => stopNow(), [stopNow]);
  useEffect(() => {
    const onVis = () => { if (document.hidden) stopNow(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [stopNow]);

  const lastErrorAt = useRef(0);

  const sendMove = (dir) => {
    if (!cameraName) return;
    const s = stateRef.current;
    const real = flipDir(dir, s.settings.ptzFlip);
    const q = new URLSearchParams({
      name: cameraName, move: real, region: s.region || 'cn',
    });
    const did = streamDid(s, cameraName);
    if (did) q.set('did', did);
    if (s.user) q.set('id', s.user);
    inFlightRef.current += 1;
    setBusy(true);
    const task = fetch('/ptz?' + q.toString(), { cache: 'no-store', signal: timeoutSignal(8000) })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      })
      .catch((e) => {
        // Long-press fires repeatedly; only surface one error per 4s.
        const now = Date.now();
        if (!lastErrorAt.current || now - lastErrorAt.current > 4000) {
          lastErrorAt.current = now;
          toast('云台指令失败：' + (e.message || '请重试'), true);
        }
      })
      .finally(() => {
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
        if (mountedRef.current && inFlightRef.current === 0) setBusy(false);
      });
    movePromiseRef.current = task;
  };

  const release = (immediate = false) => {
    const had = movingRef.current;
    clearTimers();
    activeRef.current = null;
    setActive('');
    movingRef.current = false;
    if (!had) return;
    clearTimeout(timers.current.stop);
    const delay = immediate ? 0 : stepMs();
    if (delay <= 0) sendStop();
    else timers.current.stop = setTimeout(() => {
      timers.current.stop = 0;
      sendStop();
    }, delay);
  };

  const begin = (dir, pointerId, btn) => {
    // A stop scheduled by the previous release may still be pending (release()
    // clears activeRef first, so a conditional check would miss that window);
    // the new move command supersedes it — legacy ptzBind cleared this
    // unconditionally, otherwise rapid re-taps got cut short by the stale stop.
    if (timers.current.stop) { clearTimeout(timers.current.stop); timers.current.stop = 0; }
    clearTimers();
    activeRef.current = dir;
    setActive(dir);
    movingRef.current = true;
    haptic(8);
    try { btn.setPointerCapture?.(pointerId); } catch { /* noop */ }
    sendMove(dir);

    // Hold to keep turning: first repeat after 700ms (a tap stays one step).
    timers.current.press = setTimeout(() => {
      sendMove(dir);
      timers.current.repeat = setInterval(() => sendMove(dir), PTZ_REPEAT_MS);
    }, PTZ_REPEAT_MS);
    // Hard cap: a lost pointerup must not spin the motor forever.
    timers.current.hold = setTimeout(() => release(true), PTZ_HOLD_MAX);
  };

  return (
    <div className={`ptz-pad${busy ? ' busy' : ''}`} role="group" aria-label="云台方向键"
      onContextMenu={(e) => e.preventDefault()}
    >
      {slots.map((slot) => {
        if (slot.kind === 'empty') return <span key={slot.key} className="ptz-empty" aria-hidden="true" />;
        if (slot.kind === 'hub') {
          return (
            <button key="hub" type="button" className="ptz-hub" aria-label="收起云台方向盘"
              onClick={() => { stopNow(); onCollapse?.(); }}>
              <i />
            </button>
          );
        }
        const d = slot.dir;
        return (
          <button
            key={d.key}
            type="button"
            className={`ptz-btn${active === d.key ? ' on' : ''}`}
            aria-label={d.label}
            onPointerDown={(e) => {
              if (e.button > 0) return;
              e.preventDefault();
              begin(d.key, e.pointerId, e.currentTarget);
            }}
            onPointerUp={() => release(false)}
            onPointerCancel={() => release(false)}
            onPointerLeave={() => release(false)}
            onLostPointerCapture={() => release(false)}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"
              style={{ transform: `rotate(${d.rot}deg)` }}>
              <path d="M12 4l6 9H6z" />
            </svg>
          </button>
        );
      })}
    </div>
  );
}
