import { useEffect, useRef, useState } from 'react';
import { useApp } from './AppContext.jsx';
import { saveMeta } from '../lib/storage.js';
import { timeoutSignal } from '../lib/utils.js';

/** Reverse-lookup a stream name's device DID from its go2rtc URL or meta. */
export function streamDid(state, name) {
  const did = state.meta[name]?.did;
  if (did) return String(did);
  const url = state.streamUrls[name];
  if (url) {
    try {
      const d = new URL(url).searchParams.get('did');
      if (d) return d;
    } catch { /* noop */ }
  }
  // Fallback: stream names are "cam_<did>" in this project.
  const fromName = /^cam_(\d+)$/.exec(String(name));
  return fromName ? fromName[1] : '';
}

function levelForRate(mbps) {
  if (mbps >= 1.5) return 5;
  if (mbps >= 1.0) return 4;
  if (mbps >= 0.6) return 3;
  if (mbps >= 0.3) return 2;
  return 1;
}

/**
 * Engine polling + stream list + cloud nickname sync + bitrate EMA.
 * Mirrors checkEngine / refreshStreamsInner / applyRoomNames / updateSignals.
 */
export function useAppEngine(onStreams) {
  const { stateRef, dispatch } = useApp();
  const samples = useRef(new Map());
  const lastRoomsAt = useRef(0);
  const forceRooms = useRef(false);

  useEffect(() => {
    let alive = true;

    // Engine identity + version
    const checkEngine = async () => {
      try {
        const res = await fetch('/api', { cache: 'no-store' });
        if (!res.ok) throw new Error('engine down');
        const info = await res.json();
        if (!alive) return;
        dispatch({ type: 'patch', patch: { engine: info.version || info, engineOK: true } });
      } catch {
        if (alive) dispatch({ type: 'patch', patch: { engineOK: false } });
      }
    };

    // Stream config text -> DID map (for nickname lookup + quality mapping)
    const loadConfig = async () => {
      try {
        const text = await fetch('/api/config', { cache: 'no-store' }).then((r) => r.text());
        const urls = {};
        let inStreams = false, current = '';
        for (const line of String(text).split(/\r?\n/)) {
          if (/^streams:\s*$/.test(line)) { inStreams = true; continue; }
          if (!inStreams) continue;
          if (/^\S/.test(line)) break;
          const nm = line.match(/^\s+([^:\s]+):\s*$/);
          if (nm) { current = nm[1]; continue; }
          const url = line.match(/^\s*-\s*(\S+)/);
          if (url && current) { urls[current] = url[1]; current = ''; }
        }
        if (alive) dispatch({ type: 'streamUrls', urls });
      } catch { /* engine may not expose config */ }
    };

    // Pull room/nickname data from the QR helper (legacy syncRooms).
    // Runs on every refresh but the helper caches cloud data for 10 min,
    // so this is cheap. Populates state.roomData + localStorage imi.rooms.
    const syncRooms = async () => {
      try {
        const params = new URLSearchParams({ region: stateRef.current.region || 'cn' });
        const user = stateRef.current.user;
        if (user) params.set('id', user);
        const force = forceRooms.current;
        forceRooms.current = false;
        if (force) params.set('force', '1');
        const res = await fetch(`http://127.0.0.1:19841/rooms?${params}`, { cache: 'no-store', signal: timeoutSignal(25000) });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok || !Array.isArray(data.devices)) return null;
        if (!alive) return null;
        try {
          localStorage.setItem('imi.rooms', JSON.stringify(data));
          localStorage.setItem('imi.roomsAt', String(Date.now()));
        } catch { /* storage may be disabled */ }
        dispatch({ type: 'patch', patch: { roomData: data } });
        return data;
      } catch { return null; /* helper not running — keep cached roomData */ }
    };

    // Cloud room data -> local nicknames. Mirrors legacy applyRoomNames but
    // also CREATES meta entries for streams not yet in meta (the legacy app
    // created them at add-camera time; this migration has no such step).
    const syncNicknames = (streamNames, freshRooms) => {
      const devices = freshRooms?.devices || stateRef.current.roomData?.devices;
      const byDid = new Map();
      for (const d of Array.isArray(devices) ? devices : []) {
        const did = String(d?.did || '');
        if (did) byDid.set(did, d);
      }
      if (!byDid.size) return;
      const meta = { ...stateRef.current.meta };
      let changed = false;
      for (const name of streamNames) {
        const dev = byDid.get(streamDid(stateRef.current, name));
        if (!dev) continue;
        const cur = meta[name] || {};
        const next = { ...cur };
        if (dev.name && cur.name !== dev.name) { next.name = dev.name; changed = true; }
        if (dev.room && cur.room !== dev.room) { next.room = dev.room; changed = true; }
        if (dev.model && !cur.model) { next.model = dev.model; changed = true; }
        if (!cur.did) { next.did = String(dev.did); changed = true; }
        meta[name] = next;
      }
      if (changed) { saveMeta(meta); dispatch({ type: 'meta', patch: meta, persist: false }); }
    };

    const refreshInner = async () => {
      await checkEngine();
      await loadConfig();
      let data;
      try { data = await fetch('/api/streams', { cache: 'no-store' }).then((r) => r.json()); }
      catch { return; }
      if (!alive) return;
      dispatch({ type: 'streams', streams: data || {} });

      // Rooms refresh at most once per minute (helper caches 10min anyway).
      const now0 = Date.now();
      let freshRooms = null;
      if (now0 - lastRoomsAt.current > 60000) {
        lastRoomsAt.current = now0;
        freshRooms = await syncRooms();
      }
      const names = Object.keys(data || {});
      syncNicknames(names, freshRooms);
      onStreams?.(data || {});

      // Bitrate EMA from producer bytes_recv (same algorithm as legacy)
      const now = Date.now();
      for (const [name, info] of Object.entries(data || {})) {
        const producer = (info.producers || [])[0];
        let bytes = producer?.bytes_recv;
        if (typeof bytes !== 'number' && Array.isArray(producer?.receivers)) {
          bytes = producer.receivers.reduce((sum, r) => sum + (r.bytes || 0), 0);
        }
        if (typeof bytes !== 'number' || !producer?.protocol) { samples.current.delete(name); continue; }
        const prev = samples.current.get(name);
        if (!prev) { samples.current.set(name, { bytes, at: now, ema: 0 }); continue; }
        let rate = 0;
        if (bytes >= prev.bytes && now > prev.at) rate = (bytes - prev.bytes) * 8 / ((now - prev.at) / 1000) / 1e6;
        const ema = prev.ema ? prev.ema * 0.6 + rate * 0.4 : rate;
        samples.current.set(name, { bytes, at: now, ema });
        window.dispatchEvent(new CustomEvent('imi-signal', { detail: { name, level: levelForRate(ema), rate: ema } }));
      }
    };

    // Never overlap two polls: /rooms can take up to 25s on a cold helper.
    let running = false;
    const refresh = async () => {
      if (running) return;
      running = true;
      try { await refreshInner(); } finally { running = false; }
    };
    const onRefresh = (ev) => {
      lastRoomsAt.current = 0;
      if (ev?.detail?.force) forceRooms.current = true;
      refresh();
    };
    window.addEventListener('imi-refresh', onRefresh);
    refresh();
    const t = setInterval(refresh, 2000);
    return () => {
      alive = false;
      clearInterval(t);
      window.removeEventListener('imi-refresh', onRefresh);
    };
  }, [dispatch, stateRef, onStreams]);
}

/**
 * PTZ capability probe. Mirrors ptzProbe(): /ptz/spec, cached 2 min,
 * only shows the pad if the backend reports directions.
 */
export function usePtzProbe(name) {
  const { stateRef } = useApp();
  const [spec, setSpec] = useState(null);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    setSpec(null);
    if (!name) return;
    const q = new URLSearchParams({ name, region: stateRef.current.region || 'cn' });
    fetch('/ptz/spec?' + q.toString(), { cache: 'no-store' })
      .then((r) => r.json().catch(() => null))
      .then((data) => { if (my === seq.current && data?.ok) setSpec(data); })
      .catch(() => {});
  }, [name, stateRef]);
  return spec;
}
