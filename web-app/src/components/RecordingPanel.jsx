import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Switch } from '@heroui/react';
import { useApp } from '../state/AppContext.jsx';
import { formatBytes } from '../lib/storage.js';
import {
  fetchRecordingSettings,
  fetchRecordingStatus,
  recordingStateText,
  saveRecordingSettings,
} from '../lib/recording.js';

const SEG_OPTIONS = [[60, '1 分钟'], [300, '5 分钟'], [600, '10 分钟'], [1800, '30 分钟']];
const RET_OPTIONS = [[1, '1 天'], [3, '3 天'], [7, '7 天'], [14, '14 天'], [30, '30 天']];
const CAP_OPTIONS = [[0, '不限'], [10, '10 GB'], [50, '50 GB'], [100, '100 GB'], [200, '200 GB']];
const GIB = 1024 ** 3;

function Toggle({ label, checked, onChange, disabled = false }) {
  return (
    <Switch size="sm" isSelected={!!checked} isDisabled={disabled} onChange={onChange} aria-label={label}>
      <Switch.Content>
        <Switch.Control>
          <Switch.Thumb />
        </Switch.Control>
      </Switch.Content>
    </Switch>
  );
}

function Seg({ value, options, onChange, label, disabled = false }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={String(v)} type="button" disabled={disabled} className={value === v ? 'on' : ''}
          onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}

function lastSeg(p) {
  return String(p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';
}

// 把已知的米家设备名随设置一起上报；网关首次拿到 Label 后会固定成中文录像目录名。
function camerasWithLabels(status, meta, override) {
  const out = {};
  for (const c of status?.cameras || []) {
    const label = meta?.[c.name]?.name;
    out[c.name] = { enabled: !!c.enabled, ...(label && label !== c.name ? { label } : {}) };
  }
  if (override && typeof override === 'object') {
    for (const [name, v] of Object.entries(override)) {
      const obj = typeof v === 'object' && v ? v : { enabled: !!v };
      out[name] = { ...(out[name] || {}), ...obj };
    }
  }
  return out;
}

export default function RecordingPanel({ support, onOpenFiles }) {
  const { toast, state } = useApp();
  // 网关返回的摄像头名是流名（cam_<did>），界面统一展示米家设备中文名
  const displayName = (stream) => state?.meta?.[stream]?.name || stream;
  // support 是父组件每次渲染新建的对象，不能直接进 effect 依赖，否则面板会被反复重建/重复请求
  const supportRef = useRef(support);
  supportRef.current = support;
  const supportKey = `${support?.base || ''}|${support?.desktop ? 'd' : 'g'}`;
  const [status, setStatus] = useState(null);
  const [settings, setSettings] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const statusRef = useRef(null);
  statusRef.current = status;
  const metaRef = useRef({});
  metaRef.current = state?.meta || {};

  const reload = useCallback(async (quiet = false) => {
    try {
      const [st, se] = await Promise.all([
        fetchRecordingStatus(supportRef.current),
        fetchRecordingSettings(supportRef.current),
      ]);
      setStatus(st);
      setSettings(se);
      setError('');
    } catch (e) {
      if (!quiet) setError(e?.message || '读取录像状态失败');
    }
  }, [supportKey]);

  useEffect(() => {
    let off = false;
    const load = async (quiet = false) => {
      try {
        const [st, se] = await Promise.all([
          fetchRecordingStatus(supportRef.current),
          fetchRecordingSettings(supportRef.current),
        ]);
        if (off) return;
        setStatus(st);
        setSettings(se);
        setError('');
      } catch (e) {
        if (!off && !quiet) setError(e?.message || '读取录像状态失败');
      }
    };
    load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') load(true);
    }, 15000);
    return () => { off = true; clearInterval(timer); };
  }, [supportKey]);

  const apply = useCallback(async (patch) => {
    if (busy) return;
    setBusy(true);
    try {
      // 每次保存都顺带上报摄像头中文名，网关首次拿到后固定为中文录像目录
      const merged = camerasWithLabels(statusRef.current, metaRef.current, patch.cameras);
      const body = Object.keys(merged).length ? { ...patch, cameras: merged } : { ...patch };
      await saveRecordingSettings(supportRef.current, body);
      toast('已保存');
      await reload(true);
    } catch (e) {
      toast(e?.message || '保存失败', true);
    } finally {
      setBusy(false);
    }
  }, [busy, reload, toast]);

  const pickDesktopDir = useCallback(async () => {
    const api = window.imiDesktopRecording;
    if (!api?.pickDir) return;
    try {
      const dir = await api.pickDir();
      if (dir) await apply({ dir });
    } catch (e) {
      toast(e?.message || '选择文件夹失败', true);
    }
  }, [apply, toast]);

  if (error && !status) {
    return (
      <div className="rec-panel">
        <p className="rec-error">{error}</p>
        <Button size="sm" variant="outline" onPress={() => reload()}>重试</Button>
      </div>
    );
  }
  if (!status || !settings) {
    return <div className="rec-panel"><p className="set-hint">正在读取录像状态…</p></div>;
  }

  const s = settings;
  const dirs = status.dirs || s.candidates || [];
  const currentDir = status.dir || s.effective_dir || '';
  const noDir = !support.desktop && dirs.length === 0;
  const enabledCameras = (status.cameras || []).filter((c) => c.enabled).length;
  const capGb = Math.round((Number(s.max_bytes) || 0) / GIB);
  const capValue = CAP_OPTIONS.some(([v]) => v === capGb) ? capGb : null;

  return (
    <div className="rec-panel" data-testid="recording-panel">
      <section className="set-sec">
        <label className="set-label">状态</label>
        <div className="rec-status">
          <b className={status.enabled && status.dir_writable && !status.disk_low ? 'rec-ok' : ''}>{recordingStateText(status)}</b>
          {error && <span className="rec-error">{error}</span>}
          {status.ffmpeg_version && <span className="rec-meta">{status.ffmpeg_version}</span>}
          {status.ffmpeg_error && <span className="rec-error">{status.ffmpeg_error}</span>}
          <span className="rec-meta">
            已用 {formatBytes(status.usage_bytes)} · 剩余 {formatBytes(status.free_bytes)}
            {status.total_bytes ? ` / 共 ${formatBytes(status.total_bytes)}` : ''}
          </span>
          {status.dir_error && <span className="rec-error">{status.dir_error}</span>}
        </div>
      </section>

      <section className="set-sec">
        <div className="settings-row">
          <span>启用连续录像</span>
          <Toggle label="启用连续录像" checked={s.enabled} disabled={busy || noDir}
            onChange={(v) => apply({ enabled: !!v })} />
        </div>
        <p className="set-hint">
          {noDir
            ? '还没有可用的共享文件夹，请先在飞牛应用中心为 IMI-LAN 授权共享文件夹（见下方「保存位置」）。'
            : '开启后，选中的摄像头会持续分段录制并保存到所选目录；关闭后立即停止。'}
        </p>
      </section>

      <section className="set-sec">
        <label className="set-label">保存位置</label>
        {support.desktop ? (
          <div className="rec-dir-desktop">
            <span className="rec-meta rec-dir-path">{currentDir || '未设置'}</span>
            {window.imiDesktopRecording?.pickDir && (
              <Button size="sm" variant="outline" isDisabled={busy} onPress={pickDesktopDir}>选择文件夹…</Button>
            )}
          </div>
        ) : dirs.length === 0 ? (
          <div className="rec-dir-guide" data-testid="rec-dir-guide">
            <b>还没有可用的共享文件夹</b>
            <p>录像不再写入应用数据盘（那里在「文件管理」里看不到，也不好删除）。请先授权一个共享文件夹：</p>
            <ol>
              <li>打开飞牛「应用中心」→ IMI-LAN → 应用设置 / 文件夹授权；</li>
              <li>勾选一个已有共享文件夹，或新建一个（例如「监控录像」）；</li>
              <li>停止并重新启动 IMI-LAN，再回到这里选择该目录。</li>
            </ol>
          </div>
        ) : (
          <div className="rec-dirs" role="group" aria-label="保存位置">
            {dirs.map((d) => (
              <button key={d.path} type="button" disabled={busy}
                className={`rec-dir-btn${currentDir === d.path ? ' on' : ''}`}
                onClick={() => apply({ dir: d.path })}>
                <b>{d.label}</b>
                <span>{lastSeg(d.path)}</span>
              </button>
            ))}
          </div>
        )}
        <p className="set-hint">
          {support.desktop
            ? '录像仅在应用运行时进行；默认保存在系统「视频/影片」目录下的 IMI-LAN 文件夹。'
            : '录像只保存到已授权的共享文件夹，可在飞牛「文件管理」中直接查看与删除；不再提供应用数据目录。如需更换位置，请在飞牛应用中心授权更多共享文件夹后重启应用。'}
        </p>
      </section>

      <section className="set-sec">
        <div className="settings-row">
          <span>分片时长</span>
          <Seg label="分片时长" disabled={busy} value={s.segment_secs} options={SEG_OPTIONS}
            onChange={(v) => apply({ segment_secs: v })} />
        </div>
        <div className="settings-row">
          <span>保留时间</span>
          <Seg label="保留时间" disabled={busy} value={s.retention_days} options={RET_OPTIONS}
            onChange={(v) => apply({ retention_days: v })} />
        </div>
        <div className="settings-row">
          <span>容量上限</span>
          <Seg label="容量上限" disabled={busy} value={capValue ?? -1} options={CAP_OPTIONS}
            onChange={(v) => apply({ max_bytes: v * GIB })} />
        </div>
        <p className="set-hint">
          超过保留时间或容量上限的最旧分片会被自动清理（正在写入的分片不删）；磁盘剩余空间低于 1 GB 时会自动暂停录像。
        </p>
      </section>

      <section className="set-sec">
        <label className="set-label">摄像头（{enabledCameras}/{status.cameras?.length || 0} 路已启用）</label>
        {(!status.cameras || status.cameras.length === 0) ? (
          <p className="set-hint">还没有检测到可录制的摄像头流。</p>
        ) : (
          <div className="settings-list">
            {status.cameras.map((c) => (
              <div className="settings-row rec-cam-row" key={c.name}>
                <div className="rec-cam-info">
                  <b title={c.name}>{displayName(c.name)}</b>
                  <span className="rec-meta">{c.state === 'recording' ? '录制中' : c.last_error || (c.enabled ? '等待中' : '未启用')}</span>
                </div>
                <Toggle label={`录制 ${displayName(c.name)}`} checked={c.enabled} disabled={busy}
                  onChange={(v) => apply({ cameras: { [c.name]: { enabled: !!v, label: displayName(c.name) } } })} />
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="settings-actions">
        <Button size="sm" variant="outline" onPress={onOpenFiles}>查看录像文件</Button>
        <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => reload()}>刷新状态</Button>
      </div>
    </div>
  );
}
