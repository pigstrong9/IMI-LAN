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

// /api/streams 每 2s 轮询一次，其中 bytes_recv/bytes 这类累计计数器每帧都在变；
// 比较时把它们归一化，其余字段没变就不 dispatch，避免整个 context 消费者重渲染。
function sameStreams(a, b) {
  try {
    const norm = (v) => JSON.stringify(v, (k, x) => (k === 'bytes_recv' || k === 'bytes' ? 0 : x));
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

// ---- 首屏流列表本地缓存（stale-while-revalidate）--------------------------------
// 冷启动时 useAppEngine 首轮要等 checkEngine(≤5s) → loadConfig(≤8s) → /api/streams，
// 期间 Dashboard 一张卡片都没有（只有深色底）。缓存只为让 React 首帧就能画出上次的卡片；
// 它不是状态源：真实 /api/streams 一回来就覆盖（见 refreshInner），清空操作也会移除它。
const STREAMS_CACHE_KEY = 'imi.streams'; // 与 imi.settings / imi.meta 命名保持一致

/**
 * 读取上次成功拿到的流列表快照。缺失、JSON 损坏、形状不对（非 plain object）、
 * 空对象一律返回 null —— 调用方据此什么都不做。隐私模式/存储被禁用时静默降级。
 */
function readStreamsCache() {
  try {
    const raw = localStorage.getItem(STREAMS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // 只接受 plain object：数组 / null / 原始值都视为损坏，不能派发进 state.streams
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // 空对象没有卡片可渲染，跳过（省掉一次无意义的 dispatch / onStreams）
    if (!Object.keys(parsed).length) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 覆盖写入流列表快照；quota 超限或存储被禁用时静默忽略。 */
function writeStreamsCache(streamData) {
  try { localStorage.setItem(STREAMS_CACHE_KEY, JSON.stringify(streamData)); } catch { /* noop */ }
}

/** 清空/删除流之后移除快照，防止刷新页面时旧卡片从缓存复活。 */
function removeStreamsCache() {
  try { localStorage.removeItem(STREAMS_CACHE_KEY); } catch { /* noop */ }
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
  // 回调放 ref：父组件每次渲染传入新函数身份时不应重建整个 2s 轮询（会重置 clearEpoch）
  const onStreamsRef = useRef(onStreams);
  onStreamsRef.current = onStreams;

  useEffect(() => {
    let alive = true;
    let clearEpoch = 0;
    // 本轮是否已经有真实 /api/streams 落地过（首屏 seed 用它让路，见文件末尾的 seedTimer）
    let streamsLanded = false;
    // A clear-all/delete wipes meta synchronously; an in-flight poll that
    // fetched the stream list BEFORE the DELETEs landed must not resurrect
    // them afterwards (dispatch 'imi-streams-cleared' when wiping streams).
    const onStreamsCleared = () => {
      clearEpoch += 1;
      // 缓存里的旧流列表也要同步删掉，否则清空后刷新页面会从 localStorage 复活旧卡片
      removeStreamsCache();
    };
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
    const syncDeviceMeta = async (streamNames, force = false, isStale = () => !alive) => {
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
      if (!uid || !alive || isStale()) return null;
      try {
        const region = stateRef.current.region || 'cn';
        const res = await fetch(
          `/api/xiaomi?id=${encodeURIComponent(uid)}&region=${encodeURIComponent(region)}`,
          { cache: 'no-store', signal: timeoutSignal(15000) },
        );
        if (!res.ok || !alive || isStale()) return null;
        const data = await res.json().catch(() => null);
        if (!alive || isStale() || !Array.isArray(data?.sources)) return null;
        // Re-read meta AFTER the awaits above: rooms/cloud can take seconds and
        // a stale snapshot would roll back edits made meanwhile.
        const { changed, meta } = mergeDeviceMeta(data.sources, stateRef.current.meta, streamNames);
        const synced = syncDualLensMeta(meta);
        if (!changed && !synced.changed) return null;
        // 清空/删除（imi-streams-cleared）之后绝不把旧数据写回 localStorage / state
        if (isStale()) return null;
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
        const nextEngine = info.version || info;
        if (stateRef.current.engine !== nextEngine || !stateRef.current.engineOK) {
          dispatch({ type: 'patch', patch: { engine: nextEngine, engineOK: true } });
        }
      } catch {
        if (alive && stateRef.current.engineOK) dispatch({ type: 'patch', patch: { engineOK: false } });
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
    const syncNicknames = (streamNames, freshRooms, baseMeta = null, isStale = () => !alive) => {
      const devices = freshRooms?.devices || stateRef.current.roomData?.devices;
      const byDid = new Map();
      for (const d of Array.isArray(devices) ? devices : []) {
        const did = String(d?.did || '');
        if (did) byDid.set(did, d);
      }
      if (!byDid.size) return;
      // baseMeta 只在调用方刚算完、尚未 await 过时传入（同 tick 链路）；
      // 其余情况读取最新的 stateRef.current.meta
      const meta = { ...(baseMeta || stateRef.current.meta) };
      let changed = false;
      for (const name of streamNames) {
        const dev = byDid.get(streamDid(stateRef.current, name));
        if (!dev) continue;
        const cur = meta[name] || {};
        const next = { ...cur };
        let rowChanged = false;
        const put = (k, v) => { if (next[k] !== v) { next[k] = v; rowChanged = true; } };
        if (dev.name) {
          // Never overwrite a lens display name with the bare cloud name.
          const baseName = stripLensSuffix(dev.name);
          const wantName = cur.lens_role === 'ptz' || cur.lens_role === 'fixed'
            ? lensDisplayName(baseName, cur.lens_role)
            : dev.name;
          put('name', wantName);
          if ((cur.lens_role || cur.dual_lens) && baseName) put('base_name', baseName);
        }
        if (dev.room) put('room', dev.room);
        if (dev.model && !cur.model) put('model', dev.model);
        if (!cur.did) put('did', String(dev.did));
        // 只把真正改了字段的行写回；无变化的行不产生新对象引用，避免整批派发/回滚并发修改
        if (rowChanged) {
          meta[name] = next;
          changed = true;
        }
      }
      if (!changed || isStale()) return;
      const synced = syncDualLensMeta(meta);
      saveMeta(synced.meta);
      const patch = {};
      const curMeta = stateRef.current.meta;
      for (const [name, entry] of Object.entries(synced.meta)) {
        if (curMeta[name] !== entry) patch[name] = entry;
      }
      if (Object.keys(patch).length) dispatch({ type: 'meta', patch, persist: false });
    };

    const refreshInner = async () => {
      const epoch0 = clearEpoch;
      // 清空/删除（Dashboard 派发 imi-streams-cleared → clearEpoch++）之后，在途轮询的
      // 每一个 await 之后、每一次 saveMeta/dispatch 之前都必须用 isStale() 拦下。
      const isStale = () => !alive || epoch0 !== clearEpoch;
      // 首轮三个请求同时起飞：引擎/配置探测不再串行挡在流列表前面（原来是
      // checkEngine(≤5s) → loadConfig(≤8s) → /api/streams，首屏卡片要多等十几秒）。
      // 两个探测内部各自 try/catch，不会 reject；这里再挂一个空 catch 兜底，
      // 保证后面提前 return（streams 请求失败）时也不会出现未处理 rejection。
      const engineP = checkEngine().catch(() => {});
      const configP = loadConfig().catch(() => {});
      let data;
      try { data = await get('/api/streams').then((r) => r.json()); }
      catch { return; }
      if (isStale()) return;
      const streamData = data || {};
      if (!sameStreams(stateRef.current.streams || {}, streamData)) {
        // 只有「流列表结构真的变了」才写缓存：bytes_recv/bytes 每帧都在变，若每次轮询
        // （2s）都 stringify + setItem，WebView/老平板上的同步写会吃掉省下来的首屏收益。
        // 空列表不落 "{}"：直接移除快照，既不往 localStorage 留一条永远解析不出卡片的
        // 记录，也保证「删光相机」之后刷新不会闪回旧卡片。
        if (Object.keys(streamData).length === 0) removeStreamsCache();
        else writeStreamsCache(streamData);
        dispatch({ type: 'streams', streams: streamData });
      }
      // 真实 /api/streams 已经落地：首屏 seed 必须让路，不能拿旧缓存盖掉真实状态
      // （典型如服务端返回 `{}`＝真的没有流，此时 state 也是 `{}`，仅看 state 分辨不出）。
      streamsLanded = true;

      // (a) 先让相机列表出来：不再等云同步/房间同步（见 WC-04）
      const names = Object.keys(streamData);
      onStreamsRef.current?.(streamData);

      const doForceMeta = forceMeta.current;
      forceMeta.current = false;

      // (a2) 首轮的 engine/config 探测在这里收口：卡片已经派发出去了，用户不用再等它们。
      //      但 meta 解析前它们必须就位——syncDeviceMeta/syncNicknames 里的 streamDid 会用
      //      state.streamUrls（loadConfig 的产品）反查 DID，晚到就会丢掉云端名字。
      await Promise.all([engineP, configP]);
      if (isStale()) return;

      // (b) 房间同步（最长 25s）放到所有 meta 变换之前：
      //     这样后面「读 meta → 变换 → 写 meta」是一段无 await 的同步提交（见 WC-03）
      // Rooms refresh at most once per minute (helper caches 10min anyway).
      const now0 = Date.now();
      let freshRooms = null;
      if (now0 - lastRoomsAt.current > 60000) {
        lastRoomsAt.current = now0;
        freshRooms = await syncRooms();
        if (isStale()) return;
        if (!freshRooms) lastRoomsAt.current = now0 - 45000; // retry sooner on failure
      }

      // (c) 云合并（唯一可能长的 await），内部已带 isStale 守卫
      const mergedMeta = await syncDeviceMeta(names, doForceMeta, isStale);
      if (isStale()) return;

      // (d) 从这里到函数结束没有 await：提交前现读 stateRef.current.meta，不持有跨 await 快照
      const baseMeta = mergedMeta || stateRef.current.meta;
      // Lens identity must be rebuilt from the shared stream list: meta is
      // per-browser, streams are engine-wide.
      const reconciled = reconcileLensMeta(names, baseMeta);
      if (mergedMeta || reconciled.changed) {
        if (reconciled.meta !== baseMeta) saveMeta(reconciled.meta);
        const patch = {};
        const curMeta = stateRef.current.meta;
        for (const [name, entry] of Object.entries(reconciled.meta)) {
          if (curMeta[name] !== entry) patch[name] = entry;
        }
        if (Object.keys(patch).length) {
          dispatch({ type: 'meta', patch, persist: false });
        }
      }
      syncNicknames(names, freshRooms, reconciled.meta, isStale);
      if (isStale()) return;

      // Bitrate EMA from producer bytes_recv (same algorithm as legacy)
      const now = Date.now();
      for (const [name, info] of Object.entries(streamData)) {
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
        if (!Object.prototype.hasOwnProperty.call(streamData, k)) samples.current.delete(k);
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
    // 首帧卡片：用上次 /api/streams 的快照先渲染，真实接口返回后会按 sameStreams 正常校正。
    // 必须延到「本轮挂载 effect 全部跑完」之后再 seed：Dashboard 里 useAppEngine 的 effect
    // 注册在自己那两个挂载 effect 之前，后者的 `onStreams(streamsRef.current)` 拿的是首次
    // render 的 state.streams（初始 `{}`），同步 seed 会被它立刻覆盖成 0 张卡片（且引擎没起来
    // 时卡片就再也回不来）。setTimeout 0 排在挂载 effect 之后执行。
    // 只有「真实数据还没到」时才 seed：streamsLanded 为真或 state 已有流就跳过，避免旧缓存
    // 覆盖真实状态（服务端返回 `{}` 时 state 同样是 `{}`，所以不能只看 state）。
    const seedTimer = setTimeout(() => {
      if (!alive || streamsLanded) return;
      const cur = stateRef.current.streams;
      if (cur && Object.keys(cur).length) return;
      const cachedStreams = readStreamsCache();
      if (!cachedStreams) return;
      dispatch({ type: 'streams', streams: cachedStreams });
      onStreamsRef.current?.(cachedStreams);
    }, 0);
    return () => {
      alive = false;
      clearTimeout(seedTimer);
      clearInterval(t);
      window.removeEventListener('imi-refresh', onRefresh);
      window.removeEventListener('imi-streams-cleared', onStreamsCleared);
    };
  }, [dispatch, stateRef]);
}

/**
 * PTZ capability probe. Mirrors ptzProbe(): /ptz/spec, cached 2 min,
 * only shows the pad if the backend reports directions.
 */
const ptzSpecCache = new Map(); // key -> { at, spec }
const PTZ_SPEC_TTL_MS = 2 * 60 * 1000;

export function usePtzProbe(name, { disabled = false } = {}) {
  const { stateRef } = useApp();
  const [spec, setSpec] = useState(null);
  const seq = useRef(0);
  const user = stateRef.current.user;
  const region = stateRef.current.region || 'cn';
  useEffect(() => {
    const my = ++seq.current;
    setSpec(null);
    if (disabled || !name) return;
    const did = streamDid(stateRef.current, name);
    const q = new URLSearchParams({ name, region });
    if (did) q.set('did', did);
    if (user) q.set('id', user);
    const key = `${name}|${did}|${region}|${user || ''}`;
    const hit = ptzSpecCache.get(key);
    if (hit && Date.now() - hit.at < PTZ_SPEC_TTL_MS) { setSpec(hit.spec); return; }
    fetch('/ptz/spec?' + q.toString(), { cache: 'no-store', signal: timeoutSignal(8000) })
      .then((r) => r.json().catch(() => null))
      .then((data) => {
        if (data?.ok) {
          ptzSpecCache.set(key, { at: Date.now(), spec: data });
          if (my === seq.current) setSpec(data);
        }
      })
      .catch(() => {});
  }, [name, disabled, stateRef, user, region]);
  return disabled ? null : spec;
}
