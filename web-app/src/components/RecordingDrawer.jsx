import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@heroui/react';
import { ConfirmDialog } from './Modals.jsx';
import { useApp } from '../state/AppContext.jsx';
import { formatBytes } from '../lib/storage.js';
import {
  deleteRecordingFile,
  fetchRecordingFiles,
  fetchRecordingStatus,
  formatDuration,
  groupRecordingFilesByDate,
  parseSegmentName,
  recordingFileUrl,
} from '../lib/recording.js';

export default function RecordingDrawer({ support, onClose }) {
  const { toast } = useApp();
  const [status, setStatus] = useState(null);
  const [camera, setCamera] = useState('');
  const [files, setFiles] = useState(null);
  const [date, setDate] = useState('');
  const [playFile, setPlayFile] = useState(null);
  const [playError, setPlayError] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let off = false;
    fetchRecordingStatus(support)
      .then((st) => {
        if (off) return;
        setStatus(st);
        const cams = st.cameras || [];
        const first = cams.find((c) => c.enabled) || cams[0];
        if (first) setCamera(first.name);
      })
      .catch((e) => {
        if (!off) toast(e?.message || '读取录像状态失败', true);
      });
    return () => { off = true; };
  }, [support, toast]);

  const loadFiles = useCallback(async (cam, quiet = false) => {
    if (!cam) return;
    try {
      const r = await fetchRecordingFiles(support, cam);
      setFiles(r.files || []);
    } catch (e) {
      if (!quiet) toast(e?.message || '读取录像文件失败', true);
      setFiles([]);
    }
  }, [support, toast]);

  useEffect(() => {
    setFiles(null);
    setDate('');
    if (!camera) return undefined;
    let off = false;
    fetchRecordingFiles(support, camera)
      .then((r) => { if (!off) setFiles(r.files || []); })
      .catch((e) => {
        if (!off) {
          setFiles([]);
          toast(e?.message || '读取录像文件失败', true);
        }
      });
    return () => { off = true; };
  }, [camera, support, toast]);

  const groups = useMemo(() => groupRecordingFilesByDate(files || []), [files]);
  const activeDate = groups.some((g) => g.date === date) ? date : (groups[0]?.date || '');
  const dayFiles = groups.find((g) => g.date === activeDate)?.files || [];

  const remove = useCallback(async () => {
    const name = confirmName;
    setConfirmName('');
    if (!name) return;
    setBusy(true);
    try {
      await deleteRecordingFile(support, camera, name);
      toast('已删除');
      await loadFiles(camera, true);
    } catch (e) {
      toast(e?.message || '删除失败', true);
    } finally {
      setBusy(false);
    }
  }, [camera, confirmName, loadFiles, support, toast]);

  const cams = status?.cameras || [];

  return (
    <>
      <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
        <div className="settings-drawer rec-drawer" role="dialog" aria-modal="true" aria-label="录像文件" data-testid="recording-drawer">
          <div className="drawer-head">
            <h2>录像文件</h2>
            <Button isIconOnly variant="ghost" size="sm" aria-label="关闭" onPress={onClose}>✕</Button>
          </div>
          <div className="drawer-body">
            <div className="rec-block">
              <span className="set-label">摄像头</span>
              <div className="rec-chips">
                {cams.map((c) => (
                  <button key={c.name} type="button" className={camera === c.name ? 'on' : ''}
                    onClick={() => setCamera(c.name)}>{c.name}</button>
                ))}
              </div>
            </div>

            {status && files !== null && groups.length === 0 && (
              <p className="set-hint">还没有录像文件。可在「设置 → 录像」中开启录制。</p>
            )}

            {groups.length > 0 && (
              <div className="rec-block">
                <span className="set-label">日期</span>
                <div className="rec-chips">
                  {groups.map((g) => (
                    <button key={g.date} type="button" className={activeDate === g.date ? 'on' : ''}
                      onClick={() => setDate(g.date)}>{g.date}</button>
                  ))}
                </div>
              </div>
            )}

            {camera && files === null && <p className="set-hint">加载中…</p>}
            {camera && files !== null && groups.length > 0 && dayFiles.length === 0 && (
              <p className="set-hint">该日期没有录像</p>
            )}

            {camera && dayFiles.length > 0 && (
              <div className="rec-file-list">
                {dayFiles.map((f) => {
                  const p = parseSegmentName(f.name);
                  const downloadUrl = recordingFileUrl(support, camera, f.name);
                  return (
                    <div className="rec-file-row" key={f.name}>
                      <div className="rec-file-meta">
                        <b>{p?.time || f.name}</b>
                        <span>{formatBytes(f.size)}</span>
                        {f.duration ? <span>{formatDuration(f.duration)}</span> : null}
                      </div>
                      <div className="rec-actions">
                        <Button size="sm" variant="outline" onPress={() => { setPlayError(false); setPlayFile(f); }}>播放</Button>
                        <a className="rec-download" href={downloadUrl} download={f.name}>下载</a>
                        <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => setConfirmName(f.name)}>删除</Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {playFile && (
        <div className="modal-backdrop rec-play-backdrop"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setPlayFile(null); }}>
          <div className="rec-player" role="dialog" aria-modal="true" aria-label="播放录像">
            <div className="drawer-head">
              <h2>{parseSegmentName(playFile.name)?.time || playFile.name}</h2>
              <Button isIconOnly variant="ghost" size="sm" aria-label="关闭播放" onPress={() => setPlayFile(null)}>✕</Button>
            </div>
            <video
              key={playFile.name}
              controls
              autoPlay
              playsInline
              src={recordingFileUrl(support, camera, playFile.name, { inline: true })}
              onError={() => setPlayError(true)}
            />
            <div className="rec-player-foot">
              {playError && <span className="rec-error">浏览器不支持该编码，请下载后用播放器打开</span>}
              <a className="rec-download" href={recordingFileUrl(support, camera, playFile.name)} download={playFile.name}>下载</a>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        message={confirmName ? `删除录像 ${confirmName}？删除后无法恢复。` : ''}
        onConfirm={remove}
        onCancel={() => setConfirmName('')}
      />
    </>
  );
}
