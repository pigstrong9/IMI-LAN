import React, { useEffect, useState } from 'react';
import { Button, Dropdown } from '@heroui/react';
import { useApp } from '../state/AppContext.jsx';
import { IMI_WIN } from '../lib/platform.js';
import { clearStills } from '../lib/stills.js';
import { IconChevron, IconIris, IconPlus, IconLogout, LAYOUT_ICONS } from './Icons.jsx';
import { LAYOUT_KEYS, LAYOUT_LABELS } from '../lib/layout.js';

const ROOM_ALL = '__all__';

export default function AppHeader({
  onAdd, onLayoutChange, title = '', subtitle = '',
  rooms = [], activeRoom = '', onSelectRoom,
}) {
  const { state, dispatch } = useApp();
  const [maximized, setMaximized] = useState(false);
  const layout = state.settings.layout;
  const LayoutIcon = LAYOUT_ICONS[layout] || LAYOUT_ICONS['2x2'];

  useEffect(() => {
    if (!IMI_WIN) return undefined;
    let alive = true;
    IMI_WIN.isMaximized?.().then((v) => { if (alive) setMaximized(!!v); }).catch(() => {});
    const off = IMI_WIN.onMaximized?.((v) => setMaximized(!!v));
    return () => { alive = false; off?.(); };
  }, []);

  const setLayout = (next) => {
    dispatch({ type: 'settings', patch: { layout: next, gridLayout: next } });
    onLayoutChange?.(next);
  };

  const logout = async () => {
    try { await fetch('/__imi/logout', { method: 'POST', cache: 'no-store' }); } catch { /* noop */ }
    // 退出登录意味着换人使用本机：网关密码只保护 HTTP 入口，不保护浏览器 profile 的
    // localStorage。清掉封面与流列表缓存，否则下一使用者首帧仍会看到上一使用者的
    // 摄像头卡片（imi.streams seed）与最后一帧画面（imi.still:*）。
    try { clearStills(); } catch { /* noop */ }
    try { localStorage.removeItem('imi.streams'); } catch { /* noop */ }
    location.reload();
  };

  return (
    <header className="app-header">
      <div className="brand">
        <span className="brand-logo"><IconIris size={36} /></span>
        <span className="brand-text"><b>IMI-LAN</b><em>局域网直连</em></span>
      </div>

      {/* Phones: the view title doubles as the room switcher (a menu instead of
          a row of chips). Hidden on tablet/desktop, where the stage shows it. */}
      <Dropdown>
        <Button variant="ghost" size="sm" className="room-trigger" aria-label="切换房间">
          <span className="header-title">
            {title && <b>{title}</b>}
            {subtitle && <em>{subtitle}</em>}
          </span>
          <IconChevron size={14} className="room-trigger-chevron" />
        </Button>
        <Dropdown.Popover placement="bottom start">
          <Dropdown.Menu aria-label="切换房间" onAction={(key) => onSelectRoom?.(key === ROOM_ALL ? '' : String(key))}>
            <Dropdown.Item id={ROOM_ALL} textValue="全部摄像头">
              <span className="room-menu-item">
                <b>全部摄像头</b><em>全部画面</em>
                {!activeRoom && <span className="room-menu-check" aria-hidden="true">✓</span>}
              </span>
            </Dropdown.Item>
            {rooms.map((room) => (
              <Dropdown.Item key={room.label} id={room.label} textValue={room.label}>
                <span className="room-menu-item">
                  <b>{room.label}</b><em>{room.live}/{room.total}</em>
                  {room.label === activeRoom && <span className="room-menu-check" aria-hidden="true">✓</span>}
                </span>
              </Dropdown.Item>
            ))}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>

      <span className="header-spacer" />

      <Dropdown>
        <Button variant="outline" size="sm" aria-label="窗口数量" className="layout-trigger-btn">
          <span className="layout-trigger">
            <LayoutIcon size={15} />
            <span className="layout-trigger-label">{LAYOUT_LABELS[layout] || '布局'}</span>
            <IconChevron size={14} className="layout-trigger-chevron" />
          </span>
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu aria-label="窗口数量" onAction={(key) => setLayout(String(key))}>
            {LAYOUT_KEYS.map((key) => {
              const label = LAYOUT_LABELS[key];
              const Ico = LAYOUT_ICONS[key];
              return <Dropdown.Item key={key} id={key} textValue={label}><span className="layout-trigger"><Ico size={16} />{label}</span></Dropdown.Item>;
            })}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>

      {/* Phones keep only the glyph (CSS hides .add-label) so the header fits
          360px-wide screens without wrapping; aria-label keeps it accessible. */}
      <Button variant="primary" size="sm" className="add-camera-btn" aria-label="添加摄像头" onPress={() => onAdd?.()}>
        <IconPlus size={16} /><span className="add-camera-label">添加摄像头</span>
      </Button>

      {state.gateway && (
        <Button isIconOnly variant="outline" size="sm" className="logout-btn" aria-label="退出登录" title="退出登录" onPress={logout}>
          <IconLogout size={16} />
        </Button>
      )}

      {IMI_WIN && (IMI_WIN.isMac ? (
        /* macOS: native-style traffic lights on the LEFT (close / min / zoom).
           Symbols stay hidden until the group is hovered, matching AppKit. */
        <span className="win-controls mac" aria-label="窗口控制">
          <button type="button" className="win-close" aria-label="关闭" title="关闭" onClick={() => IMI_WIN.close()}>
            <svg viewBox="0 0 10 10" width="7" height="7" aria-hidden="true"><path d="M2.4 2.4l5.2 5.2M7.6 2.4l-5.2 5.2" /></svg>
          </button>
          <button type="button" className="win-min" aria-label="最小化" title="最小化" onClick={() => IMI_WIN.minimize()}>
            <svg viewBox="0 0 10 10" width="7" height="7" aria-hidden="true"><path d="M2 5h6" /></svg>
          </button>
          <button
            type="button"
            className="win-max"
            aria-label={maximized ? '还原' : '缩放'}
            title={maximized ? '还原' : '缩放'}
            onClick={() => IMI_WIN.maximize?.()}
          >
            {maximized ? (
              <svg viewBox="0 0 10 10" width="7" height="7" aria-hidden="true"><path d="M2.5 3.5h4V2M7.5 6.5h-4V8" /></svg>
            ) : (
              <svg viewBox="0 0 10 10" width="7" height="7" aria-hidden="true"><path d="M3.5 2h4.5v4.5M6.5 8H2V3.5" /></svg>
            )}
          </button>
        </span>
      ) : (
        <span className="win-controls">
          <button type="button" aria-label="最小化" title="最小化" onClick={() => IMI_WIN.minimize()}>
            <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3"><path d="M2 6h8" /></svg>
          </button>
          <button
            type="button"
            aria-label={maximized ? '向下还原' : '最大化'}
            title={maximized ? '向下还原' : '最大化'}
            onClick={() => IMI_WIN.maximize?.()}
          >
            {maximized ? (
              <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.2">
                <rect x="2" y="4" width="6" height="6" rx="0.8" />
                <path d="M4 4V2.8A.8.8 0 0 1 4.8 2H9.2a.8.8 0 0 1 .8.8V7.2a.8.8 0 0 1-.8.8H8" />
              </svg>
            ) : (
              <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.2">
                <rect x="2" y="2" width="8" height="8" rx="0.8" />
              </svg>
            )}
          </button>
          <button type="button" className="win-close" aria-label="关闭" title="关闭" onClick={() => IMI_WIN.close()}>
            <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" /></svg>
          </button>
        </span>
      ))}
    </header>
  );
}
