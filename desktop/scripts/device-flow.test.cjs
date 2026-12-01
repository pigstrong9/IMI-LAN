const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const appSource = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');

function makeElement() {
  const classes = new Set();
  return {
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    value: '',
    style: { setProperty() {}, removeProperty() {} },
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
      contains: name => classes.has(name),
    },
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild() {},
    remove() {},
    focus() {},
  };
}

function makeHarness() {
  const elements = new Map();
  const document = {
    readyState: 'loading',
    hidden: false,
    body: makeElement(),
    documentElement: makeElement(),
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, makeElement());
      return elements.get(selector);
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement() { return makeElement(); },
  };
  const storage = new Map();
  const context = vm.createContext({
    console,
    document,
    window: { addEventListener() {} },
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    location: { search: '', hostname: '127.0.0.1', protocol: 'http:' },
    navigator: {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ columnGap: '14px' }),
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
  });
  vm.runInContext(appSource, context);
  return context;
}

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

test('add list follows the hide battery setting', async () => {
  const context = makeHarness();
  let rendered;
  context.api = async () => ({ sources: [normal, doorbell] });
  context.mergeDeviceMeta = () => {};
  context.renderDevices = sources => { rendered = sources; };
  context.showStep = () => {};
  context.closeAdd = () => {};
  context.toast = () => {};
  vm.runInContext('state.settings.hideBattery = true; state.streams = {}; state.meta = {};', context);

  await context.loadDevices('1', 'cn');

  assert.deepEqual(rendered, [normal]);
});

test('login returns to main view when every visible device is already added', async () => {
  const context = makeHarness();
  let closed = false;
  let rendered = false;
  const toasts = [];
  context.api = async () => ({ sources: [normal] });
  context.mergeDeviceMeta = () => {};
  context.renderDevices = () => { rendered = true; };
  context.showStep = () => {};
  context.closeAdd = () => { closed = true; };
  context.toast = message => toasts.push(message);
  context.refreshStreams = async () => {};
  vm.runInContext('state.settings.hideBattery = true; state.streams = { cam_1: {} }; state.meta = {};', context);

  await context.loadDevices('1', 'cn');

  assert.equal(closed, true);
  assert.equal(rendered, false);
  assert.ok(toasts.some(message => /没有可添加的新设备/.test(message)));
});

const anotherNormal = {
  name: '主卧摄像头',
  url: 'xiaomi://1:cn@192.0.2.3?did=3&model=chuangmi.camera.039c01',
  info: '',
};

test('opening add from an existing account does not show the modal when nothing is addable', async () => {
  const context = makeHarness();
  const toasts = [];
  context.api = async () => ({ sources: [normal] });
  context.toast = message => toasts.push(message);
  context.loadDevices = async () => {};
  vm.runInContext('state.user = "1"; state.region = "cn"; state.settings.hideBattery = true; state.streams = { cam_1: {} }; state.meta = {};', context);

  await context.openAdd();

  assert.equal(context.document.querySelector('#modalLogin').classList.contains('open'), false);
  assert.ok(toasts.includes('没有可添加的新设备'));
});

test('opening add from an existing account shows the modal only when something is addable', async () => {
  const context = makeHarness();
  let loaded;
  context.api = async () => ({ sources: [normal] });
  context.toast = () => {};
  context.loadDevices = async (user, region, data) => { loaded = data; };
  vm.runInContext('state.user = "1"; state.region = "cn"; state.settings.hideBattery = true; state.streams = {}; state.meta = {};', context);

  await context.openAdd();

  assert.equal(context.document.querySelector('#modalLogin').classList.contains('open'), true);
  assert.deepEqual(loaded, { sources: [normal] });
});

test('login keeps the picker open when an unadded visible device exists', async () => {
  const context = makeHarness();
  let closed = false;
  let rendered;
  context.api = async () => ({ sources: [normal, doorbell, anotherNormal] });
  context.mergeDeviceMeta = () => {};
  context.renderDevices = sources => { rendered = sources; };
  context.showStep = () => {};
  context.closeAdd = () => { closed = true; };
  context.toast = () => {};
  context.refreshStreams = async () => {};
  vm.runInContext('state.settings.hideBattery = true; state.streams = { cam_1: {} }; state.meta = {};', context);

  await context.loadDevices('1', 'cn');

  assert.equal(closed, false);
  assert.deepEqual(rendered, [normal, anotherNormal]);
});

function makeRoomHarness() {
  const context = makeHarness();
  context.cameraList = () => ['cam_1', 'cam_2'];
  context.cameraOnline = () => true;
  context.displayCameraName = name => name;
  context.roomLabel = name => name === 'cam_1' ? '客厅' : '主卧';
  context.roomIcon = () => 'i-grid9';
  context.icon = () => '';
  context.updateOnlineStatus = () => {};
  return context;
}

test('single-window all-rooms mode highlights all rooms', () => {
  const context = makeRoomHarness();
  vm.runInContext('state.settings.layout = "1x1"; state.settings.scope = "all"; state.settings.single = "cam_1";', context);

  context.renderRooms();

  const html = context.document.querySelector('#roomList').innerHTML;
  assert.match(html, /<button class="room on" data-all="1"/);
  assert.doesNotMatch(html, /<button class="room on" data-room=/);
});

test('single-window room mode still highlights the current room', () => {
  const context = makeRoomHarness();
  vm.runInContext('state.settings.layout = "1x1"; state.settings.scope = "room"; state.settings.single = "cam_1";', context);

  context.renderRooms();

  const html = context.document.querySelector('#roomList').innerHTML;
  assert.match(html, /<button class="room on" data-room="cam_1"/);
  assert.doesNotMatch(html, /<button class="room on" data-all="1"/);
});

test('card controls are pinned by default', () => {
  const context = makeHarness();
  assert.equal(vm.runInContext('state.settings.pinCardControls', context), true);
});

test('card control pinning toggles the body class', () => {
  const context = makeHarness();
  context.applyCardControlPin();
  assert.equal(context.document.body.classList.contains('pin-card-controls'), true);

  vm.runInContext('state.settings.pinCardControls = false;', context);
  context.applyCardControlPin();
  assert.equal(context.document.body.classList.contains('pin-card-controls'), false);
});

test('card bottom bar is outside the video media', () => {
  const media = appSource.indexOf('<div class="card-media">');
  const bottom = appSource.indexOf('<div class="card-bottom">');
  assert.ok(media >= 0 && bottom > media);
  assert.doesNotMatch(appSource.slice(media, bottom), /card-hero-info|card-tools|card-menu-btn/);
  assert.match(appSource.slice(bottom, bottom + 1800), /card-hero-info[\s\S]*card-tools[\s\S]*card-menu-btn/);
});

test('pinned card controls use a separate bottom bar and hide the more button', () => {
  const css = fs.readFileSync(path.join(root, 'web/style.css'), 'utf8');
  assert.match(css, /body\.pin-card-controls \.grid \.card-media\s*\{[^}]*flex:\s*1/s);
  assert.match(css, /body\.pin-card-controls \.grid \.card-bottom\s*\{[^}]*position:\s*relative/s);
  assert.match(css, /body\.pin-card-controls \.grid \.card-bottom \.card-menu-btn\s*\{[^}]*display:\s*none/s);
});

test('pinned bottom bar uses spare vertical space without shrinking width-limited video', () => {
  const context = makeHarness();
  const plain = vm.runInContext('gridCardMetrics(1200, 800, 2, 2, 14, 16 / 9, 0)', context);
  const pinned = vm.runInContext('gridCardMetrics(1200, 800, 2, 2, 14, 16 / 9, 42)', context);

  assert.equal(pinned.width, plain.width);
  assert.equal(pinned.mediaH, plain.mediaH);
  assert.equal(pinned.rowH, plain.rowH + 42);
});

test('pinned bottom bar keeps height-limited grids inside the viewport', () => {
  const context = makeHarness();
  const metrics = vm.runInContext('gridCardMetrics(1200, 500, 2, 2, 14, 16 / 9, 42)', context);

  assert.ok(metrics.rowH * 2 + 14 <= 500);
});

test('pinned bottom bar replaces IP with signal and includes IP in its tooltip', () => {
  const css = fs.readFileSync(path.join(root, 'web/style.css'), 'utf8');
  assert.match(css, /body\.pin-card-controls \.grid \.card-bottom \.ip\s*\{[^}]*display:\s*none/s);
  assert.match(css, /body\.pin-card-controls \.grid \.card-bottom \.signal\s*\{[^}]*display:\s*inline-flex/s);
  assert.match(appSource, /const currentIp = state\.meta\[name\]\?\.ip \|\| ip;/);
  assert.match(appSource, /const tip = currentIp \? `\$\{text\} · IP \$\{currentIp\}` : text;/);
});

const noDid = {
  name: '未知设备',
  url: 'xiaomi://1:cn@192.0.2.9?model=unknown.model',
  info: '',
};

test('a source without did is still addable', () => {
  const context = makeHarness();
  vm.runInContext('state.streams = {}; state.meta = {};', context);
  assert.equal(vm.runInContext('hasAddableDevice([{ url: "xiaomi://1:cn@192.0.2.9?model=x" }])', context), true);
});

test('opening add shows the modal for a source without did', async () => {
  const context = makeHarness();
  const toasts = [];
  let loaded;
  context.api = async () => ({ sources: [noDid] });
  context.toast = message => toasts.push(message);
  context.loadDevices = async (user, region, data) => { loaded = data; };
  vm.runInContext('state.user = "1"; state.region = "cn"; state.settings.hideBattery = true; state.streams = {}; state.meta = {};', context);

  await context.openAdd();

  assert.equal(context.document.querySelector('#modalLogin').classList.contains('open'), true);
  assert.equal(toasts.includes('没有可添加的新设备'), false);
  assert.deepEqual(loaded, { sources: [noDid] });
});

test('a failed device lookup still opens the modal on the login step', async () => {
  const context = makeHarness();
  let step;
  context.api = async () => { throw Object.assign(new Error('HTTP 401'), { status: 401 }); };
  context.toast = () => {};
  context.showStep = name => { step = name; };
  context.setLoginTab = () => {};
  context.startQrLogin = () => {};
  vm.runInContext('state.user = "1"; state.region = "cn";', context);

  await context.openAdd();

  assert.equal(context.document.querySelector('#modalLogin').classList.contains('open'), true);
  assert.equal(step, 'login');
});

test('the reserved card bar height matches the CSS bottom bar', () => {
  const css = fs.readFileSync(path.join(root, 'web/style.css'), 'utf8');
  const jsHeight = Number(appSource.match(/const CARD_BAR_H = (\d+)/)?.[1]);
  assert.ok(jsHeight > 0, 'app.js must expose a named CARD_BAR_H');

  const rule = css.match(/body\.pin-card-controls \.grid \.card-bottom\s*\{[^}]*\}/s);
  assert.ok(rule, 'pinned card-bottom rule missing');
  const cssHeight = Number(rule[0].match(/min-height:\s*(\d+)px/)?.[1]);
  assert.equal(jsHeight, cssHeight);
});
