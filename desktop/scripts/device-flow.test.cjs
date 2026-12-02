const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const loadEsm = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const normal = {
  name: '客厅摄像头',
  url: 'xiaomi://1:cn@192.0.2.1?did=1&model=chuangmi.camera.029a02',
  info: '',
};
const doorbell = {
  name: '智能门铃',
  url: 'xiaomi://1:cn@192.0.2.2?did=2&model=madv.cateye.mi3',
  info: '',
};
const anotherNormal = {
  name: '主卧摄像头',
  url: 'xiaomi://1:cn@192.0.2.3?did=3&model=chuangmi.camera.039c01',
  info: '',
};
const noDid = {
  name: '未知设备',
  url: 'xiaomi://1:cn@192.0.2.9?model=unknown.model',
  info: '',
};

test('add list follows the hide battery setting', async () => {
  const { prepareDeviceRows } = await loadEsm('web-app/src/lib/devices.js');
  const rows = prepareDeviceRows([normal, doorbell], { hideBattery: true, meta: {}, streams: {} });
  assert.deepEqual(rows.map((r) => r.streamName), ['cam_1']);

  const allRows = prepareDeviceRows([normal, doorbell], { hideBattery: false, meta: {}, streams: {} });
  assert.deepEqual(allRows.map((r) => r.streamName), ['cam_1', 'cam_2']);
});

test('login returns to main view when every visible device is already added', async () => {
  const { prepareDeviceRows, hasAddableDevice } = await loadEsm('web-app/src/lib/devices.js');
  const opts = { hideBattery: true, meta: {}, streams: { cam_1: {} } };
  const rows = prepareDeviceRows([normal], opts);
  assert.equal(rows.length, 1);
  assert.equal(rows.every((r) => r.added), true);
  assert.equal(hasAddableDevice([normal], opts), false);

  const modalsSrc = read('web-app/src/components/Modals.jsx');
  assert.match(modalsSrc, /rows\.length > 0 && rows\.every\(\(row\) => row\.added\)[\s\S]*没有可添加的新设备[\s\S]*onClose\?\.\(\)/);
});

test('opening add from an existing account does not show the modal when nothing is addable', async () => {
  const { hasAddableDevice } = await loadEsm('web-app/src/lib/devices.js');
  assert.equal(hasAddableDevice([normal], { hideBattery: true, meta: {}, streams: { cam_1: {} } }), false);

  const dashSrc = read('web-app/src/components/Dashboard.jsx');
  assert.match(dashSrc, /if \(!addable\)\s*\{\s*toast\('没有可添加的新设备'\);\s*return;\s*\}/);
});

test('opening add from an existing account shows the modal only when something is addable', async () => {
  const { hasAddableDevice } = await loadEsm('web-app/src/lib/devices.js');
  assert.equal(hasAddableDevice([normal], { hideBattery: true, meta: {}, streams: {} }), true);

  const dashSrc = read('web-app/src/components/Dashboard.jsx');
  assert.match(dashSrc, /setAddModal\(\{\s*step:\s*'picker',\s*sources\s*\}\)/);
});

test('login keeps the picker open when an unadded visible device exists', async () => {
  const { prepareDeviceRows, hasAddableDevice } = await loadEsm('web-app/src/lib/devices.js');
  const opts = { hideBattery: true, meta: {}, streams: { cam_1: {} } };
  const rows = prepareDeviceRows([normal, doorbell, anotherNormal], opts);
  assert.deepEqual(rows.map((r) => r.streamName), ['cam_1', 'cam_3']);
  assert.equal(rows[0].added, true);
  assert.equal(rows[1].added, false);
  assert.equal(hasAddableDevice([normal, doorbell, anotherNormal], opts), true);
});

test('single-window all-rooms mode highlights all rooms', () => {
  const sidebarSrc = read('web-app/src/components/RoomSidebar.jsx');
  assert.match(sidebarSrc, /const scopeAll = state\.settings\.scope === 'all';/);
  assert.match(sidebarSrc, /const activeRoom = scopeAll \? '' :/);
  assert.match(sidebarSrc, /className=\{`room-item\$\{scopeAll \? ' on' : ''\}`\}/);
});

test('single-window room mode still highlights the current room', () => {
  const sidebarSrc = read('web-app/src/components/RoomSidebar.jsx');
  assert.match(sidebarSrc, /const active = !!activeRoom && label === activeRoom;/);
  assert.match(sidebarSrc, /className=\{`room-item\$\{active \? ' on' : ''\}`\}/);
});

test('card controls are pinned by default', async () => {
  const { DEFAULT_SETTINGS } = await loadEsm('web-app/src/lib/storage.js');
  assert.equal(DEFAULT_SETTINGS.pinCardControls, true);
});

test('card control pinning toggles the shell class', () => {
  const dashSrc = read('web-app/src/components/Dashboard.jsx');
  assert.match(dashSrc, /state\.settings\.pinCardControls === false \? ' no-pin' : ''/);
});

test('card bottom bar is outside the video media', () => {
  const cardSrc = read('web-app/src/components/CameraCard.jsx');
  const media = cardSrc.indexOf('className="card-media"');
  const bar = cardSrc.indexOf('<div className="card-bar">');
  assert.ok(media >= 0 && bar > media);
  assert.doesNotMatch(cardSrc.slice(media, bar), /card-info|card-actions/);
  assert.match(cardSrc.slice(bar), /card-info[\s\S]*card-meta[\s\S]*card-actions/);
});

test('pinned card controls use a separate bottom bar and hide on hover only when unpinned', () => {
  const css = read('web-app/src/components/dashboard.css');
  assert.match(css, /\.card-media\s*\{[^}]*flex:\s*1/s);
  assert.match(css, /\.card-bar\s*\{[^}]*min-height:\s*36px/s);
  assert.match(css, /\.app-shell\.no-pin \.card-bar\s*\{[^}]*position:\s*absolute/s);
});

test('pinned bottom bar uses spare vertical space without shrinking width-limited video', async () => {
  const { gridCardMetrics } = await loadEsm('web-app/src/lib/layout.js');
  const plain = gridCardMetrics(1200, 800, 2, 2, 14, 16 / 9, 0);
  const pinned = gridCardMetrics(1200, 800, 2, 2, 14, 16 / 9, 36);

  assert.equal(pinned.width, plain.width);
  assert.equal(pinned.mediaH, plain.mediaH);
  assert.equal(pinned.rowH, plain.rowH + 36);
});

test('pinned bottom bar keeps height-limited grids inside the viewport', async () => {
  const { gridCardMetrics } = await loadEsm('web-app/src/lib/layout.js');
  const metrics = gridCardMetrics(1200, 500, 2, 2, 14, 16 / 9, 36);

  assert.ok(metrics.rowH * 2 + 14 <= 500);
});

test('card bottom bar shows signal with IP in its tooltip', async () => {
  const { signalTip } = await loadEsm('web-app/src/lib/signal.js');
  assert.equal(signalTip(4, '192.168.1.9'), '链路质量 4/5 · IP 192.168.1.9');
  assert.equal(signalTip(3), '链路质量 3/5');
  assert.equal(signalTip(3, '', 1.234), '链路质量 3/5 · 1.23 Mbps');

  const cardSrc = read('web-app/src/components/CameraCard.jsx');
  assert.match(cardSrc, /<Signal level=\{signal\} ip=\{camera\.ip\} rate=\{rate\} \/>/);
});

test('a source without did is still addable', async () => {
  const { hasAddableDevice } = await loadEsm('web-app/src/lib/devices.js');
  assert.equal(hasAddableDevice([noDid], { hideBattery: true, meta: {}, streams: {} }), true);
});

test('opening add shows the modal for a source without did', async () => {
  const { prepareDeviceRows, hasAddableDevice } = await loadEsm('web-app/src/lib/devices.js');
  const rows = prepareDeviceRows([noDid], { hideBattery: true, meta: {}, streams: {} });
  assert.equal(rows.length, 1);
  assert.match(rows[0].streamName, /^cam_[0-9a-z]+$/);
  assert.equal(hasAddableDevice([noDid], { hideBattery: true, meta: {}, streams: {} }), true);
});

test('a failed device lookup still opens the modal on the login step', () => {
  const dashSrc = read('web-app/src/components/Dashboard.jsx');
  assert.match(dashSrc, /catch\s*\{\s*setAddModal\(\{\s*step:\s*'login'\s*\}\);\s*\}/);
});

test('the reserved card bar height matches the CSS bottom bar', async () => {
  const { CARD_BAR_H } = await loadEsm('web-app/src/lib/layout.js');
  assert.ok(CARD_BAR_H > 0, 'layout.js must expose a positive CARD_BAR_H');

  const css = read('web-app/src/components/dashboard.css');
  const rule = css.match(/\.card-bar\s*\{[^}]*\}/s);
  assert.ok(rule, 'card-bar CSS rule missing');
  const cssHeight = Number(rule[0].match(/min-height:\s*(\d+)px/)?.[1]);
  assert.equal(CARD_BAR_H, cssHeight);
});
