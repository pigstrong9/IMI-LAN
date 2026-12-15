import React, { useEffect, useState } from 'react';
import { Button, Spinner } from '@heroui/react';
import { CAN_FIX_FIREWALL } from '../lib/platform.js';

export default function ErrorHelp({ info, cameraName = '', onClose, onRetry, onRelogin, onDiagnose, diagnosing = false }) {
  const [fixing, setFixing] = useState(false);
  const [fixResult, setFixResult] = useState({ ok: false, text: '' });
  // Esc 关闭：aria-modal 弹层不应只能靠鼠标点关闭
  useEffect(() => {
    if (!info) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [info, onClose]);
  if (!info) return null;
  // E-201 在 Windows 桌面版最常见的根因是防火墙拦了摄像头的 UDP 回包。
  // 把修复入口直接放进错误提示，用户不用自己去翻托盘菜单。
  const canFixFirewall = CAN_FIX_FIREWALL && info.code === 'E-201';
  const steps = canFixFirewall
    ? ['先点下方「修复网络权限」，在系统弹窗里允许管理员授权；修好后点「重试」', ...info.steps]
    : info.steps;
  const repairFirewall = async () => {
    setFixing(true);
    setFixResult({ ok: false, text: '' });
    try {
      const ok = await window.IMIWin.repairFirewall();
      setFixResult(ok
        ? { ok: true, text: '已放行局域网，点「重试」看看画面是否恢复。' }
        : { ok: false, text: '没有写入成功：管理员授权可能被取消，或被安全软件拦截。也可以右键托盘图标 →「修复网络权限（管理员）」再试。' });
    } catch {
      setFixResult({ ok: false, text: '修复失败，请右键托盘图标 →「修复网络权限（管理员）」重试。' });
    } finally {
      setFixing(false);
    }
  };
  return (
    <div className="help-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="help-card" role="alertdialog" aria-modal="true" aria-label="问题处理建议" onMouseDown={(e) => e.stopPropagation()}>
        <div className="help-head">
          <span className="help-code mono">{info.code}</span>
          <button type="button" aria-label="关闭" onClick={onClose}>✕</button>
        </div>
        <h3>{info.title}</h3>
        {cameraName && <p className="help-camera">{cameraName}</p>}
        <p className="help-reason">{info.reason}</p>
        <ol className="help-steps">{steps.map((step) => <li key={step}>{step}</li>)}</ol>
        {fixing && (
          <div className="help-fixing" role="status" aria-live="polite">
            <Spinner size="sm" color="current" />
            <span>正在放行局域网，请在系统弹窗中允许管理员授权…</span>
          </div>
        )}
        {fixResult.text && <p className={`help-fix-msg${fixResult.ok ? ' ok' : ''}`}>{fixResult.text}</p>}
        {info.raw && (
          <details className="help-tech">
            <summary>技术详情（反馈时可附上）</summary>
            <pre>{info.raw.slice(0, 600)}</pre>
          </details>
        )}
        <div className="help-actions">
          {canFixFirewall && (
            <Button size="sm" variant="primary" isPending={fixing} onPress={repairFirewall}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : null}
                  {isPending ? '正在修复…' : '修复网络权限'}
                </>
              )}
            </Button>
          )}
          {onRelogin ? (
            <Button size="sm" variant="primary" onPress={onRelogin}>重新扫码</Button>
          ) : onRetry ? (
            <Button size="sm" variant={canFixFirewall ? 'outline' : 'primary'} onPress={onRetry}>重试</Button>
          ) : null}
          {onDiagnose && <Button size="sm" variant="outline" isPending={diagnosing} onPress={onDiagnose}>复制诊断信息</Button>}
          <Button size="sm" variant="ghost" onPress={onClose}>知道了</Button>
        </div>
      </div>
    </div>
  );
}
