// Headless Edge smoke + feature verification against deterministic mocks.
// Usage: npm run verify   (serves ../web; run `npm run build` or build:release first)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const APP = resolve(import.meta.dirname, '../..');
const OUT = resolve(APP, '.verify', 'runtime');
const SHOTS = resolve(OUT, 'shots');
const EDGE_PORT = Number(process.env.VERIFY_CDP_PORT || 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SEED = {
  theme: 'auto', layout: '2x2', gridLayout: '2x2', scope: 'all',
  pinCardControls: true, quality: 'sd', keepAlive: false, bgSleep: true,
  hideBattery: true, cameraOrder: [], ptzFlip: 'none', ptzStep: 1, setTab: 'display',
};

rmSync(OUT, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
mkdirSync(SHOTS, { recursive: true });

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

if (!existsSync(resolve(APP, '../web/index.html'))) {
  console.error('web/ not built. Run `npm run build:release` (or at least `npm run build`) first.');
  process.exit(1);
}
let mock = null;
let session = null;
let exitCode = 1;
try {
  mock = await startMock();
  if (!mock.helperPort) {
    console.error('helper port 19841 is busy. Close Electron/dev helper before running verify.');
  } else {
  const base = `http://127.0.0.1:${mock.webPort}/`;
  const api = (path) => fetch(`http://127.0.0.1:${mock.webPort}${path}`).then((r) => r.json());
  session = await launch({
    port: EDGE_PORT,
    profileDir: resolve(OUT, 'profile'),
    url: base,
    width: 1440,
    height: 900,
  });

// ---------- page helpers ----------
const js = (expr) => session.eval(expr);
const click = (sel) => js(`(() => { const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; el.click(); return true; })()`);
const clickText = (sel, text) => js(`(() => {
  const el=[...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.textContent.includes(${JSON.stringify(text)}));
  if(!el) return false; el.click(); return true;
})()`);
const setInput = (sel, idx, value) => js(`(() => {
  const el=document.querySelectorAll(${JSON.stringify(sel)})[${idx}];
  if(!el) return false;
  const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input',{bubbles:true}));
  return true;
})()`);
const settings = async () => JSON.parse((await js(`localStorage.getItem('imi.settings')`)) || '{}');
const cards = () => js(`document.querySelectorAll('.camera-card').length`);
const cardNames = () => js(`[...document.querySelectorAll('.camera-card')].map(e=>e.dataset.name)`);
const gridRows = () => js(`(() => { const g=document.querySelector('.camera-grid'); return g ? getComputedStyle(g).gridTemplateRows.trim().split(/\\s+/).filter(Boolean).length : 0; })()`);
const title = () => js(`document.querySelector('.stage-head h1')?.textContent`);
const roomLabels = () => js(`[...document.querySelectorAll('.room-item')].map(e=>e.getAttribute('data-room'))`);
const closeDialog = () => js(`(() => {
  const d=document.querySelector('[data-testid="settings-drawer"]');
  const b=d && [...d.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')==='关闭');
  if(b){b.click(); return true;}
  window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  return false;
})()`);
const key = (k) => js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(k)},bubbles:true,cancelable:true}))`);
const openSettings = async () => {
  await js(`document.querySelector('[aria-label="设置"]')?.click()`);
  return session.waitFor(`!!document.querySelector('[data-testid="settings-drawer"]')`);
};
const clickTab = (text) => js(`(() => {
  const d=document.querySelector('[data-testid="settings-drawer"]');
  const el=d && [...d.querySelectorAll('[role="tab"]')].find(x=>x.textContent.trim()===${JSON.stringify(text)});
  if(!el) return false; el.click(); return true;
})()`);
const switchByLabel = (label) => js(`(() => {
  const d=document.querySelector('[data-testid="settings-drawer"]');
  const el=d && [...d.querySelectorAll('[role="switch"]')].find(x=>x.getAttribute('aria-label')===${JSON.stringify(label)});
  if(!el) return false; el.click(); return true;
})()`);
const switchChecked = (label) => js(`(() => {
  const d=document.querySelector('[data-testid="settings-drawer"]');
  const el=d && [...d.querySelectorAll('[role="switch"]')].find(x=>x.getAttribute('aria-label')===${JSON.stringify(label)});
  if(!el) return null;
  if (el.tagName === 'INPUT') return !!el.checked;
  const input=el.querySelector('input');
  if (input) return !!input.checked;
  return el.getAttribute('aria-checked')==='true' || el.getAttribute('data-selected')==='true';
})()`);
const clearLog = () => api('/__mock/clear');
const logSince = async (seq) => (await api('/__mock/log')).filter((e) => e.seq > seq);
const maxSeq = async () => (await api('/__mock/log')).reduce((m, e) => Math.max(m, e.seq), 0);

async function seed(overrides = {}) {
  const value = JSON.stringify({ ...SEED, ...overrides });
  await js(`(() => {
    localStorage.setItem('imi.settings', ${JSON.stringify(value)});
    // Mark the one-time defaults migrations done: otherwise migrateLegacySettings()
    // rewrites the seeded settings on the first load of a fresh profile, so the
    // first scenario would silently run with the defaults instead of its seed.
    localStorage.setItem('imi.defaultsV2', '1');
    localStorage.setItem('imi.memV1', '1');
    for (const k of ['imi.meta','imi.rooms','imi.roomsAt','imi.muted','imi.paused','imi.user','imi.region']) localStorage.removeItem(k);
  })()`);
  await session.reload();
  await session.waitFor(`!!document.querySelector('.app-shell')`, 8000);
  // One engine tick + room sync.
  await sleep(2600);
}

async function resetMock(rooms = true) {
  await api('/__mock/reset');
  if (!rooms) await api('/__mock/rooms?enabled=0');
}

// ---------- scenarios ----------
async function s_mount() {
  await resetMock(true);
  await seed();
  record('设备过滤 / 卡片数量', (await cards()) === 2, `cards=${await cards()} (cateye filtered)`);
  record('房间分组', JSON.stringify(await roomLabels()) === JSON.stringify(['', '客厅', '主卧']), JSON.stringify(await roomLabels()));
  const firstMeta = await js(`document.querySelector('.camera-card .card-title span')?.textContent || ''`);
  record('摄像头 IP 展示', firstMeta.includes('192.0.2.10'), firstMeta);
  const actionOpacity = await js(`getComputedStyle(document.querySelector('.card-actions button')).opacity`);
  record('小窗按钮常显', actionOpacity === '1', `opacity=${actionOpacity}`);
  await session.screenshot(resolve(SHOTS, '01-dashboard.png'));
  // 引擎状态/版本在 78f4ff1 后移到设置，后续又拆到 设置 → 关于。
  await openSettings();
  await clickTab('关于');
  await sleep(300);
  const drawer = await js(`document.querySelector('[data-testid="settings-drawer"]')?.textContent || ''`);
  record('挂载 / 引擎状态', drawer.includes('已连接') && /GO2RTC[^0-9]*1\.10\.0-verify/.test(drawer), (drawer.match(/GO2RTC[^|]{0,24}/) || [''])[0]);
  await closeDialog();
}

async function s_layout_header() {
  await resetMock(true);
  await seed();
  await click('[aria-label="窗口数量"]');
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  const anchor = await js(`(() => {
    const b=document.querySelector('[aria-label="窗口数量"]').getBoundingClientRect();
    const m=document.querySelector('.dropdown__popover')?.getBoundingClientRect();
    return m ? { by: Math.round(b.bottom), my: Math.round(m.y), mx: Math.round(m.x), vw: window.innerWidth } : null;
  })()`);
  record('布局菜单锚定在按钮下方', !!anchor && anchor.my >= anchor.by - 2 && anchor.mx > anchor.vw / 2, JSON.stringify(anchor));
  await clickText('[role="menuitem"]', '1 窗口');
  await sleep(500);
  record('顶栏布局 → 1 窗口', (await settings()).layout === '1x1' && (await cards()) === 1 && (await gridRows()) === 1);
  await click('[aria-label="窗口数量"]');
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  await clickText('[role="menuitem"]', '4 窗口');
  await sleep(500);
  record('顶栏布局 → 4 窗口（固定两行）', (await settings()).layout === '2x2' && (await cards()) === 2 && (await gridRows()) === 2);
  await session.screenshot(resolve(SHOTS, '02-layout.png'));
}

async function s_layout_settings() {
  await resetMock(true);
  await seed();
  await openSettings();
  await js(`document.querySelector('[data-testid="settings-drawer"] [data-layout="1x1"]')?.click()`);
  await sleep(500);
  record('设置布局格 → 1 窗口', (await settings()).layout === '1x1' && (await cards()) === 1);
  await closeDialog();
  await sleep(300);
}

async function s_rooms() {
  await resetMock(true);
  await seed();
  await click('[data-room="客厅"]');
  await sleep(600);
  record('点房间「客厅」', (await title()) === '客厅' && (await cards()) === 1, `title=${await title()}`);
  await click('[data-room=""]');
  await sleep(600);
  record('全部摄像头恢复', (await title()) === '全部摄像头' && (await cards()) === 2);
}

async function s_rooms_missing() {
  await resetMock(false);
  await seed();
  record('无房间数据 → 未分组', JSON.stringify(await roomLabels()) === JSON.stringify(['', '未分组']), JSON.stringify(await roomLabels()));
  await click('[data-room="未分组"]');
  await sleep(600);
  record('未分组显示全部设备', (await cards()) === 2 && (await title()) === '未分组');
  await resetMock(true);
}

async function s_switches() {
  await resetMock(true);
  await seed({ hideBattery: true });
  await openSettings();
  await clickTab('其他');
  await sleep(300);
  await switchByLabel('过滤门铃/电池设备');
  await sleep(500);
  const hideBatteryOff = (await settings()).hideBattery;
  await closeDialog();
  await sleep(1600);
  record('开关：显示电池设备', hideBatteryOff === false && (await cards()) === 3, `hideBattery=${hideBatteryOff} cards=${await cards()}`);
  await openSettings();
  await clickTab('其他');
  await sleep(300);
  await switchByLabel('过滤门铃/电池设备');
  await sleep(300);
  await closeDialog();
  await sleep(1200);
  record('开关：恢复过滤', (await cards()) === 2);

  await openSettings();
  await clickTab('显示');
  await sleep(200);
  await switchByLabel('小窗口常显标题和工具栏');
  await sleep(300);
  const pin = (await settings()).pinCardControls;
  const noPin = await js(`document.querySelector('.app-shell')?.className.includes('no-pin')`);
  await closeDialog();
  record('开关：常显工具栏持久化', pin === false && noPin === true);
  await seed();
}

async function s_quality() {
  await resetMock(true);
  await seed();
  await openSettings();
  const seq = await maxSeq();
  await clickText('[data-testid="settings-drawer"] .seg button', '高清');
  await sleep(900);
  const puts = (await logSince(seq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
  record('画质切换发出 PUT /api/streams', puts.length >= 2, JSON.stringify(puts.map((p) => p.query)));
  record('画质持久化', (await settings()).quality === 'hd');
  record('高清 subtype 映射', puts.some((p) => /subtype=3/.test(decodeURIComponent(p.query))), puts.map((p) => decodeURIComponent(p.query)).join(' | '));
  await closeDialog();
}

async function s_transcode() {
  await resetMock(true);
  await api('/__mock/gateway?enabled=1');
  await seed();
  await openSettings();
  await clickTab('显示');
  await sleep(300);
  const visible = await js(`!!document.querySelector('[data-testid="settings-drawer"] [role="switch"][aria-label="服务端转码"]')`);
  record('网关模式显示转码开关', visible === true);
  if (visible) {
    const seq = await maxSeq();
    await switchByLabel('服务端转码');
    await sleep(900);
    const puts = (await logSince(seq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
    const dual = puts.length >= 2 && puts.every((p) => {
      const count = (p.query.match(/src=/g) || []).length;
      return count === 2 && /ffmpeg%3A[^&]*%23video%3Dh264/.test(p.query);
    });
    record('转码开启 → 每路追加 ffmpeg producer', dual, JSON.stringify(puts.map((p) => decodeURIComponent(p.query))));
    record('多窗口 → 720p 转码', puts.length >= 2 && puts.every((p) => /width%3D1280/.test(p.query)), JSON.stringify(puts.map((p) => decodeURIComponent(p.query))));
    await sleep(2600);
    record('开关回读为开', (await switchChecked('服务端转码')) === true);

    const seqLayout = await maxSeq();
    await js(`document.querySelector('[data-testid="settings-drawer"] [data-layout="1x1"]')?.click()`);
    await sleep(1400);
    const putsLayout = (await logSince(seqLayout)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
    const fullRes = putsLayout.length >= 1 && putsLayout.every((p) => {
      const count = (p.query.match(/src=/g) || []).length;
      return count === 2 && !/width%3D1280/.test(p.query);
    });
    record('1x1 → 原分辨率转码', fullRes, JSON.stringify(putsLayout.map((p) => decodeURIComponent(p.query))));

    const seq2 = await maxSeq();
    await switchByLabel('服务端转码');
    await sleep(900);
    const puts2 = (await logSince(seq2)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
    const single = puts2.length >= 2 && puts2.every((p) => (p.query.match(/src=/g) || []).length === 1);
    record('转码关闭 → 恢复单 producer', single, JSON.stringify(puts2.map((p) => decodeURIComponent(p.query))));
    await sleep(2600);
    record('开关回读为关', (await switchChecked('服务端转码')) === false);
  }
  await closeDialog();

  await resetMock(true);
  await seed();
  await openSettings();
  await clickTab('显示');
  await sleep(300);
  const hidden = await js(`!document.querySelector('[data-testid="settings-drawer"] [role="switch"][aria-label="服务端转码"]')`);
  record('非网关模式隐藏转码开关', hidden === true);
  await closeDialog();
  await resetMock(true);
}

async function s_sort() {
  await resetMock(true);
  await seed();
  await clickText('button', '排序');
  await session.waitFor(`!!document.querySelector('.sort-card')`);
  await js(`document.querySelector('.sort-card .sort-row button[aria-label="下移"]')?.click()`);
  await sleep(200);
  await clickText('.sort-card button', '完成');
  await sleep(700);
  record('排序保存', JSON.stringify((await settings()).cameraOrder) === JSON.stringify(['cam_1002', 'cam_1001']), JSON.stringify((await settings()).cameraOrder));
  record('排序作用于网格', JSON.stringify(await cardNames()) === JSON.stringify(['cam_1002', 'cam_1001']), JSON.stringify(await cardNames()));
}

async function s_add_camera() {
  await resetMock(true);
  await api('/__mock/streams/clear');
  await seed();
  // 隐藏已登录账号：否则 openAdd 预检直接进入设备选择，走不到扫码/密码登录。
  await api('/__mock/user?enabled=0');
  const seq = await maxSeq();
  await clickText('button', '添加摄像头');
  await session.waitFor(`!!document.querySelector('.login-card')`);
  await sleep(800);
  const qr = (await logSince(seq)).filter((e) => e.path === '/qr/new');
  record('添加弹窗 / 二维码请求', qr.length >= 1);
  await session.screenshot(resolve(SHOTS, '03-add.png'));

  await clickText('.login-card .set-tabs button', '账号密码');
  await sleep(300);
  await js(`(() => {
    const el=document.querySelector('.login-region-row select');
    const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set;
    setter.call(el,'de'); el.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  const post = await maxSeq();
  await setInput('.pass-pane input', 0, 'verify-user');
  await setInput('.pass-pane input', 1, 'verify-pass');
  await clickText('.pass-pane button', '登录');
  const picker = await session.waitFor(`!!document.querySelector('.device-list .device')`, 10000);
  const auth = (await logSince(post)).filter((e) => e.method === 'POST' && e.path === '/api/xiaomi');
  record('密码登录 POST /api/xiaomi', auth.length === 1);
  record('登录区域持久化', (await js(`localStorage.getItem('imi.region')`)) === 'de');
  record('账号落库', (await js(`localStorage.getItem('imi.user')`)) === 'verify-user');
  record('登录后进入设备选择', picker, `devices=${await js(`document.querySelectorAll('.device-list .device').length`)}`);
  record('电池设备被隐藏', (await js(`document.querySelectorAll('.device-list .device').length`)) === 2);
  record('设备默认勾选', (await js(`document.querySelectorAll('.device-list input:checked').length`)) === 2);
  await session.screenshot(resolve(SHOTS, '05-picker.png'));

  const addSeq = await maxSeq();
  await clickText('.pick-actions button', '添加选中摄像头');
  await sleep(2200);
  const puts = (await logSince(addSeq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
  record('添加选中 → PUT 流', puts.length === 2, JSON.stringify(puts.map((p) => decodeURIComponent(p.query))));
  record('添加后弹窗关闭', !(await js(`!!document.querySelector('.login-card')`)));
  record('添加后网格出现设备', (await cards()) === 2, `cards=${await cards()}`);
}

async function s_add_camera_retry() {
  await resetMock(true);
  await api('/__mock/streams/clear');
  await seed();
  await api('/__mock/user?enabled=0');
  await api('/__mock/xiaomi-fail?n=2');
  await clickText('button', '添加摄像头');
  await session.waitFor(`!!document.querySelector('.login-card')`);
  await clickText('.login-card .set-tabs button', '账号密码');
  await sleep(300);
  await setInput('.pass-pane input', 0, 'verify-user');
  await setInput('.pass-pane input', 1, 'verify-pass');
  const seq = await maxSeq();
  await clickText('.pass-pane button', '登录');
  const picker = await session.waitFor(`!!document.querySelector('.device-list .device')`, 12000);
  const gets = (await logSince(seq)).filter((e) => e.method === 'GET' && e.path === '/api/xiaomi' && /id=/.test(e.query));
  const devices = await js(`document.querySelectorAll('.device-list .device').length`);
  record('瞬态 500 重试后进入设备选择', picker === true && devices === 2, `gets=${gets.length} devices=${devices}`);
  record('瞬态 500 共请求 3 次', gets.length === 3, JSON.stringify(gets.map((g) => g.query)));
  const toastText = await js(`document.querySelector('.toast-host')?.textContent || ''`);
  record('不提示读取设备失败', !/读取设备失败/.test(toastText), toastText);
}

async function s_dual_lens() {
  await resetMock(true);
  await api('/__mock/streams/clear');
  await api('/__mock/dual?enabled=1');
  await seed();
  await clickText('button', '添加摄像头');
  const picker = await session.waitFor(`!!document.querySelector('.device-list .device[data-device="cam_3001"]')`, 12000);
  record('双摄机型出现在设备选择列表', picker === true,
    `devices=${await js(`document.querySelectorAll('.device-list .device').length`)}`);

  await clickText('.pick-toolbar button', '全不选');
  await js(`(() => { const el=document.querySelector('.device-list .device[data-device="cam_3001"] input'); if(!el) return false; el.click(); return true; })()`);
  const seq = await maxSeq();
  await clickText('.pick-actions button', '添加选中摄像头');
  await sleep(2600);

  const puts = (await logSince(seq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
  record('双摄添加写入主/副两条流', puts.length === 2, JSON.stringify(puts.map((p) => decodeURIComponent(p.query))));
  const ch2 = puts.find((p) => decodeURIComponent(p.query).includes('name=cam_3001_ch2'));
  record('副流 URL 带 channel=2', !!ch2 && decodeURIComponent(ch2.query).includes('channel=2'),
    ch2 ? decodeURIComponent(ch2.query) : 'missing');
  // Desktop sends no subtype for the primary lens; the fixed lens must still get
  // an explicit one so firmware with a separate table is not sent the wrong tier.
  // Parse the raw query: decoding first would turn the encoded `&model=` inside
  // `src` into a parameter separator.
  const ch2Src = ch2 ? new URL('http://x/' + ch2.query).searchParams.get('src') || '' : '';
  record('副流带显式 subtype', /[?&]subtype=\d/.test(ch2Src), ch2Src || 'missing');

  const meta = JSON.parse((await js(`localStorage.getItem('imi.meta') || '{}'`)));
  record('meta 标记云台/固定镜头',
    meta.cam_3001?.lens_role === 'ptz'
      && meta.cam_3001?.name === '门口双摄 · 云台'
      && meta.cam_3001_ch2?.lens_role === 'fixed'
      && meta.cam_3001_ch2?.base_stream === 'cam_3001'
      && meta.cam_3001_ch2?.name === '门口双摄 · 固定镜头',
    JSON.stringify(meta));
  record('主副镜头各一张卡片', (await cards()) === 2, `cards=${await cards()}`);

  // Manual toggle: close the second lens, then enable it again.
  const openMenu = async (name) => {
    await js(`document.querySelector('.camera-card[data-name="${name}"] [aria-label="更多操作"]')?.click()`);
    await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  };
  const offSeq = await maxSeq();
  await openMenu('cam_3001');
  await clickText('[role="menuitem"]', '关闭第 2 镜头');
  await sleep(1400);
  const offDels = (await logSince(offSeq)).filter((e) => e.method === 'DELETE' && e.path === '/api/streams');
  record('关闭第 2 镜头只删副流',
    offDels.length === 1 && decodeURIComponent(offDels[0].query).includes('src=cam_3001_ch2'),
    JSON.stringify(offDels.map((d) => decodeURIComponent(d.query))));
  record('关闭后只剩主镜头', (await cards()) === 1, `cards=${await cards()}`);

  const onSeq = await maxSeq();
  await openMenu('cam_3001');
  await clickText('[role="menuitem"]', '启用第 2 镜头');
  await sleep(1600);
  const onPuts = (await logSince(onSeq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
  record('重新启用第 2 镜头写回 channel=2 副流',
    onPuts.length === 1 && decodeURIComponent(onPuts[0].query).includes('channel=2'),
    JSON.stringify(onPuts.map((p) => decodeURIComponent(p.query))));
  record('重新启用后恢复两张卡片', (await cards()) === 2, `cards=${await cards()}`);

  const delSeq = await maxSeq();
  await js(`document.querySelector('.camera-card[data-name="cam_3001"] [aria-label="更多操作"]')?.click()`);
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  await clickText('[role="menuitem"]', '删除摄像头');
  await session.waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await clickText('[role="alertdialog"] button', '确定');
  await sleep(1400);
  const dels = (await logSince(delSeq)).filter((e) => e.method === 'DELETE' && e.path === '/api/streams');
  record('删除主镜头级联删除副镜头', dels.length === 2, JSON.stringify(dels.map((d) => decodeURIComponent(d.query))));
  const metaLeft = JSON.parse((await js(`localStorage.getItem('imi.meta') || '{}'`)));
  record('删除后主副 meta 均已清理', !metaLeft.cam_3001 && !metaLeft.cam_3001_ch2, JSON.stringify(Object.keys(metaLeft)));
}

async function s_dual_lens_guard() {
  await resetMock(true);
  await seed();
  // Inject a complete meta row so the lens entry is deterministically visible.
  await js(`localStorage.setItem('imi.meta', JSON.stringify({ cam_1001: {
    name: '客厅摄像头', base_name: '客厅摄像头', model: 'chuangmi.camera.029a02',
    did: '1001', src: 'xiaomi://u:cn@192.0.2.10?did=1001&model=chuangmi.camera.029a02',
    dual_lens: false,
  } }))`);
  await session.reload();
  await session.waitFor(`!!document.querySelector('.app-shell')`, 8000);
  await sleep(2400);

  await js(`document.querySelector('.camera-card[data-name="cam_1001"] [aria-label="更多操作"]')?.click()`);
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  await clickText('[role="menuitem"]', '启用第 2 镜头');
  const shown = await session.waitFor(`!!document.querySelector('[role="alertdialog"]')`, 4000);
  const text = await js(`document.querySelector('[role="alertdialog"]')?.textContent || ''`);
  record('未验证机型启用第 2 镜头需确认', shown === true && /不在已验证/.test(text), text.slice(0, 80));
  await clickText('[role="alertdialog"] button', '取消');
  await sleep(300);
  record('取消确认后不写副流', !(await js(`!!document.querySelector('[role="alertdialog"]')`))
    && !(await js(`!!JSON.parse(localStorage.getItem('imi.meta')||'{}').cam_1001_ch2`)));
}

async function s_dual_lens_c500ch() {
  // Issue #2 regression: the C500 dual's fixed lens rejects subtype=2 and only
  // accepts 3 (HD/2K), so the add flow must not copy the primary's subtype.
  await resetMock(true);
  await api('/__mock/streams/clear');
  await api('/__mock/dual?enabled=1&model=c500ch');
  await seed();
  await clickText('button', '添加摄像头');
  await session.waitFor(`!!document.querySelector('.device-list .device[data-device="cam_3001"]')`, 12000);
  await clickText('.pick-toolbar button', '全不选');
  await js(`(() => { const el=document.querySelector('.device-list .device[data-device="cam_3001"] input'); if(!el) return false; el.click(); return true; })()`);
  const seq = await maxSeq();
  await clickText('.pick-actions button', '添加选中摄像头');
  await sleep(2600);

  const puts = (await logSince(seq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
  // Parse raw queries: decoding first would split the encoded `&model=` inside
  // `src` into separate parameters.
  const pick = (name) => {
    const hit = puts.find((p) => new URL('http://x/' + p.query).searchParams.get('name') === name);
    if (!hit) return '';
    return new URL('http://x/' + hit.query).searchParams.get('src') || '';
  };
  const primarySrc = pick('cam_3001');
  const fixedSrc = pick('cam_3001_ch2');
  record('c500ch 主镜头不写副镜头档位', !/subtype=3/.test(primarySrc), primarySrc || 'missing');
  record('c500ch 副镜头使用 subtype=3', /[?&]subtype=3(&|$)/.test(fixedSrc) && /channel=2/.test(fixedSrc),
    fixedSrc || 'missing');
  record('c500ch 副镜头不出现 subtype=2', !/[?&]subtype=2(&|$)/.test(fixedSrc), fixedSrc || 'missing');

  // Switching the primary lens to HD must not rewrite the fixed lens to subtype=2.
  const qSeq = await maxSeq();
  await js(`document.querySelector('.camera-card[data-name="cam_3001"] .quality-tool')?.click()`);
  await sleep(1200);
  const qPuts = (await logSince(qSeq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
  const qFixed = qPuts.map((p) => decodeURIComponent(p.query)).filter((q) => q.includes('name=cam_3001_ch2'));
  record('c500ch 切画质不影响副镜头', qFixed.length === 0, JSON.stringify(qFixed));
}

async function s_dual_lens_second_client() {
  // P1 regression: meta is per-browser but streams are engine-wide. A second
  // client (fresh localStorage) must NOT offer "启用第 2 镜头" for a lens that
  // is already live, and its fixed-lens card must not send subtype=2.
  await resetMock(true);
  await api('/__mock/streams/clear');
  await api('/__mock/dual?enabled=1&model=c500ch');

  // Simulate the first client having already added the dual-lens camera:
  // both streams exist in the engine with the correct fixed-lens subtype.
  const put = (name, src) => fetch(`http://127.0.0.1:${mock.webPort}/api/streams?name=${encodeURIComponent(name)}&src=${encodeURIComponent(src)}`, { method: 'PUT' });
  await put('cam_3001', 'xiaomi://verify-user:cn@192.0.2.30?did=3001&model=mxiang.camera.c500ch');
  await put('cam_3001_ch2', 'xiaomi://verify-user:cn@192.0.2.30?did=3001&model=mxiang.camera.c500ch&subtype=3&channel=2');

  // Fresh client: seed settings only, no meta at all.
  await seed();
  await sleep(2600);

  const meta = JSON.parse(await js(`localStorage.getItem('imi.meta') || '{}'`));
  record('第二端重建副镜头身份', meta.cam_3001_ch2?.lens_role === 'fixed'
    && meta.cam_3001_ch2?.base_stream === 'cam_3001'
    && meta.cam_3001?.lens_role === 'ptz',
    JSON.stringify({ primary: meta.cam_3001?.lens_role, fixed: meta.cam_3001_ch2?.lens_role }));
  record('第二端主副卡片名称不同', !!meta.cam_3001?.name && !!meta.cam_3001_ch2?.name
    && meta.cam_3001.name !== meta.cam_3001_ch2.name,
    JSON.stringify([meta.cam_3001?.name, meta.cam_3001_ch2?.name]));

  // The menu must say "关闭第 2 镜头" (the lens IS live), never "启用".
  const menuSeq = await maxSeq();
  await js(`document.querySelector('.camera-card[data-name="cam_3001"] [aria-label="更多操作"]')?.click()`);
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  const items = await js(`[...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim())`);
  record('第二端按钮文案为「关闭第 2 镜头」', items.some((t) => /关闭第 2 镜头/.test(t)) && !items.some((t) => /启用第 2 镜头/.test(t)),
    JSON.stringify(items));

  // Clicking it must delete (the documented behaviour for a live lens) — the bug
  // was that the LABEL said enable while the action deleted. Verify no silent
  // surprise by checking the label and the action agree.
  const delBefore = (await logSince(menuSeq)).filter((e) => e.method === 'DELETE').length;
  record('第二端未点击时无删除', delBefore === 0, `deletes=${delBefore}`);

  // HeroUI dropdowns ignore synthetic Escape here, so reload to get a clean DOM
  // before inspecting the second card's menu.
  await session.reload();
  await session.waitFor(`!!document.querySelector('.app-shell')`, 8000);
  await sleep(2800);

  // Fixed-lens card: no PTZ entry, and quality switch must not emit subtype=2.
  await js(`document.querySelector('.camera-card[data-name="cam_3001_ch2"] [aria-label="更多操作"]')?.click()`);
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  const fixedItems = await js(`[...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim())`);
  record('第二端副镜头无云台入口', fixedItems.length > 0 && !fixedItems.some((t) => /云台/.test(t)),
    JSON.stringify(fixedItems));
  await session.reload();
  await session.waitFor(`!!document.querySelector('.app-shell')`, 8000);
  await sleep(2400);

  const qSeq = await maxSeq();
  await js(`document.querySelector('.camera-card[data-name="cam_3001_ch2"] .quality-tool')?.click()`);
  await sleep(1400);
  const qPuts = (await logSince(qSeq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams')
    .map((p) => new URL('http://x/' + p.query).searchParams.get('src') || '');
  const bad = qPuts.filter((s) => /[?&]subtype=2(&|$)/.test(s));
  record('第二端副镜头切画质不用 subtype=2', bad.length === 0, JSON.stringify(qPuts));
}

async function s_dual_lens_delete_fixed() {
  // P2 regression: deleting the fixed-lens card used to fall through to the
  // primary branch (the row object never carries base_stream), issuing two
  // DELETEs for the same stream and leaving the primary marked as dual-lens.
  await resetMock(true);
  await api('/__mock/streams/clear');
  await api('/__mock/dual?enabled=1');
  await seed();
  await clickText('button', '添加摄像头');
  await session.waitFor(`!!document.querySelector('.device-list .device[data-device="cam_3001"]')`, 12000);
  await clickText('.pick-toolbar button', '全不选');
  await js(`(() => { const el=document.querySelector('.device-list .device[data-device="cam_3001"] input'); if(!el) return false; el.click(); return true; })()`);
  await clickText('.pick-actions button', '添加选中摄像头');
  await sleep(2800);
  record('准备：主+副两张卡片', (await cards()) === 2, `cards=${await cards()}`);

  const delSeq = await maxSeq();
  await js(`document.querySelector('.camera-card[data-name="cam_3001_ch2"] [aria-label="更多操作"]')?.click()`);
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  await clickText('[role="menuitem"]', '删除摄像头');
  await session.waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await clickText('[role="alertdialog"] button', '确定');
  await sleep(1800);

  const dels = (await logSince(delSeq)).filter((e) => e.method === 'DELETE' && e.path === '/api/streams');
  const targets = dels.map((d) => new URL('http://x/' + d.query).searchParams.get('src'));
  record('删除副镜头只发一次 DELETE', targets.length === 1 && targets[0] === 'cam_3001_ch2', JSON.stringify(targets));

  const meta = JSON.parse(await js(`localStorage.getItem('imi.meta') || '{}'`));
  record('删除副镜头后主镜头复位', meta.cam_3001?.dual_lens === false
    && !meta.cam_3001?.lens_role
    && !/·/.test(meta.cam_3001?.name || ''), JSON.stringify(meta.cam_3001));
  record('删除副镜头后副 meta 清空', !meta.cam_3001_ch2, JSON.stringify(Object.keys(meta)));
  record('删除副镜头后只剩一张卡片', (await cards()) === 1, `cards=${await cards()}`);
}

async function s_add_failure_scoped() {
  // P2 regression: a partial add failure used to mark EVERY unchecked device as
  // "added" and disable its checkbox for the rest of the modal.
  await resetMock(true);
  await api('/__mock/streams/clear');
  await api('/__mock/dual?enabled=1');
  await seed();
  await clickText('button', '添加摄像头');
  await session.waitFor(`!!document.querySelector('.device-list .device[data-device="cam_3001"]')`, 12000);
  await clickText('.pick-toolbar button', '全不选');
  await js(`(() => { const el=document.querySelector('.device-list .device[data-device="cam_3001"] input'); if(!el) return false; el.click(); return true; })()`);
  await sleep(300);

  // Force the PUT to fail so we exercise the failure branch.
  await js(`(() => {
    const orig = window.fetch;
    window.__restoreFetch = () => { window.fetch = orig; };
    window.fetch = function(u, i) {
      if (i && i.method === 'PUT' && String(u).includes('/api/streams')) {
        return Promise.resolve(new Response('boom', { status: 500 }));
      }
      return orig.apply(this, arguments);
    };
    return true;
  })()`);
  await clickText('.pick-actions button', '添加选中摄像头');
  await sleep(2600);

  const rows = await js(`[...document.querySelectorAll('.device-list .device')].map(e => ({
    device: e.dataset.device, disabled: !!e.querySelector('input')?.disabled,
  }))`);
  const untouched = rows.filter((r) => r.device !== 'cam_3001' && r.disabled);
  record('添加失败不误标未勾选设备', untouched.length === 0, JSON.stringify(rows));
  await js(`window.__restoreFetch && window.__restoreFetch()`);
}

async function s_error_guidance() {
  await resetMock(true);
  await api('/__mock/streams/clear');
  await seed();
  await api('/__mock/user?enabled=0');
  await api('/__mock/xiaomi-fail?n=99');
  await clickText('button', '添加摄像头');
  await session.waitFor(`!!document.querySelector('.login-card')`);
  await clickText('.login-card .set-tabs button', '账号密码');
  await sleep(300);
  await setInput('.pass-pane input', 0, 'verify-user');
  await setInput('.pass-pane input', 1, 'verify-pass');
  await clickText('.pass-pane button', '登录');
  const shown = await session.waitFor(`!!document.querySelector('.inline-error')`, 12000);
  const text = await js(`document.querySelector('.inline-error')?.textContent || ''`);
  record('持续 500 显示原因与错误码', shown === true && /E-101/.test(text) && /云端/.test(text), text.slice(0, 120));
  await clickText('.inline-error button', '查看处理步骤');
  const help = await session.waitFor(`!!document.querySelector('.help-card')`, 4000);
  const steps = await js(`document.querySelectorAll('.help-steps li').length`);
  record('错误帮助弹窗列出处理步骤', help === true && steps >= 3, `steps=${steps}`);
  await clickText('.help-card button', '知道了');
}

async function s_delete_camera() {
  await resetMock(true);
  await seed();
  const seq = await maxSeq();
  // 非紧凑卡片有直达删除按钮；2x2 紧凑卡片收进「···」菜单（78f4ff1）。
  const direct = await js(`(() => { const el=document.querySelector('.camera-card [aria-label="删除摄像头"]'); if(!el) return false; el.click(); return true; })()`);
  if (!direct) {
    await js(`document.querySelector('.camera-card [aria-label="更多操作"]')?.click()`);
    await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
    await clickText('[role="menuitem"]', '删除摄像头');
  }
  await session.waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await clickText('[role="alertdialog"] button', '确定');
  await sleep(900);
  const dels = (await logSince(seq)).filter((e) => e.method === 'DELETE' && e.path === '/api/streams');
  record('删除单台摄像头', dels.length === 1 && (await cards()) === 1, JSON.stringify(dels.map((d) => d.query)));
  const metaHas = await js(`!!JSON.parse(localStorage.getItem('imi.meta')||'{}').cam_1001`);
  record('删除清理单项 meta', metaHas === false);
}

async function s_pause_camera() {
  await resetMock(true);
  await seed();
  await js(`document.querySelector('.camera-card [aria-label="暂停"]')?.click()`);
  await sleep(500);
  const stored = await js(`JSON.parse(localStorage.getItem('imi.paused')||'[]')`);
  const pausedClass = await js(`document.querySelector('.camera-card')?.className.includes('paused')`);
  const badge = await js(`document.querySelector('.camera-card .state-pill')?.textContent || ''`);
  record('暂停摄像头', Array.isArray(stored) && stored.includes('cam_1001') && pausedClass && badge.includes('已暂停'), JSON.stringify(stored));
  await js(`document.querySelector('.camera-card [aria-label="继续播放"]')?.click()`);
  await sleep(500);
  const stored2 = await js(`JSON.parse(localStorage.getItem('imi.paused')||'[]')`);
  record('恢复播放', !stored2.includes('cam_1001'));
}

async function s_viewer_quality() {
  await resetMock(true);
  await seed({ quality: 'sd' });
  await js(`document.querySelector('.camera-card [aria-label="全屏查看"]')?.click()`);
  await session.waitFor(`!!document.querySelector('.viewer')`);
  const shape = await js(`(() => {
    const b=document.querySelector('.viewer .quality-chip');
    const peer=document.querySelector('.viewer .viewer-actions button');
    if(!b || !peer) return null;
    const r=b.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), radius: getComputedStyle(b).borderRadius, peerRadius: getComputedStyle(peer).borderRadius };
  })()`);
  record('查看器画质按钮与同行按钮样式一致', !!shape && shape.w === shape.h && shape.radius === shape.peerRadius, JSON.stringify(shape));
  const seq = await maxSeq();
  await js(`document.querySelector('.viewer .quality-chip')?.click()`);
  await sleep(1100);
  const puts = (await logSince(seq)).filter((e) => e.method === 'PUT' && e.path === '/api/streams');
  const metaQuality = await js(`JSON.parse(localStorage.getItem('imi.meta')||'{}').cam_1001?.quality`);
  record('查看器画质按钮', metaQuality === 'hd' && puts.length >= 1, JSON.stringify(puts.map((p) => decodeURIComponent(p.query))));
  await key('Escape');
  await sleep(300);
}

async function s_ptz() {
  await resetMock(true);
  await seed();
  await sleep(1200);
  // 紧凑卡片（非 1x1）的云台入口在「···」菜单里（78f4ff1）。
  let opened = await js(`(() => {
    const direct=document.querySelector('.camera-card [aria-label="云台控制"]');
    if (direct) { direct.click(); return true; }
    const more=document.querySelector('.camera-card [aria-label="更多操作"]');
    if (!more) return false;
    more.click();
    return 'menu';
  })()`);
  if (opened === 'menu') {
    await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
    opened = await clickText('[role="menuitem"]', '云台控制');
  }
  record('小窗云台按钮', opened === true);
  if (opened !== true) return;
  const pad = await session.waitFor(`!!document.querySelector('.ptz-pad')`, 4000);
  record('全屏打开云台方向盘', pad === true);
  if (!pad) return;
  const shape = await js(`(() => {
    const labels=[...document.querySelectorAll('.ptz-pad button')].map(b=>b.getAttribute('aria-label'));
    return { dirs: labels.filter(l=>['上','下','左','右'].includes(l)).length, hubs: labels.filter(l=>l==='收起云台方向盘').length };
  })()`);
  record('云台方向盘只有中心枢纽', shape.dirs === 4 && shape.hubs === 1, JSON.stringify(shape));
  const seq = await maxSeq();
  await js(`(() => {
    const b=[...document.querySelectorAll('.ptz-pad button')].find(x=>x.getAttribute('aria-label')==='上');
    if(!b) return false;
    b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1,button:0}));
    b.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,button:0}));
    return true;
  })()`);
  await sleep(800);
  const moves = (await logSince(seq)).filter((e) => e.path === '/ptz');
  record('云台方向指令', moves.some((m) => /move=up/.test(m.query)), JSON.stringify(moves.map((m) => m.query)));
  await key('Escape');
  await sleep(300);
}

async function s_all_layout() {
  await resetMock(true);
  await seed({ layout: 'all', gridLayout: 'all', hideBattery: false });
  const cols = await js(`getComputedStyle(document.querySelector('.camera-grid')).gridTemplateColumns.trim().split(/\\s+/).length`);
  record('全部布局', (await settings()).layout === 'all' && (await cards()) === 3 && cols === 3, `cards=${await cards()} cols=${cols}`);
}

async function s_room_subs() {
  await resetMock(true);
  await api('/__mock/rooms?mode=pair');
  await seed({ layout: '1x1', gridLayout: '1x1' });
  await click('[data-room="客厅"]');
  await sleep(600);
  const subs = await js(`document.querySelectorAll('.room-sub').length`);
  record('1x1 房间子列表', subs === 2, `subs=${subs}`);
  await js(`document.querySelectorAll('.room-sub')[1]?.click()`);
  await sleep(600);
  record('子项切换画面', (await settings()).single === 'cam_1002' && JSON.stringify(await cardNames()) === JSON.stringify(['cam_1002']));
  await resetMock(true);
}

async function s_aspect() {
  await resetMock(true);
  await seed({ display: 'fit', box: '16:9' });
  const fitClass = await js(`document.querySelector('.camera-grid')?.className.includes('fit')`);
  const ratio = await js(`(() => {
    const m=document.querySelector('.camera-card .card-media'); if(!m) return 0;
    const r=m.getBoundingClientRect(); return r.height ? r.width/r.height : 0;
  })()`);
  record('完整模式 16:9', fitClass === true && Math.abs(ratio - 16 / 9) < 0.06, `ratio=${ratio.toFixed(2)}`);
  await session.screenshot(resolve(SHOTS, '06-fit.png'));
  await seed({ display: 'fill', box: '16:9' });
  record('铺满模式恢复正常', !(await js(`document.querySelector('.camera-grid')?.className.includes('fit')`)));
}

async function s_room_layout_memory() {
  await resetMock(true);
  await seed({ scope: 'all', layout: '2x2', gridLayout: '2x2', roomLayouts: { 客厅: '1x2' } });
  await click('[data-room="客厅"]');
  await sleep(700);
  const afterRoom = await settings();
  record('进入房间恢复记忆布局', afterRoom.layout === '1x2', `layout=${afterRoom.layout}`);
  record('离开前记住 all 布局', afterRoom.roomLayouts?.all === '2x2', JSON.stringify(afterRoom.roomLayouts));
  await click('[aria-label="窗口数量"]');
  await session.waitFor(`document.querySelectorAll('[role="menuitem"]').length > 0`);
  await clickText('[role="menuitem"]', '6 窗口');
  await sleep(600);
  const saved = (await settings()).roomLayouts?.['客厅'];
  record('房间内切换布局被记忆', saved === '3x2', `saved=${saved}`);
}

async function s_relogin() {
  await resetMock(true);
  await seed();
  await openSettings();
  await clickTab('其他');
  await sleep(300);
  const has = await js(`[...document.querySelectorAll('[data-testid="settings-drawer"] button')].some(b=>b.textContent.includes('切换账号'))`);
  record('账号切换入口', has === true);
  if (has) {
    await clickText('[data-testid="settings-drawer"] button', '切换账号');
    await sleep(600);
    record('重新登录打开登录弹窗', await js(`!!document.querySelector('.login-card .set-tabs')`));
    await js(`document.querySelector('.login-card [aria-label="关闭"]')?.click()`);
    await sleep(300);
  }
}

async function s_copy() {
  await resetMock(true);
  await seed();
  await openSettings();
  await clickTab('其他');
  await sleep(300);
  await js(`(() => {
    const d = document.querySelector('[data-testid="settings-drawer"]');
    const row = [...d.querySelectorAll('.settings-row')].find(r => r.querySelector('span')?.textContent.trim() === '当前账号');
    row?.querySelector('.link-btn')?.click();
  })()`);
  await sleep(600);
  const toast = await js(`document.querySelector('.toast-host')?.textContent || ''`);
  record('复制账号有反馈', toast.length > 0, toast);
  await clickTab('关于');
  await sleep(300);
  await js(`[...document.querySelectorAll('[data-testid="settings-drawer"] .link-btn')].find(b=>b.textContent.includes('复制诊断信息'))?.click()`);
  await sleep(1500);
  const manual = await js(`!!document.querySelector('.manual-copy')`);
  const diagToast = await js(`document.querySelector('.toast-host')?.textContent || ''`);
  record('诊断信息支持手动复制兜底', manual === true || /已复制诊断信息/.test(diagToast), manual ? 'manual-copy' : diagToast);
  await js(`document.querySelector('.manual-copy button')?.click()`);
  const links = await js(`[...document.querySelectorAll('[data-testid="settings-drawer"] .link-btn')].map(b=>b.textContent.trim())`);
  record('设置页提供 GitHub 与提 Issue 快捷入口', links.some((t) => t.includes('打开主页')) && links.some((t) => t.includes('提交 Issue')), JSON.stringify(links));
  await closeDialog();
}

async function s_gateway() {
  await resetMock(true);
  await api('/__mock/gateway?enabled=1');
  await seed();
  await openSettings();
  await clickTab('其他');
  await sleep(400);
  const headerLogout = await js(`!!document.querySelector('.app-header [aria-label="退出登录"]')`);
  record('网关模式顶栏显示退出登录', headerLogout === true);

  const hasPwd = await js(`document.querySelectorAll('[data-testid="settings-drawer"] .pwd-form input').length === 3`);
  record('网关模式显示访问密码表单', hasPwd === true);
  if (hasPwd) {
    const seqPwd = await maxSeq();
    await setInput('.pwd-form input', 0, 'oldpass');
    await setInput('.pwd-form input', 1, 'newpass1');
    await setInput('.pwd-form input', 2, 'newpass1');
    await clickText('[data-testid="settings-drawer"] button', '修改密码');
    await sleep(700);
    const posts = (await logSince(seqPwd)).filter((e) => e.method === 'POST' && e.path === '/__imi/password');
    record('提交修改密码请求', posts.length === 1 && /"next":"newpass1"/.test(posts[0].body || ''), posts[0]?.body || '');
    const toastText = await js(`document.querySelector('.toast-host')?.textContent || ''`);
    record('改密码成功提示', /已修改|重新登录/.test(toastText), toastText);
  }

  if (headerLogout) {
    const seq = await maxSeq();
    await js(`document.querySelector('.app-header [aria-label="退出登录"]')?.click()`);
    await sleep(800);
    const out = (await logSince(seq)).filter((e) => e.path === '/__imi/logout');
    record('网关登出请求', out.length >= 1);
  }
  await resetMock(true);
}

async function s_viewer() {
  await resetMock(true);
  await seed();
  // Legacy desktop affordance: double-click the card surface.
  await js(`document.querySelector('.camera-card .card-media')?.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  const openedByDbl = await session.waitFor(`!!document.querySelector('.viewer')`, 2500);
  record('双击卡片进入全屏', openedByDbl);
  await sleep(400);
  const chromeHidden = await js(`!document.querySelector('.viewer-top')`);
  record('双击进入默认隐藏控制栏', chromeHidden === true);
  const rawInfo = await js(`(() => { const i=document.querySelector('video-stream .info'); return i ? getComputedStyle(i).display : 'absent'; })()`);
  record('隐藏播放器原始状态层', rawInfo === 'none' || rawInfo === 'absent', String(rawInfo));
  await js(`document.querySelector('.viewer-stage')?.click()`);
  await sleep(600);
  const chromeShown = await js(`(() => { const t=document.querySelector('.viewer-top'); if(!t) return false; const s=getComputedStyle(t); return s.display !== 'none' && t.getBoundingClientRect().width > 0; })()`);
  record('单击显示控制栏', chromeShown === true);
  const t0 = await js(`document.querySelector('.viewer-title b')?.textContent`);
  const strip = await js(`document.querySelectorAll('.filmstrip button').length`);
  record('全屏查看打开', !!t0 && strip === 2, `title=${t0} strip=${strip}`);
  await sleep(400);
  await js(`document.querySelector('.viewer-stage')?.click()`);
  await sleep(400);
  // 2026-12-01 平板反馈定案：单击切换显隐 —— 显示后再单击应收起。
  const hiddenAgain = await js(`!document.querySelector('.viewer-top')`);
  record('控制栏显示后单击再隐藏', hiddenAgain === true);
  await sleep(400);
  await key('ArrowRight');
  await sleep(500);
  const t1 = await js(`document.querySelector('.viewer-title b')?.textContent`);
  record('查看器 → 下一台', t1 !== t0, `${t0} -> ${t1}`);
  await session.screenshot(resolve(SHOTS, '04-viewer.png'));
  // Double-tap on the stage (not a control) closes the viewer.
  await js(`(() => { const s=document.querySelector('.viewer-stage'); s.click(); s.click(); })()`);
  await sleep(500);
  record('双击画面退出全屏', !(await js(`!!document.querySelector('.viewer')`)));
  // The ⛶ button still works and keeps chrome visible by default.
  await js(`document.querySelector('.camera-card [aria-label="全屏查看"]')?.click()`);
  await session.waitFor(`!!document.querySelector('.viewer')`);
  await sleep(500);
  record('按钮进入默认显示控制栏', await js(`!!document.querySelector('.viewer-top')`));
  await key('Escape');
  await sleep(400);
  record('Esc 关闭查看器', !(await js(`!!document.querySelector('.viewer')`)));
}

async function s_mute() {
  await resetMock(true);
  // go2rtc auto-mutes when play() rejects; with /api/ws mocked as 404 that
  // would mask the real mute state, so stub play() before the seed reload.
  const initId = await session.addInitScript('HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };');
  await seed();
  const players = () => js(`document.querySelectorAll('.player-host video-stream').length`);
  const audioCount = () => js(`[...document.querySelectorAll('.camera-card .player-host video')].filter((v) => !v.muted).length`);
  const clickSound = (name) => js(`(() => {
    const card = document.querySelector(${JSON.stringify(`.camera-card[data-name="${name}"]`)});
    const b = card && [...card.querySelectorAll('.card-actions button')].find((x) => ['静音','开启声音'].includes(x.getAttribute('aria-label')));
    if (!b) return false; b.click(); return true;
  })()`);
  const ownerIs = (name) => js(`(() => {
    const v = document.querySelector(${JSON.stringify(`.camera-card[data-name="${name}"] video-stream video`)});
    return !!v && v.muted === false;
  })()`);
  const noReconnect = () => js(`window.__players && window.__players.length === 2
    && window.__players.every((e, i) => e === document.querySelectorAll('.player-host video-stream')[i])`);
  const sidebarMute = () => js(`(() => {
    const b = document.querySelector('.sidebar-foot button[aria-label="全部静音"]');
    if (!b || b.disabled) return false; b.click(); return true;
  })()`);

  await session.waitFor(`document.querySelectorAll('.player-host video-stream').length >= 2`, 6000);
  const base = await players();
  await js(`window.__players = [...document.querySelectorAll('.player-host video-stream')]`);
  record('默认全部静音', (await audioCount()) === 0);

  await clickSound('cam_1001'); await sleep(500);
  record('开启单卡声音 → 仅该卡出声', (await audioCount()) === 1 && (await ownerIs('cam_1001')), `audio=${await audioCount()}`);
  record('开启单卡声音不重连播放器', await noReconnect());

  await clickSound('cam_1002'); await sleep(500);
  record('切到另一卡 → 声音独占转移', (await audioCount()) === 1 && (await ownerIs('cam_1002')) && !(await ownerIs('cam_1001')), `audio=${await audioCount()}`);
  record('切换音源零重连', await noReconnect());
  record('切换音源不残留播放器', (await players()) === base, `video-stream ${base} -> ${await players()}`);

  await clickSound('cam_1002'); await sleep(500);
  record('再点一次 → 全部静音', (await audioCount()) === 0);
  record('反复开关不残留播放器', (await players()) === base, `video-stream ${base} -> ${await players()}`);

  await clickSound('cam_1001'); await sleep(500);
  // Viewer follows the watched camera: opening cam_1002 while cam_1001 owns
  // audio must move the exclusive source instead of playing the wrong camera.
  await js(`document.querySelector(${JSON.stringify('.camera-card[data-name="cam_1002"] .card-media')})?.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await session.waitFor(`!!document.querySelector('.viewer')`, 2500);
  await sleep(900);
  record('查看器打开时音源跟随', (await ownerIs('cam_1002')) && !(await ownerIs('cam_1001')));
  const viewerAudio = await js(`(() => {
    const v = document.querySelector('.viewer .player-host video');
    return !!v && v.muted === false;
  })()`);
  record('查看器内当前摄像头出声', viewerAudio === true);
  await key('Escape'); await sleep(500);

  const mutedAll = await sidebarMute(); await sleep(600);
  record('侧栏全部静音', mutedAll && (await audioCount()) === 0);

  // Background sleep disposes players; on wake they remount without a user
  // gesture, so the audio source must reset and the UI must agree (all muted).
  await clickSound('cam_1001'); await sleep(500);
  await js(`window.dispatchEvent(new CustomEvent('imi-bg', { detail: { sleeping: true } }))`);
  await sleep(400);
  await js(`window.dispatchEvent(new CustomEvent('imi-bg', { detail: { sleeping: false } }))`);
  await sleep(1200);
  const mutedBtns = await js(`[...document.querySelectorAll('.camera-card .card-actions button')].filter((b) => b.getAttribute('aria-label') === '开启声音').length`);
  record('休眠唤醒后默认静音', (await audioCount()) === 0 && mutedBtns === 2, `audio=${await audioCount()} mutedBtns=${mutedBtns}`);
  await session.removeInitScript(initId);
}

async function s_clear() {
  await resetMock(true);
  await seed();
  await openSettings();
  await clickTab('其他');
  await sleep(300);
  const seq = await maxSeq();
  await clickText('[data-testid="settings-drawer"] button', '清空所有摄像头');
  await session.waitFor(`!!document.querySelector('[role="alertdialog"]')`);
  await clickText('[role="alertdialog"] button', '确定');
  await sleep(900);
  const dels = (await logSince(seq)).filter((e) => e.method === 'DELETE' && e.path === '/api/streams');
  record('清空发出 DELETE', dels.length >= 2, JSON.stringify(dels.map((d) => d.query)));
  // 断言「被清空的摄像头」的 meta 必须消失。mock 里还留着一路被 UI 过滤的
  // 门铃流（cam_2001，清空只删可见摄像头，与 legacy 一致），它的中文名缓存
  // 会被 imi-refresh 触发的 syncDeviceMeta 正常回填 —— 那是恢复链路的行为。
  const metaLeft = await js(`Object.keys(JSON.parse(localStorage.getItem('imi.meta')||'{}'))`);
  const cleared = !metaLeft.includes('cam_1001') && !metaLeft.includes('cam_1002');
  record('清空同时清理 meta', cleared, `metaKeys=${JSON.stringify(metaLeft)}`);
  await sleep(2600);
  record('清空后显示空状态', await js(`document.body.textContent.includes('还没有添加摄像头')`));
  await closeDialog();
}

async function s_reimport() {
  await resetMock(true);
  await seed();
  await openSettings();
  await clickTab('其他');
  await sleep(300);
  const seq = await maxSeq();
  await clickText('[data-testid="settings-drawer"] button', '重新读取设备');
  await sleep(1200);
  const roomsReq = (await logSince(seq)).filter((e) => e.source === 'helper' && e.path === '/rooms');
  record('重新读取设备 → /rooms?force=1', roomsReq.some((r) => /force=1/.test(r.query)), JSON.stringify(roomsReq.map((r) => r.query)));
  await closeDialog();
}

async function s_reimport_applies_rename() {
  // P1 regression: merge results were only dispatched when reconcileLensMeta
  // reported a change. reconcile is a no-op on single-lens installs, so a cloud
  // rename landed in localStorage but never in React state — "重新读取设备"
  // looked like it did nothing until a full page reload.
  //
  // Rooms are DISABLED on purpose: syncNicknames would otherwise apply the new
  // name itself and this scenario would pass for the wrong reason (verified by
  // mutation testing — with rooms on, breaking the merge dispatch goes undetected).
  await resetMock(false);
  await seed();
  await sleep(2600);
  const before = await js(`document.querySelector('.camera-card[data-name="cam_1001"] .card-title b')?.textContent || ''`);
  record('准备：首屏卡片有名字', !!before, before);

  // Rename the device in the "cloud" (sources only; rooms stays disabled).
  await api('/__mock/rename?from=客厅摄像头&to=花园摄像头&rooms=0');
  await openSettings();
  await clickTab('其他');
  await sleep(300);
  await clickText('[data-testid="settings-drawer"] button', '重新读取设备');
  await sleep(2800);
  await closeDialog();
  await sleep(1400);

  const after = await js(`document.querySelector('.camera-card[data-name="cam_1001"] .card-title b')?.textContent || ''`);
  record('重新读取设备后卡片标题跟随云端改名', after.includes('花园'), `before=${before} after=${after}`);
}

async function s_update() {
  await resetMock(true);
  await seed();
  await openSettings();
  await clickTab('关于');
  await sleep(300);
  const seq = await maxSeq();
  await clickText('[data-testid="settings-drawer"] button', '点击检查');
  await sleep(700);
  const toast = await js(`document.querySelector('.toast-host')?.textContent || ''`);
  record('检查更新按钮有反馈', toast.length > 0, toast);
  // 兜底发布页链接应优先走 gh-proxy 镜像
  await js(`window.__openOrig = window.open; window.__opened = ''; window.open = (u) => { window.__opened = u; return {}; }`);
  await clickText('[data-testid="settings-drawer"] button', '查看发布页');
  await sleep(200);
  const opened = await js(`String(window.__opened)`);
  record(
    '发布页链接镜像优先',
    opened.startsWith('https://gh-proxy.com/https://github.com/pigstrong9/IMI-LAN/releases/latest'),
    opened,
  );
  await js(`if (window.__openOrig) window.open = window.__openOrig`);
  await closeDialog();
}

// Android shell: window.IMIUpdate is injected before the page loads. Stub it
// with a scriptable status to exercise the native update UI end to end.
async function s_native_update() {
  await resetMock(true);
  const initId = await session.addInitScript(`
    window.__nu = { state: { state: 'idle', current: '2.1.2' }, calls: [] };
    window.IMIUpdate = {
      getStatus: () => JSON.stringify(window.__nu.state),
      check: (m) => { window.__nu.calls.push('check:' + !!m); },
      downloadAndInstall: () => { window.__nu.calls.push('download'); },
      installPending: () => { window.__nu.calls.push('install'); },
      openUnknownSources: () => { window.__nu.calls.push('unknown'); },
    };
  `);
  await seed();
  record('安卓桥：启动静默检查', await js(`window.__nu.calls.includes('check:false')`));
  await openSettings();
  await clickTab('关于');
  await sleep(400);
  record('安卓桥：初始显示点击检查', await js(`document.querySelector('[data-testid="settings-drawer"]').textContent.includes('点击检查')`));
  await clickText('[data-testid="settings-drawer"] button', '点击检查');
  await sleep(300);
  record('安卓桥：手动检查走原生', await js(`window.__nu.calls.includes('check:true')`));
  await js(`(() => {
    window.__nu.state = { state: 'available', current: '2.1.2', tag: 'v9.9.9', version: '9.9.9' };
    window.dispatchEvent(new Event('imi-native-update'));
  })()`);
  await sleep(900);
  record('安卓桥：发现新版显示下载按钮', await js(`document.querySelector('[data-testid="settings-drawer"]').textContent.includes('下载并安装 v9.9.9')`));
  record('安卓桥：设置出现更新红点', await js(`!!document.querySelector('.update-dot')`));
  await clickText('[data-testid="settings-drawer"] button', '下载并安装');
  await sleep(300);
  record('安卓桥：下载走原生', await js(`window.__nu.calls.includes('download')`));
  await js(`(() => { window.__nu.state = { state: 'downloading', current: '2.1.2', progress: 0.42, source: 'https://gh-proxy.com/' }; })()`);
  await sleep(900);
  record('安卓桥：下载进度与源', await js(`document.querySelector('[data-testid="settings-drawer"]').textContent.includes('正在下载 42%（gh-proxy.com）')`));
  await js(`(() => { window.__nu.state = { state: 'failed', current: '2.1.2', kind: 'unknown_sources' }; })()`);
  await sleep(900);
  record('安卓桥：未授权时引导授权', await js(`document.querySelector('[data-testid="settings-drawer"]').textContent.includes('去授权')`));
  await clickText('[data-testid="settings-drawer"] button', '去授权');
  await sleep(300);
  record('安卓桥：打开授权设置走原生', await js(`window.__nu.calls.includes('unknown')`));
  await js(`window.dispatchEvent(new Event('imi-resume'))`);
  await sleep(400);
  record('安卓桥：授权返回自动续装', await js(`window.__nu.calls.includes('install')`));
  await js(`(() => { window.__nu.state = { state: 'failed', current: '2.1.2', kind: 'integrity', detail: '安装包签名与当前应用不一致，已删除' }; })()`);
  await sleep(900);
  record('安卓桥：校验失败显示详情', await js(`document.querySelector('[data-testid="settings-drawer"]').textContent.includes('签名与当前应用不一致')`));
  await closeDialog();
  await session.removeInitScript(initId);
  await session.reload();
  await session.waitFor(`!!document.querySelector('.app-shell')`, 8000);
  await sleep(2200);
}

async function s_dead_controls() {
  await resetMock(true);
  await seed();
  await openSettings();
  // 复制类按钮只靠 toast 反馈，而连续两个相同 toast（复制失败）在 DOM 签名里
  // 无法区分 —— 记录 clipboard/execCommand 调用次数，真实复制即算有反馈。
  await js(`(() => {
    let n = 0;
    try {
      const el = navigator.clipboard;
      const orig = el && el.writeText ? el.writeText.bind(el) : null;
      if (orig) el.writeText = (...a) => { n += 1; return orig(...a); };
    } catch { /* noop */ }
    try {
      const orig = document.execCommand.bind(document);
      document.execCommand = (...a) => { n += 1; return orig(...a); };
    } catch { /* noop */ }
    window.__copySpy = () => n;
  })()`);
  const dead = [];
  const signature = async () => JSON.stringify(await js(`(() => {
    const grid=document.querySelector('.camera-grid');
    return {
      settings: localStorage.getItem('imi.settings'),
      toast: document.querySelector('.toast-host')?.textContent || '',
      dialogs: [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')]
        .map((d) => d.getAttribute('aria-label') || d.className || '').join('|'),
      grid: grid ? (grid.getAttribute('data-layout') + '|' + grid.getAttribute('style')) : '',
      net: 0,
    };
  })()`));
  for (const tab of ['显示', '云台', '其他']) {
    await clickTab(tab);
    await sleep(300);
    const descs = await js(`(() => {
      const d=document.querySelector('[data-testid="settings-drawer"]');
      return [...d.querySelectorAll('button:not([role="tab"]),[role="switch"]')].map(el => ({
        text: (el.textContent||'').trim().replace(/\\s+/g,' ').slice(0,24),
        aria: el.getAttribute('aria-label')||'',
        tag: el.tagName,
        external: el.dataset.external === '1',
        selected: el.classList.contains('on') || el.getAttribute('aria-checked')==='true' || el.checked === true || el.getAttribute('aria-pressed')==='true',
      }));
    })()`);
    for (const dsc of descs) {
      if (dsc.selected || dsc.external) continue;
      if (/关闭|清空|退出/.test(dsc.text) || dsc.aria === '关闭') continue;
      const beforeSig = await signature();
      const beforeNet = session.requests.length;
      const beforeLog = await maxSeq();
      const beforeCopies = await js(`window.__copySpy()`);
      const clicked = await js(`(() => {
        const d=document.querySelector('[data-testid="settings-drawer"]');
        const el=[...d.querySelectorAll('button:not([role="tab"]),[role="switch"]')].find(e =>
          (e.textContent||'').trim().replace(/\\s+/g,' ').slice(0,24) === ${JSON.stringify(dsc.text)} &&
          (e.getAttribute('aria-label')||'') === ${JSON.stringify(dsc.aria)});
        if (!el) return false;
        el.click(); return true;
      })()`);
      if (!clicked) continue;
      await sleep(650);
      const afterSig = await signature();
      const afterNet = session.requests.length;
      const afterLog = await maxSeq();
      const afterCopies = await js(`window.__copySpy()`);
      if (beforeSig === afterSig && beforeNet === afterNet && beforeLog === afterLog && beforeCopies === afterCopies) {
        dead.push({ tab, text: dsc.text, aria: dsc.aria, tag: dsc.tag });
      }
      // Close any nested dialog/sort that a control opened.
      await js(`(() => {
        const d=document.querySelector('.sort-card, .login-card, [role="alertdialog"]');
        if(d){ const c=[...d.querySelectorAll('button')].find(b=>/取消|关闭/.test(b.textContent)||b.getAttribute('aria-label')==='关闭'); c?.click(); }
      })()`);
      await sleep(200);
      if (!(await js(`!!document.querySelector('[data-testid="settings-drawer"]')`))) await openSettings();
    }
  }
  record('死控件扫描', dead.length === 0, dead.length ? `${dead.length} 个无反馈控件` : 'all controls reacted');
  writeFileSync(resolve(OUT, 'dead-controls.json'), JSON.stringify(dead, null, 2));
  await closeDialog();
}

async function s_wall() {
  await seed({ layout: '2x2' });
  await js(`location.href = location.pathname + '?wall=1'`);
  await sleep(2500);
  const wall = await session.waitFor(`document.querySelector('.app-shell')?.classList.contains('wall')`, 8000);
  record('?wall=1 直接进入墙模式', wall);

  const chrome = await js(`({
    header: !!document.querySelector('.app-header'),
    sidebar: !!document.querySelector('.sidebar'),
    status: !!document.querySelector('.status-bar'),
    cards: document.querySelectorAll('.camera-card').length,
  })`);
  record('墙模式隐藏工具栏', !chrome.header && !chrome.sidebar && !chrome.status && chrome.cards > 0, JSON.stringify(chrome));

  // Wall grid fills the screen with no empty slots: cells used == cameras shown.
  const grid = await js(`(() => {
    const g = document.querySelector('.camera-grid');
    if (!g) return null;
    const cols = getComputedStyle(g).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length;
    const cards = g.querySelectorAll('.camera-card').length;
    return { cols, rows: Math.ceil(cards / Math.max(1, cols)), cards };
  })()`);
  record('墙模式按画面数自适应拼格', !!grid && grid.cols > 0 && grid.cols * grid.rows === grid.cards, JSON.stringify(grid));

  // Unattended boot hides the exit × and the cursor until the pointer wakes.
  const idle = await js(`({
    cls: document.querySelector('.app-shell')?.classList.contains('wall-idle'),
    cursor: getComputedStyle(document.querySelector('.app-shell')).cursor,
    exitHidden: getComputedStyle(document.querySelector('.wall-exit')).display === 'none',
  })`);
  record('开机墙模式隐藏退出按钮与光标', idle.cls && idle.cursor === 'none' && idle.exitHidden, JSON.stringify(idle));

  await js(`window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))`);
  await sleep(200);
  const awake = await js(`({
    cls: document.querySelector('.app-shell')?.classList.contains('wall-idle'),
    cursor: getComputedStyle(document.querySelector('.app-shell')).cursor,
    exitShown: getComputedStyle(document.querySelector('.wall-exit')).display !== 'none',
  })`);
  record('鼠标移动后恢复退出按钮与光标', !awake.cls && awake.cursor !== 'none' && awake.exitShown, JSON.stringify(awake));

  await click('.wall-exit');
  await sleep(400);
  const exited = await js(`!document.querySelector('.app-shell')?.classList.contains('wall') && !!document.querySelector('.app-header')`);
  record('墙模式退出回首页', exited);

  // Leave the page on the plain URL so later scenarios do not inherit ?wall=1.
  await js(`location.href = location.pathname`);
  await sleep(1800);
  await session.waitFor(`!!document.querySelector('.app-header')`, 8000);
  const normal = await js(`!document.querySelector('.app-shell')?.classList.contains('wall')`);
  record('无参数回到普通首页', normal);
}

async function s_tv() {
  await seed({ layout: '2x2' });
  await js(`location.href = location.pathname + '?tv=1'`);
  await sleep(2500);
  const tv = await session.waitFor(`document.body.classList.contains('is-tv')`, 8000);
  record('TV 模式启用', tv);

  await session.waitFor(`!!document.querySelector('.camera-card .card-media')`, 8000);
  await sleep(600);
  const focused = await js(`document.activeElement?.className || ''`);
  record('TV 初始焦点在摄像头画面', /card-media/.test(focused), focused);

  await key('ArrowRight');
  await sleep(150);
  const right = await js(`({ cls: document.activeElement?.className || '', name: document.activeElement?.closest?.('.camera-card')?.dataset.name || '' })`);
  record('方向键移动到右侧画面', /card-media/.test(right.cls), JSON.stringify(right));

  await js(`(() => { const el = document.activeElement; el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  const viewer = await session.waitFor(`!!document.querySelector('.viewer')`, 6000);
  record('OK 打开查看器', viewer);
  await sleep(350);
  const vFocus = await js(`document.activeElement?.closest?.('.filmstrip') ? 'filmstrip' : (document.activeElement?.getAttribute('aria-label') || '')`);
  record('查看器初始焦点在胶片条', vFocus === 'filmstrip', vFocus);

  await js(`document.querySelector('.viewer .filmstrip button')?.focus()`);
  const before = await js(`document.activeElement?.textContent || ''`);
  await key('ArrowRight');
  await sleep(180);
  const after = await js(`({ text: document.activeElement?.textContent || '', strip: !!document.activeElement?.closest?.('.filmstrip') })`);
  record('查看器内方向键移动焦点', before !== after.text && after.strip, `${before} -> ${after.text}`);

  const closed = await js(`(window.__imiBack && window.__imiBack()) === true`);
  await session.waitFor(`!document.querySelector('.viewer')`, 4000);
  record('返回键关闭查看器', closed);
  await sleep(350);
  const restored = await js(`(() => {
    const el = document.activeElement;
    return { cls: el?.className || '', card: el?.closest?.('.camera-card')?.dataset.name || '' };
  })()`);
  record('返回后焦点回到摄像头画面', /card-media/.test(restored.cls) && !!restored.card, JSON.stringify(restored));

  await openSettings();
  await sleep(250);
  const inDrawer = await js(`!!document.activeElement?.closest?.('[data-testid="settings-drawer"]')`);
  record('设置弹窗焦点在内部', inDrawer);
  await key('ArrowDown');
  await sleep(150);
  const stillIn = await js(`!!document.activeElement?.closest?.('[data-testid="settings-drawer"]')`);
  record('设置内方向键不逃逸', stillIn);

  // HeroUI switches are checkbox inputs: arrows must move off them, OK must toggle.
  let sw = null;
  for (let i = 0; i < 10 && !sw; i += 1) {
    sw = await js(`(() => {
      const el = document.activeElement; if (!el) return null;
      const input = el.tagName === 'INPUT' ? el : el.querySelector?.('input[type="checkbox"]');
      if (!input && el.getAttribute('role') !== 'switch') return null;
      return { tag: el.tagName, type: input?.type || '', role: el.getAttribute('role') || '' };
    })()`);
    if (sw) break;
    await key('ArrowDown');
    await sleep(150);
  }
  record('方向键可聚焦开关', !!sw, JSON.stringify(sw));
  if (sw) {
    const checked = `(() => {
      const el = document.activeElement; if (!el) return null;
      const input = el.tagName === 'INPUT' ? el : el.querySelector?.('input[type="checkbox"]');
      return input ? !!input.checked : el.getAttribute('aria-checked');
    })()`;
    const before = await js(checked);
    await key('Enter');
    await sleep(350);
    const after = await js(checked);
    record('OK 可切换开关', String(before) !== String(after), `${before} -> ${after}`);
    await key('Enter');
    await sleep(200);
    await key('ArrowDown');
    await sleep(150);
    const moved = await js(`(() => {
      const el = document.activeElement;
      return !(el && (el.tagName === 'INPUT' || el.getAttribute('role') === 'switch'));
    })()`);
    record('方向键可离开开关', moved);
  }
  await closeDialog();

  // 1x1: focus movement must not also step the camera (double-action guard).
  await js(`(() => {
    const s = JSON.parse(localStorage.getItem('imi.settings') || '{}');
    s.layout = '1x1'; s.gridLayout = '1x1';
    localStorage.setItem('imi.settings', JSON.stringify(s));
    location.reload();
  })()`);
  await session.waitFor(`!!document.querySelector('.camera-card .card-media')`, 8000);
  await sleep(800);
  await js(`document.querySelector('.camera-card .card-media')?.focus()`);
  const singleBefore = await js(`JSON.parse(localStorage.getItem('imi.settings') || '{}').single || ''`);
  await key('ArrowLeft');
  await sleep(300);
  const singleAfter = await js(`JSON.parse(localStorage.getItem('imi.settings') || '{}').single || ''`);
  const leftFocus = await js(`document.activeElement?.closest?.('.sidebar') ? 'sidebar' : (document.activeElement?.className || '')`);
  record('1x1 TV 方向键不切摄像头', singleBefore === singleAfter, `${singleBefore} -> ${singleAfter}`);
  record('1x1 TV 方向键移动焦点', /sidebar|room/.test(leftFocus), leftFocus);

  // Focus is now in the sidebar: arrows must not fall back to stepping cameras.
  const sidebarBefore = singleAfter;
  await key('ArrowLeft');
  await sleep(300);
  const sidebarAfter = await js(`JSON.parse(localStorage.getItem('imi.settings') || '{}').single || ''`);
  record('1x1 TV 侧栏方向键不切摄像头', sidebarBefore === sidebarAfter, `${sidebarBefore} -> ${sidebarAfter}`);

  await js(`(() => {
    const s = JSON.parse(localStorage.getItem('imi.settings') || '{}');
    s.layout = '2x2'; s.gridLayout = '2x2';
    localStorage.setItem('imi.settings', JSON.stringify(s));
  })()`);
  await js(`location.href = location.pathname`);
  await sleep(2200);

  // Tablet regression: some tablets declare leanback, so the shell reports
  // isTv() while the device still has a touchscreen. That must keep the
  // normal dashboard instead of the 10-foot skin.
  const initId = await session.addInitScript(`
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
    window.IMIShell = { isTv: () => true, setFullscreen: () => {} };
  `);
  await js(`location.href = location.pathname`);
  await sleep(2200);
  const tabletTv = await js(`document.body.classList.contains('is-tv')`);
  record('触屏设备不套 TV 皮肤', tabletTv === false);
  await session.removeInitScript(initId);
}

async function s_events() {
  await resetMock(true);
  // Event/timeline entries are intentionally hidden in compact grids.
  await seed({ layout: '1x1', gridLayout: '1x1' });
  await sleep(400);
  const btn = `document.querySelector('.camera-card button[aria-label="云端事件"]')`;
  record('1 窗口卡片提供云端事件入口', await js(`!!${btn}`));
  if (!(await js(`!!${btn}`))) return;
  await js(`${btn}.click()`);
  record('云端事件页打开', await session.waitFor(`!!document.querySelector('.event-page')`, 6000));
  await sleep(700);
  const rows = await js(`document.querySelectorAll('.event-row').length`);
  record('云端事件列表渲染', rows >= 2, `rows=${rows}`);
  await js(`document.querySelector('.event-row')?.click()`);
  await sleep(900);
  const clipReq = session.requests.some((r) => /\/api\/xiaomi\/events\/clip/.test(r.url || ''));
  record('点击事件读取片段清单', clipReq);
  await js(`document.querySelector('.event-page-close')?.click()`);
  record('云端事件页可关闭', await session.waitFor(`!document.querySelector('.event-page')`, 4000));
}

async function s_recording() {
  await resetMock(true);
  await api('/__mock/gateway?enabled=1');
  await api('/__mock/recording?enabled=1');
  await seed();
  await openSettings();
  const hasTab = await clickTab('录像');
  record('网关录像模式显示录像 tab', hasTab === true);
  await sleep(600);
  const panelText = await js(`document.querySelector('[data-testid="recording-panel"]')?.textContent || ''`);
  const dirLabels = await js(`[...document.querySelectorAll('[data-testid="recording-panel"] .rec-dir-btn')].map((b) => b.textContent)`);
  record('录像面板显示状态与存储位置', /录像中（1\/1 路）/.test(panelText) && /已授权目录/.test(panelText) && dirLabels.length === 1 && !/应用数据/.test(JSON.stringify(dirLabels)), panelText.slice(0, 90));
  if (!hasTab) { await resetMock(true); return; }

  // 没有已授权共享目录：不提供应用数据选项，显示授权引导并禁用录像开关
  await api('/__mock/recording?nodir=1');
  await clickTab('显示');
  await sleep(150);
  await clickTab('录像');
  await sleep(700);
  const guideText = await js(`document.querySelector('[data-testid="rec-dir-guide"]')?.textContent || ''`);
  const guideDirs = await js(`document.querySelectorAll('[data-testid="recording-panel"] .rec-dir-btn').length`);
  const toggleDisabled = await js(`(() => { const p = document.querySelector('[data-testid="recording-panel"]'); const s = p && (p.querySelector('[role="switch"]') || p.querySelector('[aria-label="启用连续录像"]')); return s ? (!!s.disabled || s.getAttribute('aria-disabled') === 'true' || s.hasAttribute('data-disabled')) : null; })()`);
  record('无共享目录时显示授权引导并禁用录像开关', /文件夹授权/.test(guideText) && /监控录像/.test(guideText) && guideDirs === 0 && toggleDisabled === true, `guide=${guideText.slice(0, 40)} disabled=${toggleDisabled}`);
  await api('/__mock/recording?nodir=0');
  await clickTab('显示');
  await sleep(150);
  await clickTab('录像');
  await sleep(700);

  const seq = await maxSeq();
  await js(`(() => {
    const p = document.querySelector('[data-testid="recording-panel"]');
    const b = p && [...p.querySelectorAll('.seg button')].find((x) => x.textContent.trim() === '14 天');
    if (!b) return false; b.click(); return true;
  })()`);
  await sleep(700);
  const puts = (await logSince(seq)).filter((e) => e.method === 'PUT' && e.path === '/recording/settings');
  record('修改保留天数提交 PUT', puts.length === 1 && /"retention_days":14/.test(puts[0].body || ''), puts[0]?.body || '');

  const openedFiles = await js(`(() => {
    const p = document.querySelector('[data-testid="recording-panel"]');
    const b = p && [...p.querySelectorAll('button')].find((x) => x.textContent.includes('查看录像文件'));
    if (!b) return false; b.click(); return true;
  })()`);
  record('点击查看录像文件', openedFiles === true);
  record('录像回看抽屉打开', await session.waitFor(`!!document.querySelector('[data-testid="recording-drawer"]')`, 4000));
  await session.waitFor(`document.querySelectorAll('[data-testid="recording-drawer"] .rec-tl-seg').length === 2`, 4000);
  const segs = await js(`document.querySelectorAll('[data-testid="recording-drawer"] .rec-tl-seg').length`);
  const dayText = await js(`document.querySelector('[data-testid="recording-drawer"] [data-testid="rec-day"]')?.textContent || ''`);
  record('录像时间轴按日期渲染分片', segs === 2 && dayText === '12月20日', `segs=${segs} day=${dayText}`);
  await session.screenshot(resolve(SHOTS, '13-recording.png'));

  const seq2 = await maxSeq();
  await js(`(() => {
    const d = document.querySelector('[data-testid="recording-drawer"]');
    const b = d && d.querySelector('[data-testid="rec-delete"]');
    if (!b) return false; b.click(); return true;
  })()`);
  await session.waitFor(`!!document.querySelector('.confirm-card')`, 3000);
  await js(`(() => {
    const b = [...document.querySelectorAll('.confirm-card button')].find((x) => x.textContent.trim() === '确定');
    if (!b) return false; b.click(); return true;
  })()`);
  await sleep(700);
  const dels = (await logSince(seq2)).filter((e) => e.method === 'DELETE' && e.path === '/recording/file');
  const segsAfter = await js(`document.querySelectorAll('[data-testid="recording-drawer"] .rec-tl-seg').length`);
  record('删除录像提交 DELETE 并刷新时间轴', dels.length === 1 && segsAfter === 1, `dels=${dels.length} segs=${segsAfter}`);
  await js(`document.querySelector('[data-testid="recording-drawer"] [aria-label="关闭"]')?.click()`);
  await sleep(300);

  await api('/__mock/recording?enabled=0');
  await api('/__mock/gateway?enabled=0');
  await seed();
  await openSettings();
  const noTab = await clickTab('录像');
  const tabLabels = await js(`[...document.querySelectorAll('[data-testid="settings-drawer"] [role="tab"]')].map((x) => x.textContent.trim())`);
  record('非录像网关隐藏录像 tab', noTab === false && !tabLabels.includes('录像'), JSON.stringify(tabLabels));
  await closeDialog();
  await resetMock(true);
}

const ONLY = (process.env.VERIFY_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const scenarios = [
  ['mount', s_mount],
  ['layout header', s_layout_header],
  ['layout settings', s_layout_settings],
  ['rooms', s_rooms],
  ['rooms missing', s_rooms_missing],
  ['switches', s_switches],
  ['quality', s_quality],
  ['transcode', s_transcode],
  ['sort', s_sort],
  ['add camera', s_add_camera],
  ['add camera retry', s_add_camera_retry],
  ['dual lens', s_dual_lens],
  ['dual lens guard', s_dual_lens_guard],
  ['dual lens c500ch', s_dual_lens_c500ch],
  ['dual lens second client', s_dual_lens_second_client],
  ['dual lens delete fixed', s_dual_lens_delete_fixed],
  ['add failure scoped', s_add_failure_scoped],
  ['error guidance', s_error_guidance],
  ['delete camera', s_delete_camera],
  ['pause camera', s_pause_camera],
  ['mute', s_mute],
  ['viewer', s_viewer],
  ['viewer quality', s_viewer_quality],
  ['ptz', s_ptz],
  ['all layout', s_all_layout],
  ['room subs', s_room_subs],
  ['aspect fit', s_aspect],
  ['room layout memory', s_room_layout_memory],
  ['relogin', s_relogin],
  ['copy text', s_copy],
  ['gateway', s_gateway],
  ['recording', s_recording],
  ['clear', s_clear],
  ['reimport', s_reimport],
  ['reimport applies rename', s_reimport_applies_rename],
  ['update check', s_update],
  ['native update', s_native_update],
  ['cloud events', s_events],
  ['dead controls', s_dead_controls],
  ['wall boot', s_wall],
  ['tv navigator', s_tv],
].filter(([name]) => !ONLY.length || ONLY.includes(name));

const failedScenarios = [];
for (const [name, fn] of scenarios) {
  try {
    await fn();
  } catch (error) {
    failedScenarios.push(name);
    record(`${name} (crash)`, false, error.message);
  }
}

const errors = session.errors.filter((e) => !/Failed to load resource|api\/ws|favicon|19841/i.test(e.text));
record('控制台无异常', errors.length === 0, errors.slice(0, 5).map((e) => e.text).join(' | '));

const passed = results.filter((r) => r.ok).length;
const report = [
  '# 运行时验证报告',
  '',
  `- 时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
  `- 产物：\`web/\`（${resolve(APP, '../web')}）`,
  `- 浏览器：headless Edge via CDP`,
  `- 结果：${passed}/${results.length} 通过，${results.length - passed} 失败`,
  '',
  '## 场景结果',
  '',
  '| 状态 | 检查项 | 详情 |',
  '|---|---|---|',
  ...results.map((r) => `| ${r.ok ? '✅' : '❌'} | ${r.name} | ${(r.detail || '').replaceAll('|', '\\|')} |`),
  '',
  '## 死控件',
  '',
  (() => {
    try { return readFileSync(resolve(OUT, 'dead-controls.json'), 'utf8'); } catch { return '[]'; }
  })(),
  '',
  '## 截图',
  '',
  '- `shots/01-dashboard.png`',
  '- `shots/02-layout.png`',
  '- `shots/03-add.png`',
  '- `shots/04-viewer.png`',
  '',
  '## 未覆盖',
  '',
  '- 真实摄像头出画 / 编码（需要真机与可达设备）',
  '- Android 相册保存、触屏手势（需要 APK/真机）',
  '- APK 应用内更新的真实下载 / 签名校验 / 安装器（需要真机与新版本 Release）',
  '- 外部更新 API（api.github.com）',
].join('\n');

  writeFileSync(resolve(OUT, 'report.md'), report);
  writeFileSync(resolve(OUT, 'report.json'), JSON.stringify({ results, errors, failedScenarios }, null, 2));
  console.log(`\nreport -> ${resolve(OUT, 'report.md')}`);
  exitCode = passed === results.length ? 0 : 1;
  }
} finally {
  if (session) { try { await session.close(); } catch { /* noop */ } }
  if (mock) { try { await mock.close(); } catch { /* noop */ } }
  try {
    rmSync(resolve(OUT, 'profile'), { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
  } catch { /* Edge may still hold the profile on Windows; harmless */ }
}
process.exit(exitCode);
