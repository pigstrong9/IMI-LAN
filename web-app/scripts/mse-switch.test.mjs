// MSE 播放（forceMse）实验开关回归测试。
//
// 背景：桌面 Electron / 浏览器默认走 'webrtc,mse,mjpeg'，首个
// RTCPeerConnection 构造同步阻塞 ~1.8s。设置里新增 forceMse 开关后，开启时
// 播放器模式退化成安卓壳的 'mse,mjpeg'（不建 PC），RTCP 预热也要跳过。
//
// pickPlayerMode 定义在含 JSX / React / platform 依赖的 VideoStreamElement.jsx
// 里，Node 无法直接 import；这里沿用仓库既有做法：纯数据部分（DEFAULT_SETTINGS、
// rtcWarm）真实 import，组件/JSX 侧的接线与判定用源码静态断言兜底（QA 另有
// 浏览器级验证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const { DEFAULT_SETTINGS } = await import('../src/lib/storage.js');
const { shouldWarmRtc } = await import('../src/lib/rtcWarm.js');

const videoSource = read('../src/player/VideoStreamElement.jsx');
const settingsDrawerSource = read('../src/components/SettingsDrawer.jsx');
const cameraCardSource = read('../src/components/CameraCard.jsx');
const viewerSource = read('../src/components/Viewer.jsx');
const mainSource = read('../src/main.jsx');

test('DEFAULT_SETTINGS: forceMse 默认 false（不影响现有行为）', () => {
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, 'forceMse'), true);
  assert.equal(DEFAULT_SETTINGS.forceMse, false);
});

test('pickPlayerMode: 签名接受 forceMse 且默认 false，开启时返回 mse,mjpeg', () => {
  const decl = videoSource.match(/export function pickPlayerMode\(\{[^}]*\}[^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(decl, '未找到 pickPlayerMode 定义');
  const body = decl[0];
  assert.match(body, /forceMse\s*=\s*false/, 'forceMse 必须有默认值 false');
  assert.match(
    body,
    /\(isTauri \|\| hasShell \|\| forceMse\) \? 'mse,mjpeg' : 'webrtc,mse,mjpeg'/,
    'forceMse 开启时必须与 isTauri/hasShell 一样返回 mse,mjpeg，关闭时仍为 webrtc,mse,mjpeg',
  );
});

test('CameraCard / Viewer 调用 pickPlayerMode 时透传 settings.forceMse', () => {
  for (const [name, src] of [['CameraCard.jsx', cameraCardSource], ['Viewer.jsx', viewerSource]]) {
    assert.match(
      src,
      /pickPlayerMode\(\{[^}]*forceMse:\s*!!state\.settings\.forceMse[^}]*\}\)/,
      `${name} 调用 pickPlayerMode 必须传 forceMse: !!state.settings.forceMse`,
    );
    assert.match(src, /mode=\{playerMode\}/, `${name} 必须把 playerMode 传给 VideoStreamElement`);
  }
});

test('SettingsDrawer: 「其他」页签提供 MSE 播放（实验）开关，安卓壳隐藏，走 patch 持久化', () => {
  assert.match(settingsDrawerSource, /MSE 播放（实验）/);
  assert.match(
    settingsDrawerSource,
    /<Toggle label="MSE 播放（实验）" checked=\{!!s\.forceMse\}[\s\S]{0,80}onChange=\{\(v\) => patch\(\{ forceMse: v \}\)\}/,
    '开关必须绑定 s.forceMse，并通过 patch({ forceMse: v }) 持久化',
  );
  assert.match(
    settingsDrawerSource,
    /!HAS_SHELL && <>[\s\S]{0,400}MSE 播放（实验）/,
    'MSE 开关只在非安卓壳环境显示（安卓壳本身就是 MSE）',
  );
  assert.match(settingsDrawerSource, /关闭 WebRTC，只用 MSE 播放/);
  // 开关必须落在 tab === 'more' 这一段里
  const moreIdx = settingsDrawerSource.indexOf("tab === 'more'");
  const toggleIdx = settingsDrawerSource.indexOf('MSE 播放（实验）');
  assert.ok(moreIdx > 0 && toggleIdx > moreIdx, 'MSE 开关应位于「其他（more）」页签内');
});

test('main.jsx: 预热前安全读取 localStorage 里的 forceMse 并传给 shouldWarmRtc', () => {
  assert.match(mainSource, /localStorage\.getItem\('imi\.settings'\)/, '必须从 imi.settings 读取设置');
  assert.match(mainSource, /forceMse\s*=\s*!!\(s && s\.forceMse\)/, '必须按布尔读取 forceMse');
  assert.match(
    mainSource,
    /shouldWarmRtc\(\{[^}]*hasShell:\s*HAS_SHELL[^}]*isTauri:\s*IS_TAURI[^}]*forceMse[^}]*\}\)/,
    'shouldWarmRtc 调用必须带上 forceMse',
  );
  // JSON.parse 与 localStorage 访问都必须在 try/catch 里，坏设置不能影响挂载
  const block = mainSource.match(/try\s*\{[\s\S]*?localStorage\.getItem\('imi\.settings'\)[\s\S]*?\}\s*catch/);
  assert.ok(block, '读取/解析 localStorage 设置必须包在 try/catch 中');
});

test('rtcWarm: forceMse 开启时跳过预热，关闭时保持原行为', () => {
  assert.equal(shouldWarmRtc({ forceMse: true, hasShell: false, isTauri: false, hasRtc: true }), false);
  assert.equal(shouldWarmRtc({ forceMse: false, hasShell: false, isTauri: false, hasRtc: true }), true);
  // 默认参数不传 forceMse 等价 false（兼容现有调用）
  assert.equal(shouldWarmRtc({ hasRtc: true }), true);
});
