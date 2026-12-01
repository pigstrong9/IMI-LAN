import React, { useCallback, useRef, useState } from 'react';
import { Button, Card, Chip } from '@heroui/react';
import VideoStreamElement, { pickPlayerMode } from './VideoStreamElement.jsx';

// Stage 1 verification harness. Reached via ?test=player.
// Proves: mount -> <video> created -> src set -> unmount -> node gone.
export default function PlayerTest() {
  const [mounted, setMounted] = useState(true);
  const [events, setEvents] = useState([]);
  const playerRef = useRef(null);
  const [probe, setProbe] = useState('checking…');

  const log = useCallback((s) => setEvents((e) => [...e.slice(-7), s]), []);

  const check = useCallback(() => {
    const p = playerRef.current;
    if (!p?.el) { setProbe('no player element'); return; }
    const el = p.el;
    const v = p.video;
    setProbe([
      `customElement=${el.tagName}`,
      `video=${v ? 'created' : 'missing'}`,
      `src=${el.getAttribute('src') || '(set via property)'}`,
      `wsURL=${el.wsURL || '(none)'}`,
      `mode=${el.mode}`,
      `childCount=${hostRef.current?.children.length ?? '?'}`,
    ].join(' | '));
  }, []);

  const hostRef = useRef(null);
  const onStatus = useCallback((t) => log(`status: ${t}`), [log]);
  const onMode = useCallback((t) => log(`mode: ${t}`), [log]);
  const onReady = useCallback(() => log('ready'), [log]);
  const onError = useCallback((c) => log(`error: ${c}`), [log]);

  return (
    <main style={{ minHeight: '100vh', padding: 24, display: 'grid', gap: 16, justifyItems: 'center' }}>
      <Card style={{ width: 'min(760px, 96vw)', padding: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
          <h1 style={{ margin: 0, fontSize: 18 }}>Stage 1 · 播放器桥接验证</h1>
          <Chip color="accent">VideoStreamElement</Chip>
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
          <Button variant="primary" onPress={() => setMounted((m) => !m)}>
            {mounted ? '卸载播放器' : '挂载播放器'}
          </Button>
          <Button variant="outline" onPress={check}>检查状态</Button>
        </div>
        <div
          ref={hostRef}
          style={{ display: 'grid', gap: 10, minHeight: 60 }}
        >
          {mounted && (
            <div style={{ position: 'relative', width: '100%', aspectRatio: '16 / 9', background: '#05080b', borderRadius: 12, overflow: 'hidden' }}>
              <VideoStreamElement
                ref={playerRef}
                name="stage1-probe"
                mode={pickPlayerMode({})}
                muted
                onStatus={onStatus}
                onMode={onMode}
                onReady={onReady}
                onError={onError}
              />
            </div>
          )}
        </div>
        <pre style={{ margin: '14px 0 0', padding: 12, borderRadius: 10, background: 'var(--surface-2)', fontSize: 11, whiteSpace: 'pre-wrap', color: 'var(--muted)' }}>
{probe}
{events.length ? '\n事件: ' + events.join(' / ') : '\n事件: (无)'}
        </pre>
        <p style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 0 }}>
          说明：本机无 go2rtc 引擎时 ws 连接会失败并显示错误信息，这属正常；本页验证的是挂载/卸载与生命周期，不出画不代表桥接失败。
        </p>
      </Card>
    </main>
  );
}
