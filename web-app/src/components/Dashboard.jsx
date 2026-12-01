import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import AppHeader from './AppHeader.jsx';
import RoomSidebar from './RoomSidebar.jsx';
import CameraGrid from './CameraGrid.jsx';
import StatusBar from './StatusBar.jsx';
import Viewer from './Viewer.jsx';
import SettingsDrawer from './SettingsDrawer.jsx';
import { AddCameraModal, ConfirmDialog, SortModal } from './Modals.jsx';
import { IconSort } from './Icons.jsx';
import { useApp } from '../state/AppContext.jsx';
import { useAppEngine } from '../state/useAppEngine.js';
import { useAppFeatures, useSwipeSwitch, useWallMode } from '../state/useAppFeatures.js';
import { applyQuality } from '../lib/quality.js';
import { checkUpdate } from '../lib/update.js';
import { LAYOUT_LABELS, layoutSpec, pickVisibleCameras } from '../lib/layout.js';
import { cameraOnline, roomLabel } from '../lib/rooms.js';
import { isBatteryModel } from '../lib/utils.js';

const SCENES = ['living', 'bed', 'door', 'yard'];

function streamModel(producer) {
  const m = (producer?.url || '').match(/model=([^&]+)/);
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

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

export default function Dashboard() {
  const { toast, state, stateRef, dispatch } = useApp();
  const [cameras, setCameras] = useState([]);
  const [liveStates, setLiveStates] = useState({});
  const [viewerIndex, setViewerIndex] = useState(null);
  const [viewerPtz, setViewerPtz] = useState(false);
  const [viewerChromeHidden, setViewerChromeHidden] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [showSort, setShowSort] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [confirmAction, setConfirmAction] = useState(null);
  const [updateInfo, setUpdateInfo] = useState(null);
  const stageBodyRef = useRef(null);

  const onStreams = useCallback((data) => {
    const names = Object.keys(data || {});
    const order = state.settings.cameraOrder || [];
    names.sort((a, b) => (order.indexOf(a) < 0 ? 999 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 999 : order.indexOf(b)));
    const hideBattery = state.settings.hideBattery !== false;
    const rows = names
      .map((name) => ({ name, ...streamMeta(data[name]?.producers?.[0], stateRef.current.meta[name]) }))
      // Hide doorbells / battery devices like the legacy cameraList() filter.
      .filter((row) => !hideBattery || !isBatteryModel(row.model));
    setCameras(rows.map((row, i) => ({
      ...row,
      variant: SCENES[i % SCENES.length],
      online: true,
    })));
  }, [state.settings.cameraOrder, state.settings.hideBattery]);
  useAppEngine(onStreams);

  // Background sleep/wake: stop all players after 2min hidden, resume on return.
  const onBgSleep = useCallback(() => {
    if (state.settings.bgSleep === false) return;
    window.dispatchEvent(new CustomEvent('imi-bg', { detail: { sleeping: true } }));
  }, [state.settings.bgSleep]);
  const onBgWake = useCallback(() => {
    window.dispatchEvent(new CustomEvent('imi-bg', { detail: { sleeping: false } }));
  }, []);
  useAppFeatures({ onBgSleep, onBgWake });

  // Silent update notification (only when a newer release exists).
  useEffect(() => {
    const onUpdate = (e) => setUpdateInfo(e.detail);
    window.addEventListener('imi-update', onUpdate);
    return () => window.removeEventListener('imi-update', onUpdate);
  }, []);

  const { wall, toggle: toggleWall } = useWallMode();

  // Per-card live state drives the sidebar counts and the status bar.
  const onCardState = useCallback((name, status) => {
    setLiveStates((cur) => (cur[name] === status ? cur : { ...cur, [name]: status }));
  }, []);

  const camerasWithState = useMemo(() => cameras.map((cam) => {
    const live = liveStates[cam.name];
    return {
      ...cam,
      online: live ? (live === 'live' || live === 'connecting') : cameraOnline(state, cam.name, null),
    };
  }), [cameras, liveStates, state]);

  const roomKey = state.settings.scope === 'room' && state.settings.single
    ? roomLabel(state, state.settings.single)
    : '';

  const visible = useMemo(() => pickVisibleCameras(camerasWithState, {
    layout: state.settings.layout,
    single: state.settings.single,
    roomKey,
    roomLabel: (name) => roomLabel(state, name),
  }), [camerasWithState, roomKey, state]);

  // Keep the selected camera inside the current room / stream list.
  useEffect(() => {
    if (!cameras.length) return;
    const pool = roomKey ? cameras.filter((cam) => roomLabel(state, cam.name) === roomKey) : cameras;
    if (!pool.length) return;
    if (!pool.some((cam) => cam.name === state.settings.single)) {
      dispatch({ type: 'settings', patch: { single: pool[0].name } });
    }
  }, [cameras, roomKey, state, dispatch]);

  // Single-window swipe switching (legacy bindSwipeSwitch).
  const swipeStep = useCallback((dir) => {
    const list = visible.length ? visible : camerasWithState;
    if (list.length < 2) return;
    const current = state.settings.single || list[0]?.name;
    const i = list.findIndex((c) => c.name === current);
    const next = list[(Math.max(0, i) + dir + list.length) % list.length];
    dispatch({ type: 'settings', patch: { single: next.name } });
  }, [camerasWithState, dispatch, state.settings.single, visible]);
  useSwipeSwitch({ enabled: state.settings.layout === '1x1' && viewerIndex === null, onStep: swipeStep, containerRef: stageBodyRef });

  // Quality switch: apply to all cameras via PUT /api/streams (legacy ensureDefaultQuality/applyQuality).
  const changeQuality = useCallback(async (q) => {
    dispatch({ type: 'settings', patch: { quality: q } });
    for (const cam of cameras) {
      const src = state.streamUrls[cam.name]
        || state.meta[cam.name]?.src
        || (state.streams[cam.name]?.producers?.[0]?.url || '').replace(/^xiaomi:/, 'xiaomi:');
      if (!src || !src.startsWith('xiaomi:')) continue;
      try {
        const r = await applyQuality(cam.name, q, cam.model || state.meta[cam.name]?.model, src, state.meta[cam.name]);
        dispatch({ type: 'meta', patch: { [cam.name]: { ...(state.meta[cam.name] || {}), src: r.src, quality: q, model: cam.model } }, persist: true });
      } catch { /* keep old quality for this camera */ }
    }
    toast(q === 'hd' ? '已切换高清' : '已切换流畅');
  }, [cameras, dispatch, state.meta, state.streamUrls, state.streams, toast]);

  const changeCameraQuality = useCallback(async (cam, q) => {
    if (!cam?.name) return;
    const meta = state.meta[cam.name] || {};
    const src = state.streamUrls[cam.name] || meta.src || state.streams[cam.name]?.producers?.[0]?.url || '';
    if (!src.startsWith('xiaomi:')) { toast('该摄像头暂不支持切换画质', true); return; }
    try {
      const r = await applyQuality(cam.name, q, cam.model || meta.model, src, meta);
      dispatch({ type: 'meta', patch: { [cam.name]: { ...meta, src: r.src, quality: q, model: cam.model } }, persist: true });
      toast(q === 'hd' ? '已切换高清' : '已切换流畅');
    } catch (e) {
      toast('切换失败：' + (e.message || '未知错误'), true);
    }
  }, [state.meta, state.streamUrls, state.streams, dispatch, toast]);

  // Clear all streams (real: PUT delete each).
  const doClear = useCallback(async () => {
    for (const cam of cameras) {
      try { await fetch(`/api/streams?src=${encodeURIComponent(cam.name)}`, { method: 'DELETE' }); } catch {}
    }
    dispatch({ type: 'metaReplace', meta: {} });
    dispatch({ type: 'pausedReplace', names: [] });
    dispatch({ type: 'settings', patch: { cameraOrder: [] } });
    window.dispatchEvent(new Event('imi-refresh'));
    toast('已清空所有摄像头');
  }, [cameras, dispatch, toast]);

  const doCheckUpdate = useCallback(async () => {
    toast('正在检查更新…');
    try {
      const r = await checkUpdate();
      if (r.available) {
        setUpdateInfo(r);
        toast(`发现新版本 ${r.tag}`);
      } else if (r.reason === 'no-local-version') {
        toast('当前环境无法检查更新', true);
      } else {
        toast('已是最新版本');
      }
    } catch (e) {
      toast('检查更新失败：' + (e.message || '网络错误'), true);
    }
  }, [toast]);

  const onReimport = useCallback(() => {
    window.dispatchEvent(new CustomEvent('imi-refresh', { detail: { force: true } }));
    toast('已重新读取设备');
  }, [toast]);

  const askConfirm = (message, action) => { setConfirm(message); setConfirmAction(() => action); };

  const doDeleteCamera = useCallback(async (cam) => {
    try { await fetch(`/api/streams?src=${encodeURIComponent(cam.name)}`, { method: 'DELETE' }); } catch { /* engine down */ }
    const meta = { ...state.meta };
    delete meta[cam.name];
    dispatch({ type: 'metaReplace', meta });
    dispatch({ type: 'paused', name: cam.name, add: false });
    window.dispatchEvent(new Event('imi-refresh'));
    toast('已删除摄像头');
  }, [state.meta, dispatch, toast]);

  const askDeleteCamera = (cam) => askConfirm(
    `确定删除「${state.meta[cam.name]?.name || cam.name}」？`,
    () => doDeleteCamera(cam),
  );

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
    const narrow = typeof matchMedia !== 'undefined' && matchMedia('(max-width: 900px)').matches;
    const next = (narrow || s.layout === '1x1') ? '1x1' : (layouts[key] || s.gridLayout || s.layout);
    dispatch({ type: 'settings', patch: { scope: 'room', single: name, layout: next, gridLayout: next, roomLayouts: layouts } });
    toast(`已切换到：${key}`);
  }, [state, dispatch, toast]);

  // Persist layout changes made while a room is active.
  useEffect(() => {
    const s = state.settings;
    const key = s.scope === 'all' ? 'all' : (s.single ? roomLabel(state, s.single) : '');
    if (!key) return;
    const layouts = s.roomLayouts || {};
    if (layouts[key] === s.layout) return;
    dispatch({
      type: 'settings',
      patch: { roomLayouts: { ...layouts, [key]: s.layout } },
      persist: true,
    });
  }, [state, dispatch]);

  const onlineCount = camerasWithState.filter((c) => c.online).length;
  const title = state.settings.scope === 'all'
    ? '全部摄像头'
    : (state.settings.single ? roomLabel(state, state.settings.single) : '摄像头');
  const spec = layoutSpec(state.settings.layout);
  const slotHint = spec.limit && camerasWithState.length > visible.length
    ? `显示 ${visible.length}/${camerasWithState.length} 路`
    : `${visible.length} 路`;
  // Viewer/filmstrip follow the same room+layout filter as the grid.
  const viewerList = visible.length ? visible : cameras;

  return (
    <div className={`app-shell${wall ? ' wall' : ''}${state.settings.pinCardControls === false ? ' no-pin' : ''}`}>
      <AppHeader
        onAdd={() => setShowAdd(true)}
        onSettings={() => setShowSettings(true)}
        onLayoutChange={(next) => toast(`已切换为${LAYOUT_LABELS[next] || next}`)}
      />
      <div className="app-body">
        <RoomSidebar cameras={camerasWithState} onSelectRoom={selectRoom} />
        <section className="stage">
          <div className="stage-head">
            <div>
              <h1>{title}</h1>
              <p>{camerasWithState.length} 台设备 · {onlineCount} 台在线 · {slotHint}</p>
            </div>
            <div className="stage-tools">
              {state.settings.layout !== '1x1' && (
                <Button variant="ghost" size="sm" onPress={() => setShowSort(true)}><IconSort size={15} />排序</Button>
              )}
              <Button variant="ghost" size="sm" onPress={toggleWall}>{wall ? '退出墙模式' : '墙模式'}</Button>
            </div>
          </div>
          <div className="stage-body" ref={stageBodyRef}>
            <CameraGrid
              cameras={visible}
              layout={state.settings.layout}
              onOpen={(cam, source = 'button') => {
                setViewerPtz(false);
                setViewerChromeHidden(source === 'surface');
                setViewerIndex(viewerList.findIndex((c) => c.name === cam.name));
              }}
              onOpenPtz={(cam) => {
                setViewerPtz(true);
                setViewerChromeHidden(false);
                setViewerIndex(viewerList.findIndex((c) => c.name === cam.name));
              }}
              onAdd={() => setShowAdd(true)}
              onCardState={onCardState}
              onDelete={askDeleteCamera}
              onQuality={(cam, q) => changeCameraQuality(cam, q)}
            />
          </div>
          <StatusBar onlineCount={onlineCount} totalCount={camerasWithState.length} streamCount={camerasWithState.length} />
        </section>
      </div>

      {viewerIndex !== null && viewerList[viewerIndex] && (
        <Viewer cameras={viewerList} initialIndex={viewerIndex} initialPtzOpen={viewerPtz}
          initialChromeHidden={viewerChromeHidden}
          onClose={() => setViewerIndex(null)} onQuality={(cam, q) => changeCameraQuality(cam, q)} />
      )}
      {showSettings && (
        <SettingsDrawer
          onClose={() => setShowSettings(false)}
          onSort={() => { setShowSettings(false); setShowSort(true); }}
          onReimport={onReimport}
          onCheckUpdate={doCheckUpdate}
          onClear={() => askConfirm('确定清空所有摄像头？此操作不可撤销。', doClear)}
          onQuality={changeQuality}
          onRelogin={() => { setShowSettings(false); setShowAdd(true); }}
        />
      )}
      {showSort && (
        <SortModal cameras={cameras} order={state.settings.cameraOrder} meta={state.meta}
          onSave={(names) => { dispatch({ type: 'settings', patch: { cameraOrder: names } }); setShowSort(false); toast('顺序已保存'); }}
          onClose={() => setShowSort(false)} />
      )}
      {showAdd && <AddCameraModal onClose={() => setShowAdd(false)} onDone={() => {
        setShowAdd(false);
        window.dispatchEvent(new CustomEvent('imi-refresh', { detail: { force: true } }));
        toast('设备列表已更新');
      }} />}
      <ConfirmDialog message={confirm}
        onCancel={() => { setConfirm(''); setConfirmAction(null); }}
        onConfirm={() => { const a = confirmAction; setConfirm(''); setConfirmAction(null); a?.(); }} />
      {updateInfo && (
        <div className="update-toast">
          <span>发现新版本 {updateInfo.tag}（当前 {updateInfo.current}）</span>
          <button type="button" onClick={() => window.open(updateInfo.url, '_blank', 'noopener')}>查看更新</button>
          <button type="button" aria-label="关闭" onClick={() => setUpdateInfo(null)}>✕</button>
        </div>
      )}
    </div>
  );
}
