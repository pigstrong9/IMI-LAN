import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AppHeader from './AppHeader.jsx';
import RoomSidebar from './RoomSidebar.jsx';
import CameraGrid from './CameraGrid.jsx';
import StatusBar from './StatusBar.jsx';
import Viewer from './Viewer.jsx';
import AudioBridge from './AudioBridge.jsx';
import SettingsDrawer from './SettingsDrawer.jsx';
import RecordingDrawer from './RecordingDrawer.jsx';
import { fetchRecordingStatus, recordingSupport } from '../lib/recording.js';
import { AddCameraModal, ConfirmDialog, SortModal } from './Modals.jsx';
import { useApp } from '../state/AppContext.jsx';
import { useAppEngine } from '../state/useAppEngine.js';
import { useAppFeatures, useSwipeSwitch, useWallMode, usePhoneLayout } from '../state/useAppFeatures.js';
import { useTvNav } from '../state/useTvNav.js';
import { IS_TV, IMI_WIN } from '../lib/platform.js';
import { applyQuality, tierFor, withSubtype } from '../lib/quality.js';
import { putStream, deleteStream, streamSources, transcodeOn } from '../lib/transcode.js';
import {
  isKnownDualLensModel, secondaryStreamName, withChannel, stripLensSuffix, lensDisplayName, LENS_ROLE,
  isFixedLensStreamName, primaryStreamNameOf,
} from '../lib/dualLens.js';
import { checkUpdate, mirrorUrl, openExternal, RELEASES_PAGE } from '../lib/update.js';
import { HAS_NATIVE_UPDATE, nativeStatus } from '../lib/nativeUpdate.js';
import { LAYOUT_LABELS, layoutSpec, pickVisibleCameras } from '../lib/layout.js';
import { cameraOnline, groupCameras, roomLabel } from '../lib/rooms.js';
import { hasAddableDevice, mergeDeviceMeta } from '../lib/devices.js';
import { clearStills, forgetStills } from '../lib/stills.js';
import { saveMeta } from '../lib/storage.js';
import { isBatteryModel } from '../lib/utils.js';
import { gatewayCapability } from '../lib/api.js';
import { putServerCameraOrder } from '../lib/preferences.js';

const SCENES = ['living', 'bed', 'door', 'yard'];

function streamMeta(producer, saved) {
  const url = producer?.url || '';
  let did = '', model = '', ip = '';
  try {
    const u = new URL(url);
    did = u.searchParams.get('did') || '';
    model = u.searchParams.get('model') || '';
    ip = u.hostname || '';
  } catch { /* malformed producer url */ }
  if (!ip) {
    const m = url.match(/@([^/?]+)/);
    if (m) ip = m[1];
  }
  return {
    did: saved?.did || did,
    model: saved?.model || model,
    ip: saved?.ip || ip,
    mac: saved?.mac || '',
    src: saved?.src || url,
  };
}

/** First unmasked xiaomi source for a stream (masked API urls must not be PUT back). */
function streamSource(cur, name) {
  const candidates = [
    cur.streamUrls?.[name],
    cur.meta?.[name]?.src,
    ...(cur.streams?.[name]?.producers || []).map((p) => p?.url),
  ];
  for (const src of candidates) {
    if (typeof src === 'string' && src.startsWith('xiaomi:') && !src.includes('***')) return src;
  }
  return '';
}

/** Full-resolution transcode when a single camera fills the stage or the fullscreen viewer is open. */
function transcodeFullFor(name, layout, viewerOpen, viewerCam) {
  return viewerOpen ? name === viewerCam : layout === '1x1';
}

export default function Dashboard() {
  const { toast, state, stateRef, dispatch } = useApp();
  // 网关模式下把摄像头顺序同步到服务端；本地写入先完成，失败时只提示不回滚。
  const syncCameraOrder = useCallback((names) => {
    if (!gatewayCapability('preferences')) return;
    putServerCameraOrder(names).catch((err) => {
      const reason = err && err.message ? `：${err.message}` : '';
      toast(`已存本机，但同步到服务端失败${reason}`, true);
    });
  }, [toast]);
  const [cameras, setCameras] = useState([]);
  const [liveStates, setLiveStates] = useState({});
  const [viewerIndex, setViewerIndex] = useState(null);
  const [viewerCam, setViewerCam] = useState('');
  const [viewerPtz, setViewerPtz] = useState(false);
  const [viewerChromeHidden, setViewerChromeHidden] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showRecording, setShowRecording] = useState(false);
  const [recordingNames, setRecordingNames] = useState(() => new Set());
  const recSupport = recordingSupport();
  const recSupported = !!recSupport;
  useEffect(() => {
    if (!recSupported) {
      setRecordingNames((prev) => (prev.size ? new Set() : prev));
      return undefined;
    }
    let off = false;
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const support = recordingSupport();
      if (!support) return;
      fetchRecordingStatus(support)
        .then((st) => {
          if (off) return;
          const names = new Set((st.cameras || [])
            .filter((c) => c.state === 'recording')
            .map((c) => c.name));
          setRecordingNames(names);
        })
        .catch(() => {});
    };
    tick();
    const timer = setInterval(tick, 15000);
    return () => { off = true; clearInterval(timer); };
  }, [recSupported]);

  const [addModal, setAddModal] = useState(null); // null | { step: 'login' } | { step: 'picker', sources }
  const addModalRef = useRef(null);
  addModalRef.current = addModal;
  // 自动弹扫码每次页面生命周期只做一次：多摄像头会接连报 E-203，
  // 用户关掉后也不该被反复打断；卡片上的「重新扫码」按钮仍可随时手动进入。
  const authPromptedRef = useRef(false);
  const [showSort, setShowSort] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [confirmAction, setConfirmAction] = useState(null);
  const [updateInfo, setUpdateInfo] = useState(null);
  const stageBodyRef = useRef(null);
  const prevRowsRef = useRef(new Map());
  const viewerStateRef = useRef({ open: false, name: '' });
  viewerStateRef.current = { open: viewerIndex !== null, name: viewerCam };
  const transcodeCapsRef = useRef({}); // stream name -> full-resolution transcode active
  const transcodeSyncRef = useRef(0);

  const onStreams = useCallback((data) => {
    const names = Object.keys(data || {});
    const order = state.settings.cameraOrder || [];
    names.sort((a, b) => (order.indexOf(a) < 0 ? 999 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 999 : order.indexOf(b)));
    const hideBattery = state.settings.hideBattery !== false;
    const rows = names
      .map((name) => ({ name, ...streamMeta(data[name]?.producers?.[0], stateRef.current.meta[name]) }))
      // Hide doorbells / battery devices like the legacy cameraList() filter.
      .filter((row) => !hideBattery || !isBatteryModel(row.model));
    const prev = prevRowsRef.current;
    const next = new Map();
    setCameras(rows.map((row, i) => {
      const merged = { ...row, variant: SCENES[i % SCENES.length], online: true };
      // Reuse the previous row object when nothing visible changed, so the 2s
      // poll doesn't invalidate memoized cards for no reason.
      const old = prev.get(row.name);
      const value = old && old.did === merged.did && old.model === merged.model
        && old.ip === merged.ip && old.mac === merged.mac && old.src === merged.src
        && old.variant === merged.variant
        ? old
        : merged;
      next.set(row.name, value);
      return value;
    }));
    prevRowsRef.current = next;
  }, [state.settings.cameraOrder, state.settings.hideBattery]);
  useAppEngine(onStreams);

  // onStreams 只在 2s 轮询回调里跑；排序/隐藏电池变化后要立即重排一次，
  // 否则用户点完「完成」最多要等 2s 才看到顺序变化（verify 的排序断言只等 700ms）。
  const streamsRef = useRef(null);
  streamsRef.current = state.streams;
  useEffect(() => {
    if (streamsRef.current) onStreams(streamsRef.current);
    // 仅在排序相关设置变化时重排；streams 自身变化由轮询驱动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.settings.cameraOrder, state.settings.hideBattery]);

  // Background sleep/wake: stop all players after 2min hidden, resume on return.
  const onBgSleep = useCallback(() => {
    if (state.settings.bgSleep === false) return;
    window.dispatchEvent(new CustomEvent('imi-bg', { detail: { sleeping: true } }));
  }, [state.settings.bgSleep]);
  const onBgWake = useCallback(() => {
    window.dispatchEvent(new CustomEvent('imi-bg', { detail: { sleeping: false } }));
  }, []);
  useAppFeatures({ onBgSleep, onBgWake });

  // Sleeping disposes every player; on wake they remount and autoplay policy
  // auto-mutes them, while the in-memory audio source would still claim sound
  // is on. Reset to the default silent state so UI and audio stay consistent.
  useEffect(() => {
    const onBg = (ev) => { if (ev.detail?.sleeping) dispatch({ type: 'audio', name: null }); };
    window.addEventListener('imi-bg', onBg);
    return () => window.removeEventListener('imi-bg', onBg);
  }, [dispatch]);

  // Auth expiry can only be recovered by scanning a new QR code. CameraCard
  // reports E-203 here; open the login modal once, unless the user is already
  // in an add/relogin flow. The in-card 「重新扫码」 button uses the second
  // event so an explicit click is never swallowed by the dedupe guard.
  useEffect(() => {
    const onExpired = () => {
      if (authPromptedRef.current || addModalRef.current) return;
      authPromptedRef.current = true;
      setShowSettings(false);
      setAddModal({ step: 'login' });
      toast('登录凭据已失效，请重新扫码', true);
    };
    const onRelogin = () => {
      setShowSettings(false);
      setAddModal({ step: 'login' });
    };
    window.addEventListener('imi-auth-expired', onExpired);
    window.addEventListener('imi-relogin', onRelogin);
    return () => {
      window.removeEventListener('imi-auth-expired', onExpired);
      window.removeEventListener('imi-relogin', onRelogin);
    };
  }, [toast]);
  useTvNav();

  // TV: put the D-pad somewhere useful once the first cards exist.
  useEffect(() => {
    if (!IS_TV) return undefined;
    const timer = setTimeout(() => {
      if (document.querySelector('.modal-backdrop, .viewer')) return;
      if (document.activeElement && document.activeElement !== document.body) return;
      const el = document.querySelector('.camera-card .card-media')
        || document.querySelector('.app-header button, .app-header [role="button"]');
      el?.focus?.();
    }, 250);
    return () => clearTimeout(timer);
  }, [cameras.length]);

  // Silent update check: only feeds the red dot on 设置 (no auto-popup banner).
  useEffect(() => {
    const onUpdate = (e) => setUpdateInfo(e.detail);
    window.addEventListener('imi-update', onUpdate);
    return () => window.removeEventListener('imi-update', onUpdate);
  }, []);

  // Android: the native updater checks quietly on launch; pull its result for
  // the settings dot and refresh whenever the native state changes.
  useEffect(() => {
    if (!HAS_NATIVE_UPDATE) return undefined;
    const pull = () => {
      const st = nativeStatus();
      if (!st) return;
      if (st.state === 'available') {
        setUpdateInfo({
          available: true,
          tag: st.tag || `v${st.version}`,
          current: st.current || '',
          url: RELEASES_PAGE,
        });
      } else if (st.state === 'uptodate' || st.state === 'idle') {
        setUpdateInfo(null);
      }
    };
    pull();
    window.addEventListener('imi-native-update', pull);
    return () => window.removeEventListener('imi-native-update', pull);
  }, []);

  const { wall, idle: wallIdle, exit: exitWall, toggle: toggleWall } = useWallMode();
  const phone = usePhoneLayout();
  // Phones ignore the stored window layout entirely: every camera is listed and
  // wall mode derives its grid from the camera count (no empty slots).
  const effectiveLayout = phone ? 'all' : state.settings.layout;

  // TV: returning from the fullscreen viewer should land on the same card.
  const restoreCardFocus = useCallback((name) => {
    if (!IS_TV || !name) return;
    setTimeout(() => {
      const card = [...document.querySelectorAll('.camera-card')].find((el) => el.dataset.name === name);
      card?.querySelector('.card-media')?.focus?.();
    }, 0);
  }, []);
  const closeViewer = useCallback(() => {
    restoreCardFocus(viewerCam);
    setViewerIndex(null);
    setViewerCam('');
  }, [restoreCardFocus, viewerCam]);

  // Android shell back button hook (MainActivity.kt calls window.__imiBack()).
  const backStateRef = useRef({});
  backStateRef.current = {
    confirm, addModal, showSort, showSettings, viewerIndex, wall, exitWall, closeViewer,
  };
  useEffect(() => {
    window.__imiBack = () => {
      const b = backStateRef.current;
      if (b.confirm) { setConfirm(''); setConfirmAction(null); return true; }
      if (b.addModal) { setAddModal(null); return true; }
      if (b.showSort) { setShowSort(false); return true; }
      if (b.showSettings) { setShowSettings(false); return true; }
      if (b.viewerIndex !== null) { b.closeViewer(); return true; }
      if (b.wall) { b.exitWall(); return true; }
      return false;
    };
    return () => { delete window.__imiBack; };
  }, []);

  // Per-card live state drives the sidebar counts and the status bar.
  const onCardState = useCallback((name, status) => {
    setLiveStates((cur) => (cur[name] === status ? cur : { ...cur, [name]: status }));
  }, []);

  const prevCamsRef = useRef([]);
  const camerasWithState = useMemo(() => {
    const prevArr = prevCamsRef.current;
    const nextArr = cameras.map((cam, i) => {
      const live = liveStates[cam.name];
      const online = live ? (live === 'live' || live === 'connecting') : cameraOnline(state, cam.name, null);
      // Keep the previous row object while nothing visible changed — `state`
      // changes every 2s poll and would otherwise rebuild every row (and
      // invalidate memoized cards). `cameras` rows are content-stable (see
      // onStreams), so comparing that reference covers ip/mac/src/did/model;
      // only `online` is computed here.
      const old = prevArr[i]?.name === cam.name ? prevArr[i] : null;
      return old && old.online === online && old.srcRef === cam
        ? old
        : { ...cam, online, srcRef: cam };
    });
    prevCamsRef.current = nextArr;
    return nextArr;
  }, [cameras, liveStates, state]);

  const roomKey = state.settings.scope === 'room' && state.settings.single
    ? roomLabel(state, state.settings.single)
    : '';

  const scopedCameras = useMemo(() => {
    if (!roomKey) return camerasWithState;
    const scoped = camerasWithState.filter((cam) => roomLabel(state, cam.name) === roomKey);
    return scoped.length ? scoped : camerasWithState;
  }, [camerasWithState, roomKey, state]);

  // Phones have no window-count setting: always show every camera in scope.
  const visible = useMemo(() => (phone ? scopedCameras : pickVisibleCameras(camerasWithState, {
    layout: state.settings.layout,
    single: state.settings.single,
    roomKey,
    roomLabel: (name) => roomLabel(state, name),
  })), [camerasWithState, roomKey, state, phone, scopedCameras]);

  // Keep the selected camera inside the current room / stream list. Phones on
  // the "全部摄像头" scope must not auto-select the first camera: that silently
  // turns the list into the first camera's room on every launch.
  useEffect(() => {
    if (!cameras.length) return;
    const cur = stateRef.current;
    if (phone && cur.settings.scope === 'all') return;
    const pool = roomKey ? cameras.filter((cam) => roomLabel(cur, cam.name) === roomKey) : cameras;
    if (!pool.length) return;
    if (!pool.some((cam) => cam.name === state.settings.single)) {
      dispatch({ type: 'settings', patch: { single: pool[0].name } });
    }
  }, [cameras, roomKey, state.meta, state.roomData, state.settings.single, phone, stateRef, dispatch]);

  // Single-window step switching (touch swipe + ↑/↓/←/→ keyboard shortcuts).
  const swipeStep = useCallback((dir) => {
    const list = scopedCameras;
    if (list.length < 2) return;
    const current = state.settings.single || list[0]?.name;
    const i = list.findIndex((c) => c.name === current);
    const next = list[(Math.max(0, i) + dir + list.length) % list.length];
    dispatch({ type: 'settings', patch: { single: next.name } });
  }, [scopedCameras, dispatch, state.settings.single]);
  const singleActive = effectiveLayout === '1x1'
    && viewerIndex === null && !showSettings && !addModal && !showSort && !confirm;
  useSwipeSwitch({ enabled: singleActive, onStep: swipeStep, containerRef: stageBodyRef });

  useEffect(() => {
    if (!singleActive) return undefined;
    const onKey = (ev) => {
      if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      // On TV, up/down move focus. Left/right only fall back to stepping when
      // the video surface itself has focus; sidebar/header keys must not switch.
      if (IS_TV) {
        if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') return;
        if (!document.activeElement?.classList?.contains('card-media')) return;
      }
      if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') {
        ev.preventDefault();
        swipeStep(-1);
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') {
        ev.preventDefault();
        swipeStep(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [singleActive, swipeStep]);

  // Server-side transcode fallback is active when any stream has the ffmpeg producer.
  const transcodeActive = useMemo(() => transcodeOn(state.streams), [state.streams]);

  // Quality switch: apply to all cameras via PUT /api/streams (legacy ensureDefaultQuality/applyQuality).
  const changeQuality = useCallback(async (q) => {
    dispatch({ type: 'settings', patch: { quality: q } });
    const { open: viewerOpen, name: viewerCamera } = viewerStateRef.current;
    for (const cam of cameras) {
      // Read through stateRef per iteration: the loop awaits a PUT per stream,
      // and a nickname sync landing mid-loop must not be rolled back by a
      // snapshot taken before the first await.
      const cur = stateRef.current;
      const src = streamSource(cur, cam.name);
      if (!src) continue;
      const full = transcodeFullFor(cam.name, cur.settings.layout, viewerOpen, viewerCamera);
      const meta = cur.meta[cam.name] || {};
      try {
        const r = await applyQuality(cam.name, q, cam.model || meta.model, src, transcodeOn(cur.streams), full, meta.lens_role || '');
        const latest = stateRef.current.meta[cam.name] || meta;
        dispatch({
          type: 'meta',
          patch: { [cam.name]: { ...latest, src: r.src, quality: q, model: cam.model || latest.model } },
          persist: true,
        });
      } catch { /* keep old quality for this camera */ }
    }
    dispatch({ type: 'reload' });
    toast(q === 'hd' ? '已切换高清' : '已切换流畅');
  }, [cameras, dispatch, toast]);

  // Read through stateRef so the identity stays stable across 2s polls
  // (this prop reaches memoized cards; per-poll identity would defeat it).
  const changeCameraQuality = useCallback(async (cam, q) => {
    if (!cam?.name) return;
    const cur = stateRef.current;
    const meta = cur.meta[cam.name] || {};
    const src = streamSource(cur, cam.name);
    if (!src) { toast('该摄像头暂不支持切换画质', true); return; }
    const { open: viewerOpen, name: viewerCamera } = viewerStateRef.current;
    const full = transcodeFullFor(cam.name, cur.settings.layout, viewerOpen, viewerCamera);
    try {
      const r = await applyQuality(cam.name, q, cam.model || meta.model, src, transcodeOn(cur.streams), full, meta.lens_role || '');
      dispatch({ type: 'meta', patch: { [cam.name]: { ...meta, src: r.src, quality: q, model: cam.model } }, persist: true });
      dispatch({ type: 'reload' });
      toast(q === 'hd' ? '已切换高清' : '已切换流畅');
    } catch (e) {
      toast('切换失败：' + (e.message || '未知错误'), true);
    }
  }, [stateRef, dispatch, toast]);

  // Global H.265 -> H.264 fallback: add/remove the ffmpeg producer on every stream.
  // HEVC-capable clients keep the direct producer; only browsers without HEVC
  // decoding match the transcoded one, so this does not force transcoding.
  const changeTranscode = useCallback(async (on) => {
    const cur = stateRef.current;
    const { open: viewerOpen, name: viewerCamera } = viewerStateRef.current;
    let ok = 0, fail = 0;
    for (const cam of cameras) {
      const src = streamSource(cur, cam.name);
      if (!src) continue;
      const full = transcodeFullFor(cam.name, cur.settings.layout, viewerOpen, viewerCamera);
      try {
        await putStream(cam.name, streamSources(cam.name, src, on, full));
        if (on) transcodeCapsRef.current[cam.name] = full;
        ok += 1;
      } catch { fail += 1; }
    }
    if (!on) transcodeCapsRef.current = {};
    dispatch({ type: 'reload' });
    if (fail) toast(`转码设置失败 ${fail} 路`, true);
    else if (!ok) toast('没有可配置的摄像头', true);
    else toast(on ? '已开启服务端转码（仅对不支持 H.265 的浏览器生效）' : '已关闭服务端转码');
  }, [cameras, dispatch, stateRef, toast]);

  // Multi-window transcodes at 720p; 1x1 and the fullscreen viewer run the active
  // camera at source resolution. Shared stream config, so only changed streams are
  // rewritten (and the mode policy follows the client that changed it last).
  const cameraNames = useMemo(() => cameras.map((c) => c.name).join('|'), [cameras]);
  const viewerOpen = viewerIndex !== null;
  // L3-P-01: 并行拉取后 /api/config（streamUrls，未脱敏源）可能晚于首屏卡片到达，
  // 那一轮 streamSource 取不到 src 的摄像头会被整轮跳过且依赖不再变化。这里用
  // 「当前摄像头在 streamUrls 里的源码指纹」只重试曾缺 src 的名字；**不能**把
  // state.streamUrls 直接进主 effect 依赖——loadConfig 每 2s 都 dispatch 新对象，
  // 会在关闭转码的过渡窗口（streams 状态尚未刷新）里把 ffmpeg producer 又写回去。
  const pendingSrcRef = useRef(new Set());
  const [srcRetryTick, setSrcRetryTick] = useState(0);
  const streamUrlSig = useMemo(
    () => cameras.map((c) => state.streamUrls?.[c.name] || '').join('|'),
    [cameras, state.streamUrls],
  );
  useEffect(() => {
    if (!pendingSrcRef.current.size) return;
    if (!transcodeOn(state.streams)) { pendingSrcRef.current.clear(); return; }
    pendingSrcRef.current.clear();
    setSrcRetryTick((n) => n + 1);
  }, [streamUrlSig, state.streams]);
  useEffect(() => {
    if (!transcodeActive) { transcodeCapsRef.current = {}; pendingSrcRef.current.clear(); return; }
    const names = cameraNames ? cameraNames.split('|') : [];
    const live = new Set(names);
    for (const key of Object.keys(transcodeCapsRef.current)) {
      if (!live.has(key)) delete transcodeCapsRef.current[key];
    }
    const id = ++transcodeSyncRef.current;
    (async () => {
      let changed = false;
      for (const name of names) {
        const full = transcodeFullFor(name, state.settings.layout, viewerOpen, viewerCam);
        if (transcodeCapsRef.current[name] === full) continue;
        const src = streamSource(stateRef.current, name);
        if (!src) { pendingSrcRef.current.add(name); continue; }
        pendingSrcRef.current.delete(name);
        try {
          await putStream(name, streamSources(name, src, true, full));
          if (id !== transcodeSyncRef.current) return;
          transcodeCapsRef.current[name] = full;
          changed = true;
        } catch { /* keep previous profile */ }
      }
      if (changed && id === transcodeSyncRef.current) dispatch({ type: 'reload' });
    })();
  }, [transcodeActive, cameraNames, state.settings.layout, srcRetryTick, viewerOpen, viewerCam, dispatch]);

  // Clear all streams (real: DELETE each).
  const doClear = useCallback(async () => {
    // Drop any in-flight poll result so it can't resurrect what we delete.
    window.dispatchEvent(new Event('imi-streams-cleared'));
    // Validate every delete: a partial failure must NOT clear meta for streams
    // that still exist, otherwise the orphan renders as a nameless card whose
    // lens identity is gone and whose quality switch falls back to subtype=2.
    const failed = [];
    for (const cam of cameras) {
      try { await deleteStream(cam.name); }
      catch { failed.push(cam.name); }
    }
    if (failed.length) {
      // Keep meta for streams that are still there; drop it only for the ones we
      // actually removed. (Deleting the failed entries instead would orphan a
      // live stream with no identity — the exact failure this guard prevents.)
      const failedSet = new Set(failed);
      const removed = new Set(cameras.filter((c) => !failedSet.has(c.name)).map((c) => c.name));
      const meta = { ...stateRef.current.meta };
      for (const name of removed) delete meta[name];
      dispatch({ type: 'metaReplace', meta });
      const paused = new Set([...stateRef.current.paused].filter((n) => !removed.has(n)));
      dispatch({ type: 'pausedReplace', names: [...paused] });
      // Only drop the cached frames of streams that really went away; the
      // survivors still need theirs as a reconnect cover.
      forgetStills([...removed]);
      window.dispatchEvent(new Event('imi-refresh'));
      toast(`已清空 ${removed.size} 路，${failed.length} 路删除失败`, true);
      return;
    }
    clearStills();
    dispatch({ type: 'metaReplace', meta: {} });
    dispatch({ type: 'pausedReplace', names: [] });
    dispatch({ type: 'settings', patch: { cameraOrder: [] } });
    syncCameraOrder([]);
    window.dispatchEvent(new Event('imi-refresh'));
    toast('已清空所有摄像头');
  }, [cameras, dispatch, syncCameraOrder, toast]);

  const doCheckUpdate = useCallback(async () => {
    toast('正在检查更新…');
    try {
      const r = await checkUpdate({ manual: true });
      if (r.available) {
        setUpdateInfo(r);
        // 桌面端一次点击到底：直接让系统浏览器下载本平台安装包
        // （Windows .exe / macOS .dmg，走 gh-proxy 镜像）。Electron 的
        // window.open 由主进程 setWindowOpenHandler 转给 shell.openExternal，
        // 不受浏览器弹窗策略影响。
        if (IMI_WIN && r.downloadUrl) {
          openExternal(mirrorUrl(r.downloadUrl));
          toast(`发现新版本 ${r.tag}，已在浏览器中开始下载`);
        } else {
          toast(`发现新版本 ${r.tag}，可在 设置 → 检查更新 查看`);
        }
      } else if (r.reason === 'no-local-version') {
        setUpdateInfo({ available: false, fallback: true, url: r.url || RELEASES_PAGE });
        toast('当前环境无法自动比对版本，可点击前往发布页');
      } else {
        setUpdateInfo(null);
        toast('已是最新版本');
      }
    } catch (e) {
      setUpdateInfo({ available: false, fallback: true, url: RELEASES_PAGE });
      toast('检查更新失败：' + (e.message || '网络错误'), true);
    }
  }, [toast]);

  // Pre-check existing account before opening the modal (mirrors legacy openAdd).
  const openAdd = useCallback(async () => {
    const cur = stateRef.current;
    let uid = cur.user;
    if (!uid) {
      try {
        const uRes = await fetch('/api/xiaomi', { cache: 'no-store' });
        const users = uRes.ok ? await uRes.json().catch(() => []) : [];
        if (Array.isArray(users) && users.length) {
          uid = String(users[0]);
          try { localStorage.setItem('imi.user', uid); } catch { /* noop */ }
          dispatch({ type: 'patch', patch: { user: uid } });
        }
      } catch { /* fallback to login */ }
    }
    if (!uid) {
      setAddModal({ step: 'login' });
      return;
    }
    try {
      const res = await fetch(
        `/api/xiaomi?id=${encodeURIComponent(uid)}&region=${encodeURIComponent(cur.region || 'cn')}`,
        { cache: 'no-store' },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => null);
      const sources = Array.isArray(data?.sources) ? data.sources : [];
      const merged = mergeDeviceMeta(sources, cur.meta, Object.keys(cur.streams || {}));
      if (merged.changed) {
        saveMeta(merged.meta);
        dispatch({ type: 'meta', patch: merged.meta, persist: false });
      }
      const addable = hasAddableDevice(sources, {
        hideBattery: cur.settings.hideBattery !== false,
        meta: merged.meta,
        streams: cur.streams,
      });
      if (!addable) {
        toast('没有可添加的新设备');
        return;
      }
      setAddModal({ step: 'picker', sources });
    } catch {
      setAddModal({ step: 'login' });
    }
  }, [stateRef, dispatch, toast]);

  const openRelogin = useCallback(() => {
    setShowSettings(false);
    setAddModal({ step: 'login' });
  }, []);

  const onReimport = useCallback(() => {
    window.dispatchEvent(new CustomEvent('imi-refresh', { detail: { force: true } }));
    toast('已重新读取设备');
  }, [toast]);

  const askConfirm = useCallback((message, action) => {
    setConfirm(message);
    setConfirmAction(() => action);
  }, []);

  // Enable/disable the second lens of an existing dual-lens camera. The entry
  // is explicit (never a silent migration) because each lens occupies its own
  // P2P slot and appears as a separate card.
  //
  // `secondLive` (streams) is the single source of truth for WHICH action runs;
  // meta only supplies display names. Previously the card decided the label
  // from meta and the handler decided the action from streams, so a second
  // client — whose localStorage has no lens identity — showed "启用第 2 镜头"
  // and then deleted the live stream.
  // Per-camera lock keyed by the PRIMARY stream name: a global flag silently
  // swallowed a click on camera B while camera A was still PUTting, with no
  // feedback at all. Same camera twice is still rejected (that is the real race).
  const toggleBusyRef = useRef(new Set());
  const toggleSecondLens = useCallback(async (cam) => {
    const lockKey = (stateRef.current.meta[cam.name]?.base_stream) || cam.name;
    if (toggleBusyRef.current.has(lockKey)) {
      toast('正在切换第 2 镜头，请稍候', true);
      return;
    }
    toggleBusyRef.current.add(lockKey);
    try {
      const cur = stateRef.current;
      const meta = cur.meta[cam.name] || {};
      const primaryName = meta.base_stream || cam.name;
      const primary = cur.meta[primaryName] || {};
      const ch2 = secondaryStreamName(primaryName);
      const secondLive = !!cur.streams?.[ch2];
      const baseName = stripLensSuffix(primary.base_name || primary.name || primaryName);

      if (secondLive) {
        try { await deleteStream(ch2); }
        catch (e) { toast('关闭第 2 镜头失败：' + (e.message || '引擎无响应'), true); return; }
        // Re-read after the await so a concurrent nickname sync is not clobbered.
        const next = { ...stateRef.current.meta };
        delete next[ch2];
        next[primaryName] = {
          ...(next[primaryName] || primary),
          base_name: baseName, dual_lens: false, lens_role: '', name: baseName,
        };
        dispatch({ type: 'metaReplace', meta: next });
        dispatch({ type: 'paused', name: ch2, add: false });
        dispatch({ type: 'reload' });
        toast('已关闭第 2 镜头');
        return;
      }

      // Meta without a stream (interrupted enable): clean it up before retrying.
      if (cur.meta[ch2] && !secondLive) {
        const next = { ...cur.meta };
        delete next[ch2];
        dispatch({ type: 'metaReplace', meta: next });
      }

      const src = streamSource(cur, primaryName) || primary.src;
      if (!primary.did || !primary.model || !src) {
        toast('缺少设备信息，无法启用第 2 镜头', true);
        return;
      }
      // URL building can throw on a malformed source; keep it inside the try so
      // the user gets a toast instead of an unhandled rejection.
      let src2 = '';
      try {
        // The fixed lens may need a different subtype for the same tier
        // (c500ch: HD is 3 on the fixed lens, 2 is rejected by the firmware).
        const tier = tierFor(src, primary.quality, primary.model, LENS_ROLE.FIXED);
        src2 = withChannel(withSubtype(src, tier, primary.model, LENS_ROLE.FIXED), '2');
      } catch (e) {
        toast('第 2 镜头地址生成失败：' + (e.message || '未知错误'), true);
        return;
      }
      const full = transcodeFullFor(primaryName, cur.settings.layout, false, '');
      try {
        await putStream(ch2, streamSources(ch2, src2, transcodeOn(cur.streams), full));
        // Re-read after the PUT: a nickname sync may have landed during it, and
        // this dispatch rewrites the whole primary row (mirrors the close path).
        const latest = stateRef.current.meta[primaryName] || primary;
        const latestBase = stripLensSuffix(latest.base_name || latest.name || primaryName) || baseName;
        dispatch({ type: 'meta', persist: true, patch: {
          [primaryName]: { ...latest, base_name: latestBase, dual_lens: true, lens_role: LENS_ROLE.PTZ, name: lensDisplayName(latestBase, LENS_ROLE.PTZ) },
          [ch2]: {
            ...latest, base_name: latestBase, dual_lens: true, lens_role: LENS_ROLE.FIXED,
            channel: '2', base_stream: primaryName, src: src2,
            name: lensDisplayName(latestBase, LENS_ROLE.FIXED),
          },
        } });
        dispatch({ type: 'reload' });
        toast('已启用第 2 镜头，可独立直播与回放');
      } catch (e) {
        await deleteStream(ch2).catch(() => {});
        toast('启用第 2 镜头失败：' + (e.message || '未知错误'), true);
      }
    } finally {
      toggleBusyRef.current.delete(lockKey);
    }
  }, [stateRef, dispatch, toast]);

  // Unverified models: confirm before spending a second P2P slot on a lens that
  // may not exist. Verified models (and already-live second lenses) act directly.
  const requestToggleSecondLens = useCallback((cam) => {
    const cur = stateRef.current;
    const meta = cur.meta[cam.name] || {};
    const primaryName = meta.base_stream || cam.name;
    const primary = cur.meta[primaryName] || meta;
    const secondLive = !!cur.streams?.[secondaryStreamName(primaryName)];
    if (!secondLive && !isKnownDualLensModel(primary.model) && primary.dual_lens !== true) {
      askConfirm(
        `「${primary.name || cam.name}」不在已验证的双摄机型名单中，第 2 镜头可能无法使用。仍要尝试启用？`,
        () => toggleSecondLens(cam),
      );
      return;
    }
    toggleSecondLens(cam);
  }, [stateRef, askConfirm, toggleSecondLens]);

  const doDeleteCamera = useCallback(async (cam) => {
    // Drop any in-flight poll result so it can't resurrect this stream's meta.
    window.dispatchEvent(new Event('imi-streams-cleared'));
    const cur = stateRef.current;
    // Re-read meta after each await so a concurrent nickname sync is not clobbered.
    const remove = (...names) => {
      const meta = { ...stateRef.current.meta };
      for (const name of names) {
        delete meta[name];
        dispatch({ type: 'paused', name, add: false });
      }
      dispatch({ type: 'metaReplace', meta });
    };
    const refresh = () => window.dispatchEvent(new Event('imi-refresh'));

    // Fixed lens: only delete itself.
    // The camera row carries no lens identity (streamMeta only returns
    // did/model/ip/mac/src), so the判据 must come from meta — otherwise this
    // branch was dead code and the primary cascade ran twice on the same stream.
    if (cur.meta[cam.name]?.base_stream || isFixedLensStreamName(cam.name)) {
      const primaryName = cur.meta[cam.name]?.base_stream || primaryStreamNameOf(cam.name);
      try { await deleteStream(cam.name); }
      catch (e) { toast('删除副镜头失败：' + (e.message || '引擎无响应'), true); return; }
      // Reset the primary lens so it no longer claims a second lens that is gone.
      const nextMeta = { ...stateRef.current.meta };
      delete nextMeta[cam.name];
      const primary = nextMeta[primaryName];
      if (primary) {
        const baseName = stripLensSuffix(primary.base_name || primary.name || primaryName);
        nextMeta[primaryName] = { ...primary, base_name: baseName, dual_lens: false, lens_role: '', name: baseName };
      }
      dispatch({ type: 'paused', name: cam.name, add: false });
      dispatch({ type: 'metaReplace', meta: nextMeta });
      forgetStills([cam.name]);
      refresh();
      toast('已删除副镜头');
      return;
    }

    // Primary lens: cascade to the paired fixed lens first. Abort the primary
    // delete if the fixed lens still exists, so no invisible orphan is left.
    const ch2 = secondaryStreamName(cam.name);
    const hasSecond = !!cur.meta[ch2]?.base_stream || !!cur.streams?.[ch2];
    if (hasSecond) {
      try { await deleteStream(ch2); }
      catch (e) { toast('副镜头删除失败，已取消删除主镜头：' + (e.message || '引擎无响应'), true); return; }
      remove(ch2);
    }
    try { await deleteStream(cam.name); }
    catch (e) {
      dispatch({ type: 'reload' });
      refresh();
      toast('主镜头删除失败，副镜头已关闭：' + (e.message || '引擎无响应'), true);
      return;
    }
    remove(cam.name);
    forgetStills([cam.name, ch2]);
    refresh();
    toast('已删除摄像头');
  }, [stateRef, dispatch, toast]);

  const askDeleteCamera = useCallback((cam) => askConfirm(
    `确定删除「${stateRef.current.meta[cam.name]?.name || cam.name}」？`,
    () => doDeleteCamera(cam),
  ), [stateRef, askConfirm, doDeleteCamera]);

  // Remember one layout per room (legacy rememberLayout/savedLayoutFor).
  const selectRoom = useCallback((name) => {
    const s = state.settings;
    const currentKey = s.scope === 'all' ? 'all' : (s.single ? roomLabel(state, s.single) : '');
    const layouts = { ...(s.roomLayouts || {}) };
    if (currentKey) layouts[currentKey] = s.layout;
    if (!name) {
      const next = layouts.all || s.gridLayout || '2x2';
      dispatch({ type: 'settings', patch: { scope: 'all', layout: next, gridLayout: next, roomLayouts: layouts } });
      toast('已显示全部摄像头');
      return;
    }
    const key = roomLabel(state, name);
    const narrow = !phone && typeof matchMedia !== 'undefined' && matchMedia('(max-width: 900px)').matches;
    const next = (narrow || s.layout === '1x1') ? '1x1' : (layouts[key] || s.gridLayout || s.layout);
    dispatch({ type: 'settings', patch: { scope: 'room', single: name, layout: next, gridLayout: next, roomLayouts: layouts } });
    toast(`已切换到：${key}`);
  }, [state, dispatch, toast]);

  // Persist layout changes made while a room is active.
  useEffect(() => {
    const cur = stateRef.current;
    const s = cur.settings;
    const key = s.scope === 'all' ? 'all' : (s.single ? roomLabel(cur, s.single) : '');
    if (!key) return;
    const layouts = s.roomLayouts || {};
    if (layouts[key] === s.layout) return;
    dispatch({
      type: 'settings',
      patch: { roomLayouts: { ...layouts, [key]: s.layout } },
      persist: true,
    });
  }, [state.settings.scope, state.settings.single, state.settings.layout, state.settings.roomLayouts, state.meta, state.roomData, stateRef, dispatch]);

  const onlineCount = camerasWithState.filter((c) => c.online).length;
  const scopedOnlineCount = scopedCameras.filter((c) => c.online).length;
  const title = state.settings.scope === 'all'
    ? '全部摄像头'
    : (state.settings.single ? roomLabel(state, state.settings.single) : '摄像头');
  const spec = layoutSpec(effectiveLayout);
  const slotHint = spec.limit && scopedCameras.length > visible.length
    ? `显示 ${visible.length}/${scopedCameras.length} 路`
    : `${visible.length} 路`;
  // In 1x1 layout, let the viewer step across all cameras in the active scope.
  const viewerList = effectiveLayout === '1x1'
    ? (scopedCameras.length ? scopedCameras : cameras)
    : (visible.length ? visible : cameras);

  // Stable open callbacks: the list is read through a ref so the identity
  // stays constant across 2s polls (keeps memoized cards from re-rendering).
  const viewerListRef = useRef(viewerList);
  viewerListRef.current = viewerList;

  // Phones/touch devices open the viewer with a double tap, then reveal/hide the
  // chrome by a single tap, so they must land with the chrome visible (no hidden
  // exit on touch). Desktop keeps the double-click → immersive path.
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  const openViewer = useCallback((cam, source = 'button') => {
    const idx = viewerListRef.current.findIndex((c) => c.name === cam.name);
    if (idx < 0) return;
    setViewerPtz(false);
    // TV has no touch to reveal hidden chrome, and touch devices land with the
    // toolbar visible — both must not enter the immersive path.
    setViewerChromeHidden(!IS_TV && source === 'surface' && !phoneRef.current);
    setViewerCam(cam.name);
    setViewerIndex(idx);
  }, []);
  const openViewerPtz = useCallback((cam) => {
    const idx = viewerListRef.current.findIndex((c) => c.name === cam.name);
    if (idx < 0) return;
    setViewerPtz(true);
    setViewerChromeHidden(false);
    setViewerCam(cam.name);
    setViewerIndex(idx);
  }, []);

  // In the phone's single view the header shows the camera itself (the room /
  // scope title is already highlighted in the bottom bar).
  const singleCam = effectiveLayout === '1x1'
    ? (scopedCameras.find((cam) => cam.name === state.settings.single) || scopedCameras[0] || null)
    : null;
  const headerRooms = useMemo(() => groupCameras(camerasWithState, state)
    .map(([label, group]) => ({ label, total: group.length, live: group.filter((c) => c.online).length })),
  [camerasWithState, state]);
  const headerTitle = singleCam ? (state.meta[singleCam.name]?.name || singleCam.name) : title;
  const headerSubtitle = singleCam
    ? `${roomLabel(state, singleCam.name)} · ${singleCam.online ? '在线' : '离线'}`
    : `${scopedOnlineCount}/${scopedCameras.length} 在线 · ${slotHint}`;

  return (
    // 墙模式只留画面：工具栏在 wall 时直接不渲染，而不是靠 CSS 隐藏。
    // 真机反馈过「进了墙模式还是横屏桌面界面」——那份安装包里的 app.js 比
    // style.css 新（有 wall-exit 按钮但卡栏/侧栏还在），只靠样式表取胜就会被
    // 旧 CSS 拖回去。不渲染 + 内联 grid 列数，不依赖任何样式表版本。
    <div className={`app-shell${wall ? ' wall' : ''}${wallIdle ? ' wall-idle' : ''}${state.settings.pinCardControls === false ? ' no-pin' : ''}${state.settings.sidebarCollapsed && !wall ? ' sidebar-collapsed' : ''}`}>
      {!wall && (
        <AppHeader
          title={headerTitle}
          subtitle={headerSubtitle}
          rooms={headerRooms}
          activeRoom={state.settings.scope === 'all' ? '' : roomLabel(state, state.settings.single || '')}
          onSelectRoom={selectRoom}
          onAdd={openAdd}
          onLayoutChange={(next) => toast(`已切换为${LAYOUT_LABELS[next] || next}`)}
        />
      )}
      <div className="app-body" style={wall ? { gridTemplateColumns: '1fr' } : undefined}>
        {!wall && (
          <RoomSidebar
            cameras={camerasWithState}
            onSelectRoom={selectRoom}
            showSort={effectiveLayout !== '1x1'}
            onSort={() => setShowSort(true)}
            wall={wall}
            onToggleWall={toggleWall}
            onSettings={() => setShowSettings(true)}
            hasUpdate={!!updateInfo?.available}
            collapsed={!!state.settings.sidebarCollapsed}
            onToggleCollapse={() => dispatch({ type: 'settings', patch: { sidebarCollapsed: !state.settings.sidebarCollapsed } })}
          />
        )}
        <section className={`stage${effectiveLayout === '1x1' ? ' single' : ''}`}>
          {!wall && (
            <div className="stage-head">
              <h1>{title}</h1>
              <p>{scopedCameras.length} 台设备 · {scopedOnlineCount} 台在线 · {slotHint}</p>
            </div>
          )}
          <div className="stage-body" ref={stageBodyRef}>
            <CameraGrid
              cameras={visible}
              layout={effectiveLayout}
              wall={wall}
              onOpen={openViewer}
              onOpenPtz={openViewerPtz}
              onAdd={openAdd}
              onCardState={onCardState}
              onDelete={askDeleteCamera}
              onQuality={changeCameraQuality}
              onToggleLens={requestToggleSecondLens}
              recordingNames={recordingNames}
            />
          </div>
          {!wall && <StatusBar onlineCount={onlineCount} totalCount={camerasWithState.length} streamCount={camerasWithState.length} />}
        </section>
      </div>

      {viewerIndex !== null && viewerList[viewerIndex] && (
        <Viewer cameras={viewerList} initialIndex={viewerIndex} initialPtzOpen={viewerPtz}
          initialChromeHidden={viewerChromeHidden}
          onActiveChange={setViewerCam}
          onClose={closeViewer} onQuality={changeCameraQuality} />
      )}
      {showSettings && (
        <SettingsDrawer
          onClose={() => setShowSettings(false)}
          onSort={() => { setShowSettings(false); setShowSort(true); }}
          onReimport={onReimport}
          onCheckUpdate={doCheckUpdate}
          onClear={() => askConfirm('确定清空所有摄像头？此操作不可撤销。', doClear)}
          onQuality={changeQuality}
          transcodeOn={transcodeActive}
          onTranscode={changeTranscode}
          onRelogin={openRelogin}
          updateInfo={updateInfo}
          onOpenRecording={recSupported ? () => { setShowSettings(false); setShowRecording(true); } : undefined}
        />
      )}
      {showRecording && recSupport && (
        <RecordingDrawer support={recSupport} onClose={() => setShowRecording(false)} />
      )}
      {showSort && (
        <SortModal cameras={cameras} order={state.settings.cameraOrder} meta={state.meta}
          onSave={(names) => { dispatch({ type: 'settings', patch: { cameraOrder: names } }); syncCameraOrder(names); setShowSort(false); toast('顺序已保存'); }}
          onClose={() => setShowSort(false)} />
      )}
      {addModal && <AddCameraModal
        initialStep={addModal.step}
        initialSources={addModal.sources || null}
        onClose={() => setAddModal(null)}
        onDone={() => {
          setAddModal(null);
          authPromptedRef.current = false; // 重新登录后允许未来的过期事件再次提醒
          window.dispatchEvent(new CustomEvent('imi-refresh', { detail: { force: true } }));
          toast('已添加摄像头');
        }}
      />}
      <ConfirmDialog message={confirm}
        onCancel={() => { setConfirm(''); setConfirmAction(null); }}
        onConfirm={() => { const a = confirmAction; setConfirm(''); setConfirmAction(null); a?.(); }} />
      {/* 壳里：声音单独走一路纯音频 WebRTC，视频仍走 MSE，切音轨不动画面 */}
      <AudioBridge name={state.audioName} />
      {/* Phones: wall mode hides every bar, and a browser tab has no Esc or
          system back button — keep one visible way out. */}
      {wall && (
        <button type="button" className="wall-exit" aria-label="退出墙模式" title="退出墙模式" onClick={exitWall}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      )}
    </div>
  );
}
