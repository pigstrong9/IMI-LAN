import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import CameraCard from './CameraCard.jsx';
import { IconCamera } from './Icons.jsx';
import { useApp } from '../state/AppContext.jsx';
import { gridRows, layoutSpec } from '../lib/layout.js';

export default function CameraGrid({ cameras, layout, onOpen, onOpenPtz, onAdd, onCardState, onDelete, onQuality, demo = false }) {
  const { state } = useApp();
  const spec = layoutSpec(layout);
  const cols = spec.cols;
  const rows = gridRows(spec, cameras.length);
  const box = state.settings.box || '16:9';
  const fit = (state.settings.display || 'fill') === 'fit' && box !== 'auto';
  const ar = box === '4:3' ? 4 / 3 : 16 / 9;
  const hostRef = useRef(null);
  const [fitW, setFitW] = useState(0);

  // Legacy fitGrid: keep the media at the chosen ratio and centre the grid.
  useEffect(() => {
    if (!fit) { setFitW(0); return undefined; }
    const host = hostRef.current;
    if (!host) return undefined;
    const calc = () => {
      const W = host.clientWidth;
      const H = host.clientHeight;
      if (!W || !H) return;
      const gap = 14;
      const bar = 42;
      const rowCount = gridRows(spec, cameras.length);
      const mediaH = (H - gap * (rowCount - 1) - bar * rowCount) / rowCount;
      const byWidth = (W - gap * (cols - 1)) / cols;
      const width = Math.max(160, Math.floor(Math.min(byWidth, mediaH * ar)));
      setFitW(width);
    };
    calc();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(calc) : null;
    ro?.observe(host);
    window.addEventListener('resize', calc);
    return () => { ro?.disconnect(); window.removeEventListener('resize', calc); };
  }, [fit, ar, cols, spec, cameras.length]);

  if (!cameras.length) {
    return (
      <div className="grid-empty">
        <span className="empty-icon"><IconCamera size={34} /></span>
        <h2>还没有添加摄像头</h2>
        <p>登录设备账号后，会自动读取已绑定的设备列表。<br />视频只在本机与摄像头之间通过局域网传输。</p>
        <Button variant="primary" onPress={onAdd}>登录并添加摄像头</Button>
      </div>
    );
  }

  return (
    <div
      ref={hostRef}
      className={`camera-grid${spec.limit ? ' fixed-slots' : ''}${fit ? ' fit' : ''}`}
      data-layout={layout}
      data-fit={fit ? box : ''}
      style={{
        '--grid-cols': cols,
        '--grid-rows': rows,
        '--card-ar': ar,
        ...(fit && fitW ? { gridTemplateColumns: `repeat(${cols}, ${fitW}px)` } : null),
      }}
    >
      {cameras.map((cam) => (
        <CameraCard
          key={cam.name}
          camera={cam}
          onOpen={onOpen}
          onOpenPtz={onOpenPtz}
          onStateChange={onCardState}
          onDelete={onDelete}
          onQuality={(q) => onQuality?.(cam, q)}
          demo={demo}
        />
      ))}
    </div>
  );
}
