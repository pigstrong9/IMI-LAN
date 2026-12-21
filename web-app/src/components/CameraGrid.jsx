import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import CameraCard from './CameraCard.jsx';
import { IconCamera } from './Icons.jsx';
import { useApp } from '../state/AppContext.jsx';
import { usePhoneLayout } from '../state/useAppFeatures.js';
import { CARD_BAR_H, gridCardMetrics, gridRows, layoutSpec } from '../lib/layout.js';

/** Wall grid: pick the column count that keeps cells closest to 16:9 AND avoids
 *  empty slots (4 cameras -> 2x2, 6 -> 3x2, 4 on a portrait phone -> 1x4). */
function autoColumns(count, width, height) {
  if (count <= 1) return 1;
  if (!width || !height) return Math.ceil(Math.sqrt(count));
  let best = 1;
  let bestScore = Infinity;
  for (let c = 1; c <= count; c += 1) {
    const rows = Math.ceil(count / c);
    const cellAr = (width / c) / (height / rows);
    const empty = c * rows - count;
    // 0.3 per empty cell: a slightly off ratio beats leaving holes in the wall.
    const score = Math.abs(Math.log(cellAr / (16 / 9))) + empty * 0.3;
    if (score < bestScore - 1e-6) { bestScore = score; best = c; }
  }
  return best;
}

export default function CameraGrid({ cameras, layout, wall = false, onOpen, onOpenPtz, onAdd, onCardState, onDelete, onQuality, onToggleLens, demo = false, recordingNames }) {
  const { state } = useApp();
  const phone = usePhoneLayout();
  const spec = layoutSpec(layout);
  const [hostSize, setHostSize] = useState({ w: 0, h: 0 });
  const cols = wall ? autoColumns(cameras.length, hostSize.w, hostSize.h) : spec.cols;
  const rows = wall ? Math.ceil(cameras.length / Math.max(1, cols)) : gridRows(spec, cameras.length);
  const box = state.settings.box || '16:9';
  const fit = (state.settings.display || 'fill') === 'fit' && box !== 'auto';
  const ar = box === '4:3' ? 4 / 3 : 16 / 9;
  const hostRef = useRef(null);
  const [fitW, setFitW] = useState(0);

  // Wall mode needs the grid's own box to choose a column count.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const measure = () => setHostSize({ w: host.clientWidth, h: host.clientHeight });
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(host);
    window.addEventListener('resize', measure);
    return () => { ro?.disconnect(); window.removeEventListener('resize', measure); };
  }, [wall, cameras.length]);

  // Legacy fitGrid: keep the media at the chosen ratio and centre the grid.
  useEffect(() => {
    if (!fit) { setFitW(0); return undefined; }
    const host = hostRef.current;
    if (!host) return undefined;
    const calc = () => {
      const W = host.clientWidth;
      const H = host.clientHeight;
      if (!W || !H) return;
      const gap = wall ? 6 : 14;
      const rowCount = gridRows(spec, cameras.length);
      // no-pin floats the card bar over the video (absolute), so reserve nothing.
      const barH = (wall || state.settings.pinCardControls === false) ? 0 : CARD_BAR_H;
      const { width } = gridCardMetrics(W, H, cols, rowCount, gap, ar, barH);
      setFitW(width);
    };
    calc();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(calc) : null;
    ro?.observe(host);
    window.addEventListener('resize', calc);
    return () => { ro?.disconnect(); window.removeEventListener('resize', calc); };
  }, [fit, ar, cols, spec, cameras.length, wall, state.settings.pinCardControls]);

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
      className={`camera-grid${!wall && spec.limit ? ' fixed-slots' : ''}${fit ? ' fit' : ''}`}
      data-layout={layout}
      data-fit={fit ? box : ''}
      style={{
        '--grid-cols': cols,
        '--grid-rows': rows,
        '--card-ar': ar,
        ...(fit && fitW ? { gridTemplateColumns: `repeat(${cols}, ${fitW}px)` } : null),
        // 墙模式：列数/行数直接内联，别让旧样式表或「适应」设置把拼接拆开。
        ...(wall ? {
          display: 'grid',
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
          gap: '4px',
          padding: 0,
          overflow: 'hidden',
        } : null),
      }}
    >
      {cameras.map((cam) => (
        <CameraCard
          key={cam.name}
          camera={cam}
          compact={layout !== '1x1'}
          wall={wall}
          onOpen={onOpen}
          onOpenPtz={onOpenPtz}
          onStateChange={onCardState}
          onDelete={onDelete}
          onQuality={onQuality}
          onToggleLens={onToggleLens}
          recording={!!recordingNames?.has?.(cam.name)}
          demo={demo}
        />
      ))}
    </div>
  );
}
