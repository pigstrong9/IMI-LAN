import { useEffect, useRef, useState } from 'react';
import { useApp } from './AppContext.jsx';
import { QR_ORIGIN, wakeHelper } from '../lib/platform.js';
import { mergeDeviceMeta } from '../lib/devices.js';
import { stripLensSuffix, lensDisplayName, syncDualLensMeta, reconcileLensMeta } from '../lib/dualLens.js';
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
  const lastMetaSyncAt = useRef(0);
  const forceRooms = useRef(false);
  const forceMeta = useRef(false);
  const pendingForce = useRef(false);

  useEffect(() => {
    let alive = true;
    let clearEpoch = 0;
    // A clear-all/delete wipes meta synchronously; an in-flight poll that
    // fetched the stream list BEFORE the DELETEs landed must not resurrect
    // them afterwards (dispatch 'imi-streams-cleared' when wiping streams).
    const onStreamsCleared = () => { clearEpoch += 1; };
    window.addEventListener('imi-streams-cleared', onStreamsCleared);
    // Every engine fetch carries a timeout: a hung request must never hold the
    // `running` mutex below forever, or all 2s polling silently dies.
    const get = (url, ms = 8000) => fetch(url, { cache: 'no-store', signal: timeoutSignal(ms) });

    // Restore account ID from go2rtc when localStorage was cleared (legacy restoreUser).
    const restoreUser = async () => {
      if (stateRef.current.user) return stateRef.current.user;
      try {
        const res = await get('/api/xiaomi');
        if (!res.ok) return '';
        const users = await res.json().catch(() => []);
        if (!alive || !Array.isArray(users) || !users.length) return '';
        const uid = String(users[0]);
        try { localStorage.setItem('imi.user', uid); } catch { /* noop */ }
        dispatch({ type: 'patch', patch: { user: uid } });
        return uid;
      } catch {
        return '';
      }
    };

    // Sync device names/IP/model from go2rtc /api/xiaomi (legacy syncDeviceMeta).
    // Returns the meta it computed so callers can chain further pure transforms
    // (reconcileLensMeta) without reading a stateRef that React has not
    // re-rendered yet — reading it here would hand back the PRE-merge table and
    // silently discard the cloud names we just fetched.
    const syncDeviceMeta = async (streamNames, force = false) => {
      if (!streamNames.length) return null;
      // Judge "already synced" on real cloud identity, not on a display name:
      // reconcileLensMeta synthesises `cam_x · 云台` when the cloud name is
      // unknown, and treating that as "synced" would disable the 30s retry for
      // good — a user who logs in later would never get names/did back.
      const missingName = streamNames.some((n) => {
        const m = stateRef.current.meta[n];
        return !m?.name || !m?.did;
      });
      const now = Date.now();
      if (!force && !missingName) return null;
      if (!force && now - lastMetaSyncAt.current < 30000) return null;
      lastMetaSyncAt.current = now;
      const uid = await restoreUser();
      if (!uid || !alive) return null;
      try {
        const region = stateRef.current.region || 'cn';
        const res = await fetch(
          `/api/xiaomi?id=${encodeURIComponent(uid)}&region=${encodeURIComponent(region)}`,
          { cache: 'no-store', signal: timeoutSignal(15000) },
        );
        if (!res.ok || !alive) return null;
        const data = await res.json().catch(() => null);
        if (!alive || !Array.isArray(data?.sources)) return null;
        // Re-read meta AFTER the awaits above: rooms/cloud can take seconds and
        // a stale snapshot would roll back edits made meanwhile.
        const { changed, meta } = mergeDeviceMeta(data.sources, stateRef.current.meta, streamNames);
        const synced = syncDualLensMeta(meta);
        if (!changed && !synced.changed) return null;
        // Persist here; the incremental dispatch is the caller's job so the two
        // transforms can be coalesced into one patch.
        saveMeta(synced.meta);
        return synced.meta;
      } catch { return null; }
    };

    // Engine identity + version
    const checkEngine = async () => {
      try {
        const res = await get('/api', 5000);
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
        const text = await get('/api/config').then((r) => r.text());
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
      const force = forceRooms.current;
      forceRooms.current = false;
      if (stateRef.current.pageHidden && !force) return null;
      try {
        await wakeHelper();
        const params = new URLSearchParams({ region: stateRef.current.region || 'cn' });
        const user = stateRef.current.user;
        if (user) params.set('id', user);
        if (force) params.set('force', '1');
        const res = await fetch(`${QR_ORIGIN}/rooms?${params}`, { cache: 'no-store', signal: timeoutSignal(25000) });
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
    // `baseMeta` lets the caller pass the table produced by the transforms above
    // in this same tick (stateRef is only refreshed on render).
    const syncNicknames = (streamNames, freshRooms, baseMeta = null) => {
      const devices = freshRooms?.devices || stateRef.current.roomData?.devices;
      const byDid = new Map();
      for (const d of Array.isArray(devices) ? devices : []) {
        const did = String(d?.did || '');
        if (did) byDid.set(did, d);
      }
      if (!byDid.size) return;
      const meta = { ...(baseMeta || stateRef.current.meta) };
      let changed = false;
      for (const name of streamNames) {
        const dev = byDid.get(streamDid(stateRef.current, name));
        if (!dev) continue;
        const cur = meta[name] || {};
        const next = { ...cur };
        if (dev.name) {
          // Never overwrite a lens display name with the bare cloud name.
          const baseName = stripLensSuffix(dev.name);
          const wantName = cur.lens_role === 'ptz' || cur.lens_role === 'fixed'
            ? lensDisplayName(baseName, cur.lens_role)
            : dev.name;
          if (cur.name !== wantName) { next.name = wantName; changed = true; }
          if ((cur.lens_role || cur.dual_lens) && baseName && cur.base_name !== baseName) {
            next.base_name = baseName;
            changed = true;
          }
        }
        if (dev.room && cur.room !== dev.room) { next.room = dev.room; changed = true; }
        if (dev.model && !cur.model) { next.model = dev.model; changed = true; }
        if (!cur.did) { next.did = String(dev.did); changed = true; }
        meta[name] = next;
      }
      if (changed) {
        const synced = syncDualLensMeta(meta);
        saveMeta(synced.meta);
        const patch = {};
        for (const [name, entry] of Object.entries(synced.meta)) {
          if (stateRef.current.meta[name] !== entry) patch[name] = entry;
        }
        if (Object.keys(patch).length) {
          dispatch({ type: 'meta', patch, persist: false });
        }
      }
    };

    const refreshInner = async () => {
      const epoch0 = clearEpoch;
      await checkEngine();
      await loadConfig();
      let data;
      try { data = await get('/api/streams').then((r) => r.json()); }
      catch { return; }
      if (!alive || epoch0 !== clearEpoch) return;
      dispatch({ type: 'streams', streams: data || {} });

      const names = Object.keys(data || {});
      const doForceMeta = forceMeta.current;
      forceMeta.current = false;
      // Chain the two pure transforms on the value syncDeviceMeta just computed.
      // Reading stateRef.current here would hand back the pre-merge table: the
      // dispatch above has not been rendered yet within this same async tick.
      const mergedMeta = await syncDeviceMeta(names, doForceMeta);
      const baseMeta = mergedMeta || stateRef.current.meta;

      // Lens identity must be rebuilt from the shared stream list: meta is
      // per-browser, streams are engine-wide. Without this a second client
      // offers "启用第 2 镜头" for a lens that is already live and deletes it.
      const reconciled = reconcileLensMeta(names, baseMeta);
      const finalMeta = reconciled.meta;

      // Dispatch whenever EITHER transform produced something - not only when
      // reconcile did. reconcile is a no-op on single-lens installs, so gating
      // the dispatch on it left cloud renames in localStorage but out of React
      // state: a manual re-import silently did nothing until a page reload.
      if (mergedMeta || reconciled.changed) {
        if (reconciled.meta !== baseMeta) saveMeta(finalMeta);
        // Incremental patch keyed against the CURRENT store value, so rows this
        // pass did not touch (e.g. a concurrent edit) are not reverted.
        const patch = {};
        const curMeta = stateRef.current.meta;
        for (const [name, entry] of Object.entries(finalMeta)) {
          if (curMeta[name] !== entry) patch[name] = entry;
        }
        if (Object.keys(patch).length) {
          dispatch({ type: 'meta', patch, persist: false });
        }
      }

      // Rooms refresh at most once per minute (helper caches 10min anyway).
      const now0 = Date.now();
      let freshRooms = null;
      if (now0 - lastRoomsAt.current > 60000) {
        lastRoomsAt.current = now0;
        freshRooms = await syncRooms();
        if (!freshRooms) lastRoomsAt.current = now0 - 45000; // retry sooner on failure
      }
      syncNicknames(names, freshRooms, reconciled.meta);
      if (!alive || epoch0 !== clearEpoch) return;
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
      // Drop bitrate samples for streams that no longer exist, so repeated
      // add/remove cycles don't grow the map without bound.
      for (const k of samples.current.keys()) {
        if (!Object.prototype.hasOwnProperty.call(data || {}, k)) samples.current.delete(k);
      }
    };

    // Never overlap two polls: /rooms can take up to 25s on a cold helper.
    // Queue a follow-up run if a manual force-refresh arrives mid-poll.
    let running = false;
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        await refreshInner();
      } finally {
        running = false;
        if (alive && pendingForce.current) {
          pendingForce.current = false;
          refresh();
        }
      }
    };
    const onRefresh = (ev) => {
      lastRoomsAt.current = 0;
      lastMetaSyncAt.current = 0;
      if (ev?.detail?.force) {
        forceRooms.current = true;
        forceMeta.current = true;
      }
      if (running) {
        pendingForce.current = true;
      } else {
        refresh();
      }
    };
    window.addEventListener('imi-refresh', onRefresh);
    refresh();
    const t = setInterval(refresh, 2000);
    return () => {
      alive = false;
      clearInterval(t);
      window.removeEventListener('imi-refresh', onRefresh);
      window.removeEventListener('imi-streams-cleared', onStreamsCleared);
    };
  }, [dispatch, stateRef, onStreams]);
}

/**
 * PTZ capability probe. Mirrors ptzProbe(): /ptz/spec, cached 2 min,
 * only shows the pad if the backend reports directions.
 */
export function usePtzProbe(name, { disabled = false } = {}) {
  const { stateRef } = useApp();
  const [spec, setSpec] = useState(null);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    setSpec(null);
    if (disabled || !name) return;
    const q = new URLSearchParams({ name, region: stateRef.current.region || 'cn' });
    const did = streamDid(stateRef.current, name);
    if (did) q.set('did', did);
    if (stateRef.current.user) q.set('id', stateRef.current.user);
    fetch('/ptz/spec?' + q.toString(), { cache: 'no-store' })
      .then((r) => r.json().catch(() => null))
      .then((data) => { if (my === seq.current && data?.ok) setSpec(data); })
      .catch(() => {});
  }, [name, disabled, stateRef]);
  return disabled ? null : spec;
}
