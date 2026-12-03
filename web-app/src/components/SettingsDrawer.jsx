import React, { useState } from 'react';
import { Button, Switch } from '@heroui/react';
import { useApp } from '../state/AppContext.jsx';
import { HAS_SHELL, PREFER_SD } from '../lib/platform.js';
import { copyText, maskUser } from '../lib/utils.js';
import { openReleases } from '../lib/update.js';
import { THEME_ORDER } from '../lib/theme.js';
import { useFocusTrap } from '../state/useAppFeatures.js';
import { LAYOUT_ICONS, IconRefresh } from './Icons.jsx';
import { LAYOUT_KEYS, LAYOUT_LABELS } from '../lib/layout.js';

const TABS = [
  { key: 'display', label: '显示' },
  { key: 'ptz', label: '云台' },
  { key: 'more', label: '其他' },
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

function Section({ title, children, hint }) {
  return (
    <section className="set-sec">
      {title && <label className="set-label">{title}</label>}
      {children}
      {hint && <p className="set-hint">{hint}</p>}
    </section>
  );
}

export default function SettingsDrawer({ onClose, onSort, onReimport, onClear, onQuality, onTranscode, transcodeOn, onCheckUpdate, onRelogin, updateInfo }) {
  const { state, dispatch, applyTheme, toast } = useApp();
  const [tab, setTab] = useState(state.settings.setTab || 'display');
  const s = state.settings;
  const patch = (p) => dispatch({ type: 'settings', patch: p });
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
          {TABS.map((t) => (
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
            <Section title="窗口数量">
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

          {tab === 'more' && <>
            <div className="settings-list">
              <div className="settings-row">
                <span>检查更新</span>
                {updateInfo?.available ? (
                  <button type="button" className="link-btn" onClick={() => openReleases(updateInfo.url)}>
                    发现新版 {updateInfo.tag} · 查看
                  </button>
                ) : updateInfo?.fallback ? (
                  <button type="button" className="link-btn" onClick={() => openReleases(updateInfo.url)}>
                    查看发布页
                  </button>
                ) : (
                  <button type="button" className="link-btn" onClick={() => (onCheckUpdate ? onCheckUpdate() : toast('当前环境无法检查更新', true))}>
                    点击检查
                  </button>
                )}
              </div>
              <div className="settings-row">
                <span>引擎状态</span>
                <span className={state.engineOK ? 'engine-ok' : 'muted'}>{state.engineOK ? '已连接' : '正在连接…'}</span>
              </div>
              <div className="settings-row"><span>引擎版本</span>
                <button type="button" className="link-btn mono" onClick={() => copyText(String(state.engine || ''), toast)}>GO2RTC {state.engine || '—'}</button>
              </div>
              <div className="settings-row"><span>当前账号</span>
                <button type="button" className="link-btn" onClick={() => copyText(state.user, toast)}>{maskUser(state.user)}</button>
              </div>
              <div className="settings-row"><span>账号区域</span>
                <button type="button" className="link-btn" onClick={() => copyText(state.region, toast)}>{{ cn: '中国大陆', de: '欧洲', i2: '印度', ru: '俄罗斯', sg: '新加坡', us: '美国' }[state.region] || state.region}</button>
              </div>
              {state.gateway && (
                <div className="settings-row"><span>网关账号</span>
                  <button type="button" className="link-btn" onClick={async () => {
                    try { await fetch('/__imi/logout', { cache: 'no-store' }); } catch { /* noop */ }
                    location.reload();
                  }}>退出登录</button>
                </div>
              )}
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
              {HAS_SHELL && <div className="settings-row"><span>屏幕常亮</span>
                <Toggle label="屏幕常亮" checked={s.keepScreen !== false}
                  onChange={(v) => patch({ keepScreen: v })} />
              </div>}
            </div>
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
