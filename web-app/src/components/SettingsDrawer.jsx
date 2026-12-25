import React, { useEffect, useState } from 'react';
import { Button, Switch } from '@heroui/react';
import { useApp } from '../state/AppContext.jsx';
import { HAS_SHELL, PREFER_SD, IS_PHONE, IMI_WIN } from '../lib/platform.js';
import { copyText, maskUser } from '../lib/utils.js';
import { appVersion, ISSUES_PAGE, mirrorUrl, openExternal, openReleases, PROJECT_PAGE } from '../lib/update.js';
import {
  HAS_NATIVE_UPDATE, nativeCheck, nativeDownloadAndInstall,
  nativeInstallPending, nativeOpenUnknownSources, nativeStatus,
} from '../lib/nativeUpdate.js';
import { copyDiagnostic } from '../lib/diagnostics.js';
import { formatBytes } from '../lib/storage.js';
import { THEME_ORDER } from '../lib/theme.js';
import { useFocusTrap } from '../state/useAppFeatures.js';
import { LAYOUT_ICONS, IconRefresh } from './Icons.jsx';
import RecordingPanel from './RecordingPanel.jsx';
import { recordingSupport } from '../lib/recording.js';
import { LAYOUT_KEYS, LAYOUT_LABELS } from '../lib/layout.js';

const TABS = [
  { key: 'display', label: '显示' },
  { key: 'ptz', label: '云台' },
  { key: 'more', label: '其他' },
  { key: 'about', label: '关于' },
];

/**
 * HeroUI v3 switches are compound: a bare <Switch/> renders an empty field and
 * nothing visible. Always render Control + Thumb inside Content.
 */
function Toggle({ label, checked, onChange }) {
  return (
    <Switch size="sm" isSelected={!!checked} onChange={onChange} aria-label={label}>
      <Switch.Content>
        <Switch.Control>
          <Switch.Thumb />
        </Switch.Control>
      </Switch.Content>
    </Switch>
  );
}

function Seg({ value, options, onChange, label }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" className={value === v ? 'on' : ''} onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}

function Section({ title, children, hint, className = '' }) {
  return (
    <section className={`set-sec${className ? ` ${className}` : ''}`}>
      {title && <label className="set-label">{title}</label>}
      {children}
      {hint && <p className="set-hint">{hint}</p>}
    </section>
  );
}

/** 安卓应用内更新：状态由原生桥（window.IMIUpdate）轮询而来。 */
function NativeUpdateControl({ st }) {
  const state = st?.state || 'idle';
  if (state === 'checking') return <span className="muted small">正在检查…</span>;
  if (state === 'downloading') {
    const pct = Math.round((st.progress || 0) * 100);
    const src = (st.source || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
    return <span className="muted small">正在下载 {pct}%{src ? `（${src}）` : ''}</span>;
  }
  if (state === 'verifying') return <span className="muted small">正在校验安装包…</span>;
  if (state === 'ready') {
    return <button type="button" className="link-btn" onClick={() => nativeInstallPending()}>已打开安装界面 · 重试</button>;
  }
  if (state === 'failed') {
    if (st.kind === 'unknown_sources') {
      return <button type="button" className="link-btn" onClick={() => nativeOpenUnknownSources()}>去授权「安装未知应用」</button>;
    }
    if (st.kind === 'install') {
      return <button type="button" className="link-btn" onClick={() => nativeInstallPending()}>重试安装</button>;
    }
    if (st.kind === 'integrity' || st.kind === 'download') {
      return (
        <span>
          <button type="button" className="link-btn" onClick={() => nativeCheck(true)}>重新检查</button>
          <button type="button" className="link-btn" data-external="1" onClick={() => openReleases()}>下载页</button>
        </span>
      );
    }
    return <button type="button" className="link-btn" onClick={() => nativeCheck(true)}>重试</button>;
  }
  if (state === 'available') {
    return <button type="button" className="link-btn" onClick={() => nativeDownloadAndInstall()}>下载并安装 v{st.version}</button>;
  }
  if (state === 'uptodate') {
    return <button type="button" className="link-btn" onClick={() => nativeCheck(true)}>已是最新 · 再检查</button>;
  }
  return <button type="button" className="link-btn" onClick={() => nativeCheck(true)}>点击检查</button>;
}

export default function SettingsDrawer({ onClose, onSort, onReimport, onClear, onQuality, onTranscode, transcodeOn, onCheckUpdate, onRelogin, updateInfo, onOpenRecording }) {
  const { state, dispatch, applyTheme, toast } = useApp();
  const [tab, setTab] = useState(state.settings.setTab || 'display');
  const recording = recordingSupport();
  const tabs = recording ? [...TABS.slice(0, 3), { key: 'recording', label: '录像' }, TABS[3]] : TABS;
  const s = state.settings;
  const patch = (p) => dispatch({ type: 'settings', patch: p });
  const [pwd, setPwd] = useState({ cur: '', next: '', confirm: '', busy: false });
  const [diagnosing, setDiagnosing] = useState(false);

  // Android in-app update: poll the native bridge while the drawer is open.
  // Downloading continues in the shell even if this drawer is closed.
  const [nativeState, setNativeState] = useState(() => (HAS_NATIVE_UPDATE ? nativeStatus() : null));
  useEffect(() => {
    if (!HAS_NATIVE_UPDATE) return undefined;
    let lastKey = '';
    const tick = () => {
      const st = nativeStatus();
      const key = st ? JSON.stringify(st) : '';
      if (key !== lastKey) {
        lastKey = key;
        setNativeState(st);
      }
    };
    tick();
    const timer = setInterval(tick, 600);
    // 「安装未知应用」授权回来：文件已在校验通过，直接续上安装
    const onResume = () => {
      const st = nativeStatus();
      if (st?.state === 'failed' && st.kind === 'unknown_sources') nativeInstallPending();
      tick();
    };
    window.addEventListener('imi-resume', onResume);
    return () => {
      clearInterval(timer);
      window.removeEventListener('imi-resume', onResume);
    };
  }, []);
  const doDiagnose = async () => {
    if (diagnosing) return;
    setDiagnosing(true);
    await copyDiagnostic(state, toast);
    setDiagnosing(false);
  };
  const changePassword = async () => {
    if (pwd.busy) return;
    if (!pwd.cur) { toast('请输入当前密码', true); return; }
    if (pwd.next.length < 6) { toast('新密码至少 6 位', true); return; }
    if (pwd.next !== pwd.confirm) { toast('两次输入的新密码不一致', true); return; }
    setPwd((p) => ({ ...p, busy: true }));
    try {
      const res = await fetch('/__imi/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current: pwd.cur, next: pwd.next }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        toast(text || `修改失败（HTTP ${res.status}）`, true);
        setPwd((p) => ({ ...p, busy: false }));
        return;
      }
      setPwd({ cur: '', next: '', confirm: '', busy: false });
      toast('访问密码已修改，其它设备需要重新登录');
    } catch {
      setPwd((p) => ({ ...p, busy: false }));
      toast('修改失败，请检查网络', true);
    }
  };
  const drawerRef = React.useRef(null);
  useFocusTrap(true, drawerRef, onClose);

  // Merge display (fill/fit) + box (auto/16:9/4:3) into a single 4-way choice
  // while keeping the existing storage fields intact.
  const box = s.box || '16:9';
  const fillMode = (s.display || 'fill') === 'fill'
    ? 'fill'
    : (box === 'auto' ? 'fit-auto' : box === '4:3' ? 'fit-4:3' : 'fit-16:9');
  const setFillMode = (v) => {
    if (v === 'fill') patch({ display: 'fill' });
    else if (v === 'fit-auto') patch({ display: 'fit', box: 'auto' });
    else if (v === 'fit-4:3') patch({ display: 'fit', box: '4:3' });
    else patch({ display: 'fit', box: '16:9' });
  };
  const fillHint = {
    fill: '铺满：填满窗口不留黑边，边缘可能裁切',
    'fit-auto': '完整：保留整幅画面不裁切，随窗口自适应',
    'fit-16:9': '16:9：保留整幅画面，按 16:9 比例居中显示',
    'fit-4:3': '4:3：保留整幅画面，按 4:3 比例居中显示',
  }[fillMode];

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div ref={drawerRef} className="settings-drawer" role="dialog" aria-modal="true" aria-label="设置" data-testid="settings-drawer">
        <div className="drawer-head">
          <h2>设置</h2>
          <Button isIconOnly variant="ghost" size="sm" aria-label="关闭" onPress={onClose}>✕</Button>
        </div>
        <div className="set-tabs" role="tablist">
          {tabs.map((t) => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key}
              className={tab === t.key ? 'on' : ''} onClick={() => { setTab(t.key); patch({ setTab: t.key }); }}>
              {t.label}
            </button>
          ))}
        </div>

        <div className="drawer-body">
          {tab === 'display' && <>
            <Section title="外观">
              <Seg label="主题模式" value={s.theme}
                options={THEME_ORDER.map((m) => [m, { auto: '自动', light: '亮色', dark: '暗色' }[m]])}
                onChange={applyTheme} />
              <p className="set-hint">{s.theme === 'auto' ? '自动：跟随系统深色模式' : s.theme === 'light' ? '始终亮色' : '始终暗色'}</p>
            </Section>
            <Section title="窗口数量" className="desk-only">
              <div className="layout-tiles">
                {LAYOUT_KEYS.map((key) => {
                  const Ico = LAYOUT_ICONS[key];
                  return (
                    <button key={key} type="button" className={s.layout === key ? 'on' : ''} data-layout={key}
                      onClick={() => patch({ layout: key, gridLayout: key })}>
                      <Ico size={18} /><span>{LAYOUT_LABELS[key]}</span>
                    </button>
                  );
                })}
              </div>
            </Section>
            <Section title="画面填充">
              <Seg label="画面填充" value={fillMode}
                options={[
                  ['fill', '铺满'],
                  ['fit-auto', '完整'],
                  ['fit-16:9', '16:9'],
                  ['fit-4:3', '4:3'],
                ]}
                onChange={setFillMode} />
              <p className="set-hint">{fillHint}</p>
            </Section>
            <Section>
              <div className="settings-row"><span>小窗口常显标题和工具栏</span>
                <Toggle label="小窗口常显标题和工具栏" checked={s.pinCardControls !== false}
                  onChange={(v) => patch({ pinCardControls: v })} />
              </div>
            </Section>
            <Section title="摄像头顺序">
              <Button variant="outline" size="sm" onPress={onSort}>调整顺序</Button>
            </Section>
            <Section title="默认画质" hint="网格默认走子码流，省内存和带宽；大屏可单独覆盖">
              <Seg label="默认画质" value={s.quality} options={[['sd','流畅'],['hd','高清']]}
                onChange={(v) => onQuality ? onQuality(v) : patch({ quality: v })} />
            </Section>
            {state.gateway && !HAS_SHELL && (
              <Section title="服务端转码" hint="仅对无法解码 H.265 的浏览器生效：NAS 实时转为 H.264；支持 H.265 的设备仍直连，不额外占用 CPU。会增加 NAS 的 CPU/内存占用。">
                <div className="settings-row"><span>H.265 转 H.264</span>
                  <Toggle label="服务端转码" checked={!!transcodeOn} onChange={(v) => onTranscode?.(v)} />
                </div>
              </Section>
            )}
          </>}

          {tab === 'ptz' && <>
            <Section title="方向反转" hint="吸顶吊装一般选「全反」">
              <Seg label="方向反转" value={s.ptzFlip || 'none'}
                options={[['none','正常'],['h','左右反'],['v','上下反'],['hv','全反']]}
                onChange={(v) => patch({ ptzFlip: v })} />
            </Section>
            <Section title="轻点步长" hint="按住不动会持续转；档位越大松手后多转一段">
              <Seg label="轻点步长" value={String(s.ptzStep || 1)}
                options={[['1','小'],['2','中'],['3','大']]}
                onChange={(v) => patch({ ptzStep: Number(v) })} />
            </Section>
            <p className="muted small">只对支持云台的机型生效。</p>
          </>}

          {tab === 'about' && <>
            <div className="settings-list">
              <div className="settings-row">
                <span>检查更新</span>
                {HAS_NATIVE_UPDATE ? (
                  <NativeUpdateControl st={nativeState} />
                ) : updateInfo?.available && IMI_WIN && updateInfo.downloadUrl ? (
                  // 桌面端：直接交给系统浏览器下载本平台安装包（Win .exe / mac .dmg，
                  // 走 gh-proxy 镜像），省掉「打开 Release 页 → 再找资产」这一步。
                  <button type="button" className="link-btn" data-external="1"
                    title={`将在浏览器中下载 ${updateInfo.downloadName || '安装包'}（镜像加速）`}
                    onClick={() => openExternal(mirrorUrl(updateInfo.downloadUrl))}>
                    下载 {updateInfo.tag}{updateInfo.downloadSize > 0 ? ` · ${formatBytes(updateInfo.downloadSize)}` : ''}
                  </button>
                ) : updateInfo?.available ? (
                  <button type="button" className="link-btn" data-external="1" onClick={() => openReleases(updateInfo.url)}>
                    发现新版 {updateInfo.tag} · 查看
                  </button>
                ) : updateInfo?.fallback ? (
                  <button type="button" className="link-btn" data-external="1" onClick={() => openReleases(updateInfo.url)}>
                    查看发布页
                  </button>
                ) : (
                  <button type="button" className="link-btn" onClick={() => (onCheckUpdate ? onCheckUpdate() : toast('当前环境无法检查更新', true))}>
                    点击检查
                  </button>
                )}
              </div>
              {HAS_NATIVE_UPDATE && nativeState?.state === 'failed' && nativeState.detail && (
                <p className="set-hint">{nativeState.detail}</p>
              )}
              <div className="settings-row"><span>应用版本</span><span className="mono">{appVersion() || '—'}</span></div>
              <div className="settings-row">
                <span>GitHub 项目</span>
                <button type="button" className="link-btn" data-external="1" onClick={() => openExternal(PROJECT_PAGE)}>打开主页</button>
              </div>
              <div className="settings-row">
                <span>问题反馈</span>
                <button type="button" className="link-btn" data-external="1" title="建议先复制诊断信息再提交" onClick={() => openExternal(ISSUES_PAGE)}>提交 Issue</button>
              </div>
              <div className="settings-row">
                <span>引擎状态</span>
                <span className={state.engineOK ? 'engine-ok' : 'muted'}>{state.engineOK ? '已连接' : '正在连接…'}</span>
              </div>
              <div className="settings-row">
                <span>问题诊断</span>
                <button type="button" className="link-btn" disabled={diagnosing} onClick={doDiagnose}>
                  {diagnosing ? '正在生成…' : '复制诊断信息'}
                </button>
              </div>
              <div className="settings-row"><span>引擎版本</span>
                <button type="button" className="link-btn mono" onClick={() => copyText(String(state.engine || ''), toast)}>GO2RTC {state.engine || '—'}</button>
              </div>
            </div>
          </>}

          {tab === 'recording' && recording && (
            <RecordingPanel support={recording} onOpenFiles={onOpenRecording} />
          )}

          {tab === 'more' && <>
            <div className="settings-list">
              <div className="settings-row"><span>当前账号</span>
                <button type="button" className="link-btn" onClick={() => copyText(state.user, toast)}>{maskUser(state.user)}</button>
              </div>
              <div className="settings-row"><span>账号区域</span>
                <button type="button" className="link-btn" onClick={() => copyText(state.region, toast)}>{{ cn: '中国大陆', hk: '中国香港', de: '欧洲', i2: '印度', ru: '俄罗斯', sg: '新加坡', us: '美国' }[state.region] || state.region}</button>
              </div>
              <div className="settings-row"><span>过滤门铃/电池设备</span>
                <Toggle label="过滤门铃/电池设备" checked={s.hideBattery !== false}
                  onChange={(v) => patch({ hideBattery: v })} />
              </div>
              <div className="settings-row"><span>后台保持连接</span>
                <Toggle label="后台保持连接" checked={!!s.keepAlive}
                  onChange={(v) => patch({ keepAlive: v })} />
              </div>
              <div className="settings-row"><span>后台 2 分钟后休眠</span>
                <Toggle label="后台 2 分钟后休眠" checked={s.bgSleep !== false}
                  onChange={(v) => patch({ bgSleep: v })} />
              </div>
              {!HAS_SHELL && <>
                <div className="settings-row"><span>MSE 播放（实验）</span>
                  <Toggle label="MSE 播放（实验）" checked={!!s.forceMse}
                    onChange={(v) => patch({ forceMse: v })} />
                </div>
                <p className="set-hint">关闭 WebRTC，只用 MSE 播放（切换后画面会自动重连）；用于对比首屏速度与延迟，如遇卡顿/延迟变大可关闭。</p>
              </>}
              {HAS_SHELL && <div className="settings-row"><span>屏幕常亮</span>
                <Toggle label="屏幕常亮" checked={s.keepScreen !== false}
                  onChange={(v) => patch({ keepScreen: v })} />
              </div>}
              <div className="settings-row"><span>自动刷新回看时间轴</span>
                <Toggle label="自动刷新回看时间轴" checked={!!s.timelineAutoRefresh}
                  onChange={(v) => patch({ timelineAutoRefresh: v })} />
              </div>
              <p className="set-hint">开启后每 5 分钟刷新一次；默认关闭，仍可在回看里手动刷新。</p>
              {!IS_PHONE && <>
                <div className="settings-row"><span>界面缩放</span>
                  <Seg label="界面缩放" value={String(s.uiScale || 0)} onChange={(v) => patch({ uiScale: Number(v) })}
                    options={[['0', '自动'], ['1', '100%'], ['1.1', '110%'], ['1.15', '115%'], ['1.25', '125%']]} />
                </div>
                <p className="set-hint">自动：平板默认 115%，其它设备 100%；手动选择会整体放大文字、按钮、间距和画面。</p>
              </>}
            </div>
            {state.gateway && !HAS_SHELL && (
              <Section title="访问密码" hint="修改后，其它已登录设备需要重新输入密码。">
                <div className="pwd-form">
                  <input type="password" placeholder="当前密码" autoComplete="current-password"
                    value={pwd.cur} onChange={(e) => setPwd((p) => ({ ...p, cur: e.target.value }))} />
                  <input type="password" placeholder="新密码（至少 6 位）" autoComplete="new-password"
                    value={pwd.next} onChange={(e) => setPwd((p) => ({ ...p, next: e.target.value }))} />
                  <input type="password" placeholder="确认新密码" autoComplete="new-password"
                    value={pwd.confirm} onChange={(e) => setPwd((p) => ({ ...p, confirm: e.target.value }))} />
                  <div className="pwd-actions">
                    <Button size="sm" variant="outline" isDisabled={pwd.busy} onPress={changePassword}>修改密码</Button>
                  </div>
                </div>
              </Section>
            )}
            <div className="settings-actions">
              <Button variant="outline" size="sm" onPress={onReimport}><IconRefresh size={14} />重新读取设备</Button>
              <Button variant="danger" size="sm" onPress={onClear}>清空所有摄像头</Button>
              {onRelogin && <Button variant="outline" size="sm" onPress={onRelogin}>切换账号 / 重新登录</Button>}
            </div>
            {PREFER_SD && <p className="muted small">安卓版默认走子码流，更省电。</p>}
          </>}
        </div>
      </div>
    </div>
  );
}
