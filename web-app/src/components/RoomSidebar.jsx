import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../state/AppContext.jsx';
import { roomIcon } from './Icons.jsx';
import { roomLabel } from '../lib/rooms.js';
import { formatBytes, storageEstimate } from '../lib/storage.js';

export default function RoomSidebar({ cameras, onSelectRoom }) {
  const { state } = useApp();
  const [estimate, setEstimate] = useState(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const next = await storageEstimate();
      if (alive) setEstimate(next);
    };
    load();
    const t = setInterval(load, 30000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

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

  const usage = estimate?.usage || 0;
  const quota = estimate?.quota || 0;
  const percent = quota > 0 ? Math.min(100, Math.max(0, Math.round((usage / quota) * 100))) : 0;
  const free = quota > 0 ? Math.max(0, quota - usage) : 0;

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
        <div className="storage-card" title="应用在本机的缓存占用，不含另存到下载目录的文件">
          <div className="storage-top">
            <span>本机存储</span>
            <b>{quota > 0 ? `${percent}%` : '—'}</b>
          </div>
          <div className="bar"><i style={{ width: `${percent}%` }} /></div>
          <div className="storage-top storage-second"><span>已用</span><b>{formatBytes(usage)}</b></div>
          <div className="storage-top storage-second"><span>可用</span><b>{quota > 0 ? formatBytes(free) : '—'}</b></div>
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
