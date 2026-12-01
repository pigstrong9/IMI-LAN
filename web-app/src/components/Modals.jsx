import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import { useApp } from '../state/AppContext.jsx';
import { useFocusTrap } from '../state/useAppFeatures.js';
import { QR_ORIGIN, wakeHelper, PREFER_SD } from '../lib/platform.js';
import { isBatteryModel } from '../lib/utils.js';
import { withSubtype } from '../lib/quality.js';

const REGIONS = [
  ['cn', '中国大陆'], ['de', '欧洲'], ['i2', '印度'],
  ['ru', '俄罗斯'], ['sg', '新加坡'], ['us', '美国'],
];

function parseInfo(info) {
  const m = String(info || '').match(/ip:\s*([^,]+),\s*mac:\s*(.+)/i);
  return { ip: m ? m[1].trim() : '', mac: m ? m[2].trim() : '' };
}

function sourceFields(source) {
  const url = source?.url || '';
  let did = '', model = '', host = '';
  try {
    const u = new URL(url);
    did = u.searchParams.get('did') || '';
    model = u.searchParams.get('model') || '';
    host = u.hostname || '';
  } catch { /* malformed */ }
  if (!host) {
    const m = url.match(/@([^/?]+)/);
    if (m) host = m[1];
  }
  const { ip, mac } = parseInfo(source?.info);
  const streamName = did ? `cam_${did}` : `cam_${Math.abs(hash(url)).toString(36)}`;
  return { url, did, model, ip: ip || host, mac, streamName };
}

function hash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
}

/* ---------------- Confirm dialog ---------------- */
export function ConfirmDialog({ message, onConfirm, onCancel }) {
  const ref = useRef(null);
  useFocusTrap(!!message, ref, onCancel);
  if (!message) return null;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel?.(); }}>
      <div ref={ref} className="modal-card confirm-card" role="alertdialog" aria-modal="true">
        <p>{message}</p>
        <div className="confirm-actions">
          <Button variant="ghost" onPress={onCancel}>取消</Button>
          <Button variant="danger" onPress={onConfirm}>确定</Button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Sort modal ---------------- */
export function SortModal({ cameras, order, onSave, onClose, meta }) {
  const [list, setList] = useState(() => {
    const rank = new Map((order || []).map((n, i) => [n, i]));
    return [...cameras].sort((a, b) => (rank.get(a.name) ?? 999) - (rank.get(b.name) ?? 999));
  });
  const [drag, setDrag] = useState(null);
  const ref = useRef(null);
  useFocusTrap(true, ref, onClose);
  const move = (i, delta) => {
    setList((cur) => {
      const next = [...cur];
      const j = i + delta;
      if (j < 0 || j >= next.length) return cur;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  };
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div ref={ref} className="modal-card sort-card" role="dialog" aria-modal="true" aria-label="调整摄像头顺序">
        <div className="sort-head"><div><p className="eyebrow">全部房间</p><h2>调整摄像头顺序</h2></div>
          <Button isIconOnly variant="ghost" size="sm" aria-label="关闭" onPress={onClose}>✕</Button></div>
        <p className="muted small">拖动行，或点箭头上下移动；顺序立即保存。</p>
        <div className="sort-list">
          {list.map((cam, i) => (
            <div key={cam.name} className={`sort-row${drag === i ? ' drag' : ''}`} draggable
              onDragStart={() => setDrag(i)} onDragEnd={() => setDrag(null)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => { if (drag === null || drag === i) return; setList((cur) => { const n = [...cur]; const [x] = n.splice(drag, 1); n.splice(i, 0, x); return n; }); setDrag(null); }}>
              <span className="sort-grip">⠿</span>
              <b>{meta?.[cam.name]?.name || cam.name}</b>
              <span className="sort-arrows">
                <button type="button" aria-label="上移" disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                <button type="button" aria-label="下移" disabled={i === list.length - 1} onClick={() => move(i, 1)}>↓</button>
              </span>
            </div>
          ))}
        </div>
        <Button variant="primary" onPress={() => onSave?.(list.map((c) => c.name))}>完成</Button>
      </div>
    </div>
  );
}

/* ---------------- Add camera / login modal ---------------- */
async function qrApi(path) {
  await wakeHelper();
  const res = await fetch(QR_ORIGIN + path, { cache: 'no-store' });
  if (!res.ok) {
    let body = ''; try { body = await res.text(); } catch {}
    throw new Error(body || `HTTP ${res.status}`);
  }
  return res.json();
}

export function AddCameraModal({ onClose, onDone }) {
  const { toast, state, dispatch } = useApp();
  const [step, setStep] = useState('login'); // login | picker
  const [tab, setTab] = useState('qr');
  const [region, setRegion] = useState(state.region || 'cn');
  const [qr, setQr] = useState({ src: '', status: '正在获取二维码…', error: false, ok: false });
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState(null);
  const [challengeCode, setChallengeCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [devices, setDevices] = useState([]);
  const [selected, setSelected] = useState(() => new Set());
  const [search, setSearch] = useState('');
  const [pickStatus, setPickStatus] = useState('');
  const [pickBusy, setPickBusy] = useState(false);
  const seqRef = useRef(0);
  const timerRef = useRef(0);
  const sidRef = useRef('');
  const ref = useRef(null);
  useFocusTrap(true, ref, onClose);

  const clearTimer = () => { clearTimeout(timerRef.current); timerRef.current = 0; };
  const rememberRegion = (value) => {
    setRegion(value);
    try { localStorage.setItem('imi.region', value); } catch { /* noop */ }
    dispatch({ type: 'patch', patch: { region: value } });
  };
  const rememberUser = (value) => {
    if (!value) return;
    try { localStorage.setItem('imi.user', value); } catch { /* noop */ }
    dispatch({ type: 'patch', patch: { user: value } });
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitEngine = async (timeout = 30000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        const res = await fetch('/api', { cache: 'no-store' });
        if (res.ok) return true;
      } catch { /* starting */ }
      await sleep(1000);
    }
    return false;
  };

  const beginPicker = async (preferredUser = '') => {
    clearTimer();
    seqRef.current += 1;
    setStep('picker');
    setPickBusy(true);
    setDevices([]);
    setSelected(new Set());
    setSearch('');
    setPickStatus('登录成功，正在读取设备…');
    rememberRegion(region);
    try {
      if (!(await waitEngine())) throw new Error('引擎未恢复');
      let uid = preferredUser || '';
      if (!uid) {
        const usersRes = await fetch('/api/xiaomi', { cache: 'no-store' });
        const users = usersRes.ok ? await usersRes.json().catch(() => []) : [];
        const prev = (() => { try { return localStorage.getItem('imi.user') || ''; } catch { return ''; } })();
        if (Array.isArray(users)) uid = users.find((u) => u !== prev) || users[0] || '';
      }
      uid = uid || (() => { try { return localStorage.getItem('imi.user') || ''; } catch { return ''; } })();
      if (!uid) throw new Error('没有读到账号信息');
      rememberUser(uid);

      const res = await fetch(`/api/xiaomi?id=${encodeURIComponent(uid)}&region=${encodeURIComponent(region)}`, { cache: 'no-store' });
      if (res.status === 404) throw new Error('该区域下没有可用摄像头');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => null);
      const sources = Array.isArray(data?.sources) ? data.sources : [];
      const hideBattery = state.settings.hideBattery !== false;
      const rows = sources
        .map((source) => ({ title: source?.name || '未命名摄像头', ...sourceFields(source) }))
        .filter((row) => row.streamName)
        .filter((row) => !hideBattery || !isBatteryModel(row.model))
        .map((row) => ({ ...row, added: !!state.meta[row.streamName] || !!state.streams[row.streamName] }));

      setDevices(rows);
      setSelected(new Set(rows.filter((row) => !row.added).map((row) => row.streamName)));
      setPickStatus(rows.length
        ? (rows.some((row) => !row.added) ? `共 ${rows.length} 个设备，勾选后添加` : '没有可添加的新设备')
        : '这个账号下没有摄像头');
    } catch (e) {
      setPickStatus('读取设备失败：' + (e.message || '未知错误'));
    } finally {
      setPickBusy(false);
    }
  };

  const poll = async (seq) => {
    timerRef.current = 0;
    if (!sidRef.current || seq !== seqRef.current) return;
    try {
      const st = await qrApi('/qr/status?sid=' + encodeURIComponent(sidRef.current));
      if (seq !== seqRef.current) return;
      const stateMap = {
        waiting: '请用设备厂商 App 扫码',
        scanned: '已扫码，请在手机上确认…',
        restarting: '登录成功，正在重启引擎…',
        done: '登录成功',
        expired: '二维码已过期，点「刷新二维码」重试',
        error: st.message || '登录失败',
      };
      setQr((q) => ({ ...q, status: stateMap[st.state] || '等待扫码…', error: st.state === 'expired' || st.state === 'error', ok: st.state === 'done' || st.state === 'restarting' }));
      if (st.state === 'done' || st.state === 'restarting') {
        clearTimer();
        await beginPicker(st.user || '');
        return;
      }
      if (st.state === 'expired' || st.state === 'error' || st.state === 'unknown' || st.state === 'canceled') return;
      timerRef.current = setTimeout(() => poll(seq), st.state === 'scanned' ? 1000 : 1500);
    } catch {
      if (seq !== seqRef.current) return;
      setQr((q) => ({ ...q, status: '连接二维码服务失败，请刷新重试', error: true }));
    }
  };

  const newQr = async () => {
    clearTimer();
    const seq = ++seqRef.current;
    setQr({ src: '', status: '正在获取二维码…', error: false, ok: false });
    try {
      const data = await qrApi('/qr/new');
      if (seq !== seqRef.current) { qrApi('/qr/cancel?sid=' + encodeURIComponent(data.sid)).catch(() => {}); return; }
      sidRef.current = data.sid;
      setQr((q) => ({ ...q, src: QR_ORIGIN + '/qr/image?sid=' + encodeURIComponent(data.sid), status: '请用设备厂商 App 扫码' }));
      timerRef.current = setTimeout(() => poll(seq), 1500);
    } catch {
      if (seq !== seqRef.current) return;
      setQr((q) => ({ ...q, status: '二维码服务未启动，请重新打开应用或换账号密码登录', error: true }));
    }
  };

  useEffect(() => { newQr(); return () => { ++seqRef.current; clearTimer(); if (sidRef.current) qrApi('/qr/cancel?sid=' + encodeURIComponent(sidRef.current)).catch(() => {}); }; }, []);

  // Password login goes through the patched go2rtc API (same origin), not the
  // QR helper. 401 carries a {captcha|verify_phone|verify_email} challenge.
  const postAuth = async (params) => {
    const res = await fetch('/api/xiaomi', {
      method: 'POST',
      cache: 'no-store',
      body: new URLSearchParams(params),
    });
    if (res.status === 401) {
      const data = await res.json().catch(() => null);
      return { challenge: data };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(body || `HTTP ${res.status}`);
    }
    const data = await res.json().catch(() => null);
    return { ok: true, user: data?.user || '' };
  };

  const doPassword = async () => {
    if (!user.trim() || !password) { toast('请输入账号和密码', true); return; }
    setBusy(true);
    try {
      const r = await postAuth({ username: user.trim(), password });
      if (r.challenge) {
        setChallenge(r.challenge);
        setChallengeCode('');
        toast(r.challenge.captcha ? '请输入图形验证码' : '请输入短信/邮箱验证码');
        return;
      }
      await beginPicker(r.user || '');
    } catch (e) { toast(e.message || '登录失败', true); }
    finally { setBusy(false); }
  };

  const doChallenge = async () => {
    const value = challengeCode.trim();
    if (!challenge || !value) { toast('请输入验证码', true); return; }
    setBusy(true);
    try {
      const r = await postAuth(challenge.captcha ? { captcha: value } : { verify: value });
      if (r.challenge) {
        setChallenge(r.challenge);
        setChallengeCode('');
        toast('验证未通过，请重新输入', true);
        return;
      }
      await beginPicker(r.user || '');
    } catch (e) { toast(e.message || '验证失败', true); }
    finally { setBusy(false); }
  };

  const visibleDevices = devices.filter((d) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [d.title, d.ip, d.model, d.streamName].join(' ').toLowerCase().includes(q);
  });
  const addable = devices.filter((d) => !d.added).length;

  const toggleDevice = (name, on) => setSelected((prev) => {
    const next = new Set(prev);
    if (on) next.add(name); else next.delete(name);
    return next;
  });
  const selectVisible = (on) => setSelected((prev) => {
    const next = new Set(prev);
    visibleDevices.filter((d) => !d.added).forEach((d) => { if (on) next.add(d.streamName); else next.delete(d.streamName); });
    return next;
  });

  const addSelected = async () => {
    const picked = devices.filter((d) => selected.has(d.streamName) && !d.added);
    if (!picked.length) { toast('请先勾选设备', true); return; }
    setPickBusy(true);
    setPickStatus('正在写入配置…');
    try {
      const metaPatch = {};
      const uid = localStorage.getItem('imi.user') || '';
      for (const d of picked) {
        const src = PREFER_SD ? withSubtype(d.url, 'sd', d.model) : d.url;
        const res = await fetch(`/api/streams?name=${encodeURIComponent(d.streamName)}&src=${encodeURIComponent(src)}`, { method: 'PUT' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        metaPatch[d.streamName] = {
          name: d.title, model: d.model, ip: d.ip, mac: d.mac, did: d.did,
          src, user: uid, region, addedAt: Date.now(),
          ...(PREFER_SD ? { quality: 'sd' } : {}),
        };
      }
      dispatch({ type: 'meta', patch: metaPatch, persist: true });
      rememberRegion(region);
      setPickStatus('已添加，正在连接…');
      onDone?.();
      toast('已添加摄像头');
    } catch (e) {
      setPickStatus('添加失败：' + (e.message || '未知错误'));
    } finally {
      setPickBusy(false);
    }
  };

  const backToLogin = () => {
    setStep('login');
    setDevices([]);
    setSelected(new Set());
    setChallenge(null);
    if (tab === 'qr') newQr();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div ref={ref} className={`modal-card login-card${step === 'picker' ? ' picker' : ''}`} role="dialog" aria-modal="true" aria-label="添加摄像头">
        <div className="sort-head">
          <div><p className="eyebrow">{step === 'picker' ? '选择设备' : '添加设备'}</p><h2>{step === 'picker' ? '选择要添加的摄像头' : '登录设备账号'}</h2></div>
          <Button isIconOnly variant="ghost" size="sm" aria-label="关闭" onPress={onClose}>✕</Button>
        </div>

        {step === 'login' ? (
          <>
            <div className="login-region-row">
              <span>账号区域</span>
              <select value={region} onChange={(e) => rememberRegion(e.target.value)} aria-label="账号区域">
                {REGIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            <div className="set-tabs">
              <button type="button" className={tab === 'qr' ? 'on' : ''} onClick={() => { setTab('qr'); newQr(); }}>扫码登录</button>
              <button type="button" className={tab === 'pass' ? 'on' : ''} onClick={() => { setTab('pass'); seqRef.current += 1; clearTimer(); }}>账号密码</button>
            </div>
            {tab === 'qr' ? (
              <div className="qr-pane">
                <div className="qr-frame">
                  {qr.src && !qr.error ? <img src={qr.src} alt="登录二维码" onError={() => setQr((q) => ({ ...q, error: true, status: '二维码加载失败' }))} /> : <div className="qr-placeholder">QR</div>}
                </div>
                <p className={`qr-status${qr.error ? ' err' : ''}${qr.ok ? ' ok' : ''}`}>{qr.status}</p>
                <Button variant="outline" size="sm" onPress={newQr}>刷新二维码</Button>
              </div>
            ) : (
              <div className="pass-pane">
                <label>账号<input value={user} onChange={(e) => setUser(e.target.value)} placeholder="手机号 / 邮箱" autoComplete="username" /></label>
                <label>密码<input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="密码" autoComplete="current-password" /></label>
                {challenge ? (
                  <>
                    {challenge.captcha && (
                      <img
                        src={'data:image/jpeg;base64,' + challenge.captcha}
                        alt="图形验证码"
                        style={{ maxWidth: '100%', borderRadius: 'var(--r-md)' }}
                      />
                    )}
                    <p className="muted small">
                      {challenge.captcha
                        ? '请输入图片中的字符'
                        : `验证码已发送至 ${challenge.verify_phone || challenge.verify_email || '绑定手机/邮箱'}`}
                    </p>
                    <label>验证码<input value={challengeCode} onChange={(e) => setChallengeCode(e.target.value)} placeholder="验证码" inputMode="numeric" autoComplete="one-time-code" /></label>
                    <Button variant="primary" isPending={busy} onPress={doChallenge}>提交验证</Button>
                  </>
                ) : (
                  <Button variant="primary" isPending={busy} onPress={doPassword}>登录</Button>
                )}
              </div>
            )}
            <p className="muted small">登录信息只用于本机助手读取设备列表，不会上传。</p>
          </>
        ) : (
          <div className="device-pick">
            <p className={`qr-status${/失败/.test(pickStatus) ? ' err' : ''}${/已添加/.test(pickStatus) ? ' ok' : ''}`}>{pickStatus}</p>
            {devices.length >= 5 && (
              <input className="pick-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索设备名称 / IP / 型号" />
            )}
            {devices.length > 0 && (
              <div className="pick-toolbar">
                <button type="button" onClick={() => selectVisible(true)}>全选</button>
                <button type="button" onClick={() => selectVisible(false)}>全不选</button>
                <span>已选 {selected.size} / 可添加 {addable}</span>
              </div>
            )}
            <div className="device-list">
              {visibleDevices.map((d) => (
                <label className={`device${d.added ? ' added' : ''}`} key={d.streamName} data-device={d.streamName}>
                  <input type="checkbox" checked={selected.has(d.streamName)} disabled={d.added}
                    onChange={(e) => toggleDevice(d.streamName, e.target.checked)} />
                  <span className="device-text">
                    <b>{d.title}</b>
                    <em>{[d.ip, d.model].filter(Boolean).join(' · ') || '地址未知'}</em>
                  </span>
                  {d.added && <span className="device-badge">已添加</span>}
                </label>
              ))}
              {!devices.length && !pickBusy && <p className="muted small">没有可添加的设备。</p>}
            </div>
            <div className="pick-actions">
              <Button variant="primary" isPending={pickBusy} isDisabled={pickBusy || selected.size === 0} onPress={addSelected}>
                添加选中摄像头（{selected.size}）
              </Button>
              <Button variant="ghost" onPress={backToLogin}>返回登录</Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
