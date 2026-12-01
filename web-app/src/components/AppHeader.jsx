import React from 'react';
import { Button, Dropdown, Chip } from '@heroui/react';
import { useApp } from '../state/AppContext.jsx';
import { IMI_WIN } from '../lib/platform.js';
import { IconIris, IconPlus, IconSettings, IconSun, IconMoon, IconAuto, IconChevron, IconMute, IconVolume, LAYOUT_ICONS } from './Icons.jsx';
import { LAYOUT_LABELS, LAYOUT_KEYS } from '../lib/layout.js';

export default function AppHeader({ onAdd, onSettings, onLayoutChange }) {
  const { state, dispatch, themeMode, cycleTheme } = useApp();
  const MuteIcon = state.muted ? IconMute : IconVolume;
  const layout = state.settings.layout;
  const LayoutIcon = LAYOUT_ICONS[layout] || LAYOUT_ICONS['2x2'];
  const ThemeIcon = themeMode === 'auto' ? IconAuto : themeMode === 'light' ? IconSun : IconMoon;

  const setLayout = (next) => {
    // `layout` controls how many windows are visible; keep the old
    // `gridLayout` key in sync so older settings stay consistent.
    dispatch({ type: 'settings', patch: { layout: next, gridLayout: next } });
    onLayoutChange?.(next);
  };

  const engineOK = state.engineOK;

  return (
    <header className="app-header">
      <div className="brand">
        <span className="brand-logo"><IconIris size={21} /></span>
        <span className="brand-text"><b>IMI-LAN</b><em>局域网直连</em></span>
      </div>

      <span className="header-divider" />

      <Chip color={engineOK ? 'success' : 'warning'} size="sm">
        {engineOK ? '引擎已连接' : '正在连接引擎…'}
      </Chip>
      <Chip color="default" size="sm">GO2RTC {state.engine || '—'}</Chip>

      <span className="header-spacer" />

      <Button isIconOnly variant={state.muted ? 'ghost' : 'primary'} size="sm"
        aria-label={state.muted ? '全部静音' : '开启声音'} title={state.muted ? '全部静音（点击开启声音）' : '开启声音（点击静音）'}
        onPress={() => dispatch({ type: 'muted', value: !state.muted })}>
        <MuteIcon size={18} />
      </Button>
      <Button isIconOnly variant="ghost" size="sm" aria-label="切换主题" title="切换主题" onPress={cycleTheme}>
        <ThemeIcon size={18} />
      </Button>

      <Dropdown>
        <Button variant="outline" size="sm" aria-label="窗口数量">
          <span className="layout-trigger"><LayoutIcon size={15} />{LAYOUT_LABELS[layout] || '布局'}<IconChevron size={14} /></span>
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

      <Button variant="primary" size="sm" onPress={() => onAdd?.()}>
        <IconPlus size={16} />添加摄像头
      </Button>

      <Button isIconOnly variant="ghost" size="sm" aria-label="设置" title="设置" onPress={() => onSettings?.()}>
        <IconSettings size={18} />
      </Button>

      {IMI_WIN && (
        <span className="win-controls" aria-hidden="true">
          <button type="button" title="最小化" onClick={() => IMI_WIN.minimize()}>─</button>
          <button type="button" title="关闭" onClick={() => IMI_WIN.close()}>✕</button>
        </span>
      )}
    </header>
  );
}
