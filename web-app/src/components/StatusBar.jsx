import React, { useEffect, useState } from 'react';
import { useApp } from '../state/AppContext.jsx';
import { IconLock } from './Icons.jsx';

export default function StatusBar({ onlineCount = 0, totalCount = 0, streamCount = 0 }) {
  const { state } = useApp();
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const clock = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n) => String(n).padStart(2, '0')).join(':');

  return (
    <footer className="status-bar">
      <span className="privacy"><IconLock size={12} />视频流仅监听 127.0.0.1，不会暴露到局域网</span>
      <span className="status-right">
        <span className="status-ok">● {onlineCount} / {totalCount} 在线</span>
        <span className="status-sep" />
        <span>{streamCount} 路视频</span>
        <span className="status-sep" />
        <span className="mono">{clock}</span>
      </span>
    </footer>
  );
}
