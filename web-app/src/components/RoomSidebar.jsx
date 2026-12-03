import React, { useMemo } from 'react';
import { Button } from '@heroui/react';
import { useApp } from '../state/AppContext.jsx';
import {
  IconAuto, IconExpand, IconMoon, IconMute,
  IconSettings, IconSort, IconSun, IconVolume,
  roomIcon,
} from './Icons.jsx';
import { roomLabel } from '../lib/rooms.js';

export default function RoomSidebar({
  cameras,
  onSelectRoom,
  showSort = true,
  onSort,
  wall = false,
  onToggleWall,
  onSettings,
  hasUpdate = false,
}) {
  const { state, dispatch, themeMode, cycleTheme } = useApp();
  const MuteIcon = state.muted ? IconMute : IconVolume;
  const ThemeIcon = themeMode === 'auto' ? IconAuto : themeMode === 'light' ? IconSun : IconMoon;

  // cameras: [{name, online, ...}] provided by the parent grid controller.
  const groups = useMemo(() => {
    const map = new Map();
    for (const cam of cameras) {
      const label = roomLabel(state, cam.name);
      if (!map.has(label)) map.set(label, []);
      map.get(label).push(cam);
    }
    return [...map.entries()];
  }, [cameras, state]);

  const scopeAll = state.settings.scope === 'all';
  const activeRoom = scopeAll ? '' : (state.settings.single ? roomLabel(state, state.settings.single) : '');
  const singleLayout = state.settings.layout === '1x1';

  return (
    <aside className="sidebar">
      <div className="sidebar-section">
        <div className="side-label">我的房间</div>
        <div className="room-list">
          <button
            type="button"
            className={`room-item${scopeAll ? ' on' : ''}`}
            aria-current={scopeAll ? 'true' : 'false'}
            data-room=""
            onClick={() => onSelectRoom?.('')}
          >
            <span className="room-ico"><RoomIconAll /></span>
            <b>全部摄像头</b><em className="room-count">{cameras.length}</em>
          </button>
          {groups.map(([label, group]) => {
            const live = group.filter((c) => c.online).length;
            const active = !!activeRoom && label === activeRoom;
            const Ico = roomIcon(label);
            return (
              <React.Fragment key={label}>
                <button
                  type="button"
                  className={`room-item${active ? ' on' : ''}`}
                  aria-current={active ? 'true' : 'false'}
                  data-room={label}
                  title={`${label} · ${live}/${group.length} 在线`}
                  onClick={() => onSelectRoom?.(group[0].name)}
                >
                  <span className="room-ico"><Ico size={18} />{live > 0 && <i className="room-dot" />}</span>
                  <b>{label}</b><em className="room-count">{live}/{group.length}</em>
                </button>
                {singleLayout && active && group.length > 1 && (
                  <div className="room-subs">
                    {group.map((cam) => (
                      <button
                        key={cam.name}
                        type="button"
                        className={`room-sub${state.settings.single === cam.name ? ' on' : ''}`}
                        data-room-sub={cam.name}
                        onClick={() => onSelectRoom?.(cam.name)}
                      >
                        <i className={`sub-dot${cam.online ? '' : ' err'}`} />
                        <span>{state.meta[cam.name]?.name || cam.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      <div className="sidebar-foot">
        <div className="sidebar-icon-row">
          <Button
            isIconOnly
            variant={state.muted ? 'ghost' : 'primary'}
            size="sm"
            className="sidebar-icon-btn"
            aria-label={state.muted ? '全部静音' : '开启声音'}
            title={state.muted ? '全部静音（点击开启声音）' : '开启声音（点击静音）'}
            onPress={() => dispatch({ type: 'muted', value: !state.muted })}
          >
            <MuteIcon size={17} />
          </Button>
          <Button
            isIconOnly
            variant="ghost"
            size="sm"
            className="sidebar-icon-btn sidebar-theme-btn"
            aria-label="切换主题"
            title="切换主题"
            onPress={cycleTheme}
          >
            <ThemeIcon size={17} />
          </Button>
          {/* Phones swap the theme switch (already in 设置 → 外观) for a wall-mode
              shortcut, since the sidebar action row is hidden at ≤640px. */}
          <Button
            isIconOnly
            variant={wall ? 'primary' : 'ghost'}
            size="sm"
            className="sidebar-icon-btn sidebar-wall-btn"
            aria-label={wall ? '退出墙模式' : '墙模式'}
            title={wall ? '退出墙模式' : '墙模式（全屏看全部画面）'}
            onPress={onToggleWall}
          >
            <IconExpand size={17} />
          </Button>
          <Button
            isIconOnly
            variant="ghost"
            size="sm"
            className="sidebar-icon-btn settings-trigger"
            aria-label="设置"
            title={hasUpdate ? '设置（有新版本）' : '设置'}
            onPress={() => onSettings?.()}
          >
            <IconSettings size={17} />
            {hasUpdate && <i className="update-dot" aria-hidden="true" />}
          </Button>
        </div>

        <div className="sidebar-actions">
          {showSort && (
            <button type="button" className="sidebar-action" onClick={onSort}>
              <IconSort size={14} />
              <span>排序</span>
            </button>
          )}
          <button type="button" className={`sidebar-action${wall ? ' on' : ''}`} onClick={onToggleWall}>
            <IconExpand size={14} />
            <span>{wall ? '退出墙模式' : '墙模式'}</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

// The "all cameras" glyph — a small grid mark.
function RoomIconAll() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18" />
    </svg>
  );
}
