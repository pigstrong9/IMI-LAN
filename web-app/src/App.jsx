import React, { Suspense, lazy } from 'react';
import { Button, Card, Chip } from '@heroui/react';
import Dashboard from './components/Dashboard.jsx';
import './components/dashboard.css';
import './components/recording.css';
import './components/viewer.css';
import './components/tv.css';
import { AppProvider, useApp } from './state/AppContext.jsx';

// Verification harnesses: lazy + DEV guard so they (and their deps) are tree
// shaken out of the production bundle instead of only being hidden at runtime.
const PlayerTest = import.meta.env.DEV ? lazy(() => import('./player/PlayerTest.jsx')) : null;
const StateTest = import.meta.env.DEV ? lazy(() => import('./state/StateTest.jsx')) : null;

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

// 根级错误边界：子组件渲染异常时给出可操作提示，而不是整页白屏、诊断入口也点不到。
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[IMI-LAN] render error', error, info);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main style={{ minHeight: '100vh', padding: 32, display: 'grid', gap: 20, placeItems: 'center' }}>
        <Card style={{ width: 'min(560px, 92vw)', padding: 28 }}>
          <h1 style={{ margin: '0 0 12px', fontSize: 20, fontWeight: 700 }}>页面出现错误</h1>
          <p style={{ color: 'var(--muted)', fontSize: 13, lineHeight: 1.7, wordBreak: 'break-word' }}>
            {String(this.state.error?.message || this.state.error)}
          </p>
          <div style={{ display: 'flex', gap: 10, marginTop: 20, flexWrap: 'wrap' }}>
            <Button variant="primary" onPress={() => location.reload()}>刷新页面</Button>
          </div>
        </Card>
      </main>
    );
  }
}

export default function App() {
  // Verification harnesses are dev-only; production always boots the dashboard.
  const test = import.meta.env.DEV ? new URLSearchParams(location.search).get('test') : null;
  const harness = test === 'player' && PlayerTest
    ? <Suspense fallback={null}><PlayerTest /></Suspense>
    : test === 'state' && StateTest
      ? <Suspense fallback={null}><StateTest /></Suspense>
      : null;
  return (
    <ErrorBoundary>
      <AppProvider>
        <ToastHost />
        {harness || (test === 'skeleton' ? <Skeleton /> : <Dashboard />)}
      </AppProvider>
    </ErrorBoundary>
  );
}
