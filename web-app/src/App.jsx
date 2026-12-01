import React from 'react';
import { Button, Card, Chip } from '@heroui/react';
import PlayerTest from './player/PlayerTest.jsx';
import StateTest from './state/StateTest.jsx';
import Dashboard from './components/Dashboard.jsx';
import './components/dashboard.css';
import './components/viewer.css';
import { AppProvider, useApp } from './state/AppContext.jsx';

function ToastHost() {
  const { toastState } = useApp();
  return (
    <div className={`toast-host${toastState.visible ? ' on' : ''}${toastState.error ? ' err' : ''}`}>
      {toastState.message}
    </div>
  );
}

function Skeleton() {
  const { dark, themeMode, cycleTheme, toast } = useApp();

  return (
    <>
      <main style={{ minHeight: '100vh', padding: 32, display: 'grid', gap: 20, placeItems: 'center' }}>
        <Card style={{ width: 'min(560px, 92vw)', padding: 28 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>IMI-LAN</h1>
            <Chip color="success">引擎已连接</Chip>
          </div>
          <p style={{ color: 'var(--muted)', fontSize: 13, lineHeight: 1.7 }}>
            Stage 0–2 骨架：React 19 + HeroUI v3 + Tailwind v4 工具链、播放器桥接与状态层已跑通。
            真实界面将在后续阶段迁移。
          </p>
          <div style={{ display: 'flex', gap: 10, marginTop: 20, flexWrap: 'wrap' }}>
            <Button variant="primary" onPress={cycleTheme}>
              切换主题（{themeMode} / {dark ? '暗色' : '亮色'}）
            </Button>
            <Button variant="outline" onPress={() => toast('状态层 toast 正常')}>测试 Toast</Button>
          </div>
        </Card>
      </main>
    </>
  );
}

export default function App() {
  // Verification harnesses are dev-only; production always boots the dashboard.
  const test = import.meta.env.DEV ? new URLSearchParams(location.search).get('test') : null;
  return (
    <AppProvider>
      <ToastHost />
      {test === 'player' ? <PlayerTest /> : test === 'state' ? <StateTest /> : test === 'skeleton' ? <Skeleton /> : <Dashboard />}
    </AppProvider>
  );
}
