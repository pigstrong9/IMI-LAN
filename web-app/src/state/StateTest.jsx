import React from 'react';
import { Button, Card, Chip } from '@heroui/react';
import { useApp } from './AppContext.jsx';
import { IS_TAURI, HAS_SHELL, QR_ORIGIN, CTL_PORT, IS_APP, PREFER_SD } from '../lib/platform.js';
import { detectGatewayMode, api } from '../lib/api.js';
import { THEME_ORDER } from '../lib/theme.js';

// Stage 2 verification harness. Reached via ?test=state.
export default function StateTest() {
  const { state, dark, themeMode, applyTheme, cycleTheme, toast, toastState } = useApp();

  const checkApi = async () => {
    try {
      await api('/__imi/health');
      toast('API 请求成功');
    } catch (e) {
      toast(`API 错误处理正常：HTTP ${e.status || '?'}`);
    }
  };

  return (
    <main style={{ minHeight: '100vh', padding: 24, display: 'grid', gap: 16, justifyItems: 'center' }}>
      <Card style={{ width: 'min(760px, 96vw)', padding: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
          <h1 style={{ margin: 0, fontSize: 18 }}>Stage 2 · 状态层验证</h1>
          <Chip color="accent">AppContext</Chip>
        </div>

        <h3 style={{ fontSize: 12, margin: '16px 0 8px', color: 'var(--muted)' }}>平台检测</h3>
        <pre style={{ margin: 0, padding: 12, borderRadius: 10, background: 'var(--surface-2)', fontSize: 11, whiteSpace: 'pre-wrap' }}>
{`IS_TAURI=${IS_TAURI}  HAS_SHELL=${HAS_SHELL}  IS_APP=${IS_APP}  PREFER_SD=${PREFER_SD}
QR_ORIGIN=${QR_ORIGIN || '(same-origin)'}
CTL_PORT=${CTL_PORT || '(none)'}`}
        </pre>

        <h3 style={{ fontSize: 12, margin: '16px 0 8px', color: 'var(--muted)' }}>状态与持久化</h3>
        <pre style={{ margin: 0, padding: 12, borderRadius: 10, background: 'var(--surface-2)', fontSize: 11, whiteSpace: 'pre-wrap' }}>
{`theme=${state.settings.theme}  mode=${themeMode}  dark=${dark}  domTheme=${document.documentElement.dataset.theme}  class=${document.documentElement.className || '(none)'}
computed --background=${getComputedStyle(document.documentElement).getPropertyValue('--background')}  bodyBg=${getComputedStyle(document.body).backgroundColor}
layout=${state.settings.layout}/${state.settings.gridLayout}
region=${state.region}  meta keys=${Object.keys(state.meta).length}
paused=${state.paused.size}  streams=${Object.keys(state.streams).length}
roomData=${state.roomData ? 'cached' : 'none'}
localStorage imi.settings=${localStorage.getItem('imi.settings') ? 'present' : 'missing'}`}
        </pre>

        <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
          {THEME_ORDER.map((m) => (
            <Button key={m} variant={themeMode === m ? 'primary' : 'outline'} onPress={() => applyTheme(m)}>
              {m}
            </Button>
          ))}
          <Button variant="secondary" onPress={cycleTheme}>cycleTheme</Button>
          <Button variant="outline" onPress={() => detectGatewayMode().then((v) => toast(`gateway=${v}`))}>detectGatewayMode</Button>
          <Button variant="outline" onPress={checkApi}>api() error</Button>
        </div>

        <div className={`toast-host inline${toastState.visible ? ' on' : ''}${toastState.error ? ' err' : ''}`}>
          {toastState.message}
        </div>
      </Card>
    </main>
  );
}
