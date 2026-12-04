import React from 'react';
import { Button } from '@heroui/react';

export default function ErrorHelp({ info, cameraName = '', onClose, onRetry, onRelogin, onDiagnose, diagnosing = false }) {
  if (!info) return null;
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
        <ol className="help-steps">{info.steps.map((step) => <li key={step}>{step}</li>)}</ol>
        {info.raw && (
          <details className="help-tech">
            <summary>技术详情（反馈时可附上）</summary>
            <pre>{info.raw.slice(0, 600)}</pre>
          </details>
        )}
        <div className="help-actions">
          {onRelogin ? (
            <Button size="sm" variant="primary" onPress={onRelogin}>重新扫码</Button>
          ) : onRetry ? (
            <Button size="sm" variant="primary" onPress={onRetry}>重试</Button>
          ) : null}
          {onDiagnose && <Button size="sm" variant="outline" isPending={diagnosing} onPress={onDiagnose}>复制诊断信息</Button>}
          <Button size="sm" variant="ghost" onPress={onClose}>知道了</Button>
        </div>
      </div>
    </div>
  );
}
