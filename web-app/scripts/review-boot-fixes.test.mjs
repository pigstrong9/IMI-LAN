// 代码评审修复回归测试（PR #25 的 L2/L3 问题：L2-01 / L2-02 / L2-03 / L3-S-01 / L3-P-01）。
// 纯逻辑模块（sameStreams、whenDefinedWithTimeout）用真实 import 做行为断言；
// 依赖 JSX/React 的接线（seed 不派发 streams、Viewer 失败态、Dashboard 依赖）沿用
// 仓库既有做法做源码静态断言（QA 另有浏览器级验证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sameStreams, readStreamsCache, writeStreamsCache, removeStreamsCache } from '../src/lib/streams.js';
import { whenDefinedWithTimeout } from '../src/lib/domReady.js';
import { transcodeOn } from '../src/lib/transcode.js';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const engineSource = read('../src/state/useAppEngine.js');
const viewerSource = read('../src/components/Viewer.jsx');
const dashboardSource = read('../src/components/Dashboard.jsx');
const videoSource = read('../src/player/VideoStreamElement.jsx');
const cameraCardSource = read('../src/components/CameraCard.jsx');
const appHeaderSource = read('../src/components/AppHeader.jsx');
const rtcWarmSource = read('../src/lib/rtcWarm.js');

function withStorage(data, fn) {
  const saved = globalThis.localStorage;
  const map = new Map(Object.entries(data));
  globalThis.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
  try {
    return fn(map);
  } finally {
    if (saved === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = saved;
  }
}

// ---------------------------------------------------------------- L3-S-01: sameStreams 计数器归一化
const frame = (over = {}) => ({
  cam_1: {
    producers: [{ url: 'xiaomi://***@192.0.2.1?did=1', bytes_recv: 100, bytes: 100, packets: 10, drops: 0, bytes_send: 50, ...over }],
    consumers: [],
  },
});

test('sameStreams: go2rtc 同一帧递增的 bytes / packets / drops / bytes_send 均被归一化', () => {
  assert.equal(sameStreams(frame(), frame({ bytes_recv: 999, bytes: 999, packets: 88, drops: 7, bytes_send: 777 })), true,
    '仅累计计数器变化不应视为流列表变化（否则每 2s 重渲染 + 重写缓存）');
});

test('sameStreams: 结构变化仍然被识别', () => {
  assert.equal(sameStreams(frame(), { cam_1: frame().cam_1, cam_2: { producers: [] } }), false, '新增流');
  assert.equal(sameStreams(frame(), frame({ url: 'xiaomi://***@192.0.2.2?did=2' })), false, 'producer url 变化');
  assert.equal(sameStreams(frame(), { ...frame(), cam_1: { ...frame().cam_1, consumers: [{ id: 'c1' }] } }), false, '消费者变化');
});

test('sameStreams: 不可序列化的输入安全返回 false（不抛）', () => {
  const circular = {};
  circular.self = circular;
  assert.equal(sameStreams(circular, {}), false);
});

// ---------------------------------------------------------------- L2-03: whenDefined 超时
test('whenDefinedWithTimeout: 元素已注册时立即 resolve', async () => {
  const registry = { get: () => function VideoStream() {}, whenDefined: () => Promise.reject(new Error('should not be called')) };
  await whenDefinedWithTimeout(registry, 'video-stream', 20);
});

test('whenDefinedWithTimeout: whenDefined 稍后 resolve 时 resolve', async () => {
  let release;
  const registry = { get: () => undefined, whenDefined: () => new Promise((r) => { release = r; }) };
  const p = whenDefinedWithTimeout(registry, 'video-stream', 200);
  setTimeout(() => release(), 5);
  await p;
});

test('whenDefinedWithTimeout: 元素永不注册时在超时后 reject（TLA 失败不触发 error 的兜底）', async () => {
  const registry = { get: () => undefined, whenDefined: () => new Promise(() => {}) };
  const started = Date.now();
  await assert.rejects(() => whenDefinedWithTimeout(registry, 'video-stream', 25), /video-stream not defined within 25ms/);
  assert.ok(Date.now() - started >= 15, '必须在超时窗口之后才 reject');
});

test('whenDefinedWithTimeout: whenDefined reject 时透传错误', async () => {
  const registry = { get: () => undefined, whenDefined: () => Promise.reject(new Error('bad name')) };
  await assert.rejects(() => whenDefinedWithTimeout(registry, 'video-stream', 200), /bad name/);
});

test('whenDefinedWithTimeout: 没有 customElements 时 reject 而不是挂起', async () => {
  await assert.rejects(() => whenDefinedWithTimeout(null, 'video-stream', 20), /customElements unavailable/);
});

// ---------------------------------------------------------------- L2-03 接线
test('VideoStreamElement: onload 后带超时等待注册，失败时复位 loadPromise 以允许重试', () => {
  assert.match(videoSource, /whenDefinedWithTimeout\(customElements, 'video-stream', REGISTER_TIMEOUT_MS\)/);
  const onload = videoSource.slice(videoSource.indexOf('script.onload = () => {'), videoSource.indexOf('script.onerror'));
  assert.ok(onload.length > 0, '未找到 script.onload');
  assert.match(onload, /loadPromise = null;/, '注册失败（超时/异常）必须清空 loadPromise，否则重试复用同一个失败的 promise');
});

// ---------------------------------------------------------------- L2-02: seed 不把缓存派发为权威 state.streams
test('useAppEngine: 首屏 seed 只调用 onStreams 画卡片，不 dispatch streams（防止幽灵流被转码 effect PUT 回引擎）', () => {
  const start = engineSource.indexOf('const seedTimer = setTimeout(');
  assert.ok(start >= 0, '未找到 seedTimer');
  const end = engineSource.indexOf('}, 0);', start);
  const seedBlock = engineSource.slice(start, end + 7);
  assert.doesNotMatch(seedBlock, /dispatch\(\s*\{\s*type:\s*'streams'/, 'seed 不能 dispatch streams，否则 state.streams/cameras 会驱动 transcode effect 写回已删除的流');
  assert.match(seedBlock, /onStreamsRef\.current\?\.\(cachedStreams\)/, 'seed 仍须调用 onStreams 先渲染缓存卡片');
});

// ---------------------------------------------------------------- L2-01: Viewer 失败态
test('Viewer: 失败态停掉连接占位/慢提示并给出重试，errored 与 slow 互斥', () => {
  assert.match(viewerSource, /const \[errored, setErrored\] = useState\(false\);/, '缺少 errored 状态');
  assert.match(viewerSource, /const \[attempt, setAttempt\] = useState\(0\)/);
  assert.match(viewerSource, /!viewerStill && !slow && !errored/, '无封面占位必须在 slow/errored 时隐藏');
  assert.match(viewerSource, /viewerStill && !slow && !errored/, '封面提示胶囊必须在 slow/errored 时隐藏');
  assert.match(viewerSource, /className="viewer-error"/, '缺少失败态提示与重试入口');
  assert.match(viewerSource, /className="state-pill err"[\s\S]{0,40}失败/);
  assert.match(viewerSource, /onStatus=\{\(text\) => \{[\s\S]{0,120}setErrored\(true\)/, 'playstatus 错误文本必须置 errored');
  assert.match(viewerSource, /onError=\{\(\) => \{[\s\S]{0,120}setErrored\(true\)/, '播放器 onError 必须置 errored');
  assert.match(viewerSource, /reloadKey=\{`\$\{attempt\}:\$\{state\.reloadEpoch \|\| 0\}`\}/, '重试需要推进 reloadKey 重建播放器');
  assert.match(viewerSource, /if \(live \|\| errored\) return undefined;/, 'errored 后不应再启动 12s slow 计时');
});

// ---------------------------------------------------------------- L3-P-01: 转码档位 effect 缺 src 时按 streamUrls 指纹补写
test('Dashboard: 缺 src 时记为 pending，streamUrls 指纹变化后重试一次（不直接依赖每 2s 变更的 streamUrls 对象）', () => {
  const m = dashboardSource.match(/\}, \[transcodeActive, cameraNames, state\.settings\.layout,([^\]]*)\]\);?/);
  assert.ok(m, '未找到 transcode 同步 effect 的依赖数组');
  assert.match(m[1], /srcRetryTick/, '依赖数组应包含补写触发器 srcRetryTick');
  assert.doesNotMatch(m[1], /state\.streamUrls/, '不能直接依赖 state.streamUrls（每 2s 新对象会重跑并把 ffmpeg 写回）');
  assert.match(dashboardSource, /const pendingSrcRef = useRef\(new Set\(\)\);/);
  assert.match(dashboardSource, /if \(!src\) \{ pendingSrcRef\.current\.add\(name\); continue; \}/, '取不到 src 时必须记录待补写');
  assert.match(dashboardSource, /const streamUrlSig = useMemo\([\s\S]{0,240}?\[cameras, state\.streamUrls\]/, '缺 streamUrls 指纹');
  assert.match(dashboardSource, /pendingSrcRef\.current\.clear\(\);\s*\n\s*setSrcRetryTick\(\(n\) => n \+ 1\);/, 'streamUrls 指纹变化后必须触发一次重试');
});

// ---------------------------------------------------------------- L2-05: 畸形缓存/流数据不炸渲染
test('transcodeOn: producers 为非数组/空行时安全返回 false，不再抛 TypeError', () => {
  assert.equal(transcodeOn({ a: { producers: 5 } }), false);
  assert.equal(transcodeOn({ a: { producers: { 0: { url: 'ffmpeg:x' } } } }), false);
  assert.equal(transcodeOn({ a: null }), false);
  assert.equal(transcodeOn({ a: 'x' }), false);
  assert.equal(transcodeOn({ a: { producers: [{ url: 'ffmpeg:cam#video=h264' }] } }), true);
});

test('readStreamsCache: 逐行清理畸形行；全坏 / 空对象 / 非对象 / 坏 JSON 返回 null', () => {
  const good = { producers: [{ url: 'xiaomi://***@h?did=1' }] };
  withStorage({ 'imi.streams': JSON.stringify({ cam_good: good, cam_bad: { producers: 5 }, cam_null: null, cam_arr: [] }) }, () => {
    assert.deepEqual(readStreamsCache(), { cam_good: good });
  });
  withStorage({ 'imi.streams': JSON.stringify({ cam_bad: { producers: 5 }, cam_str: 'x' }) }, () => {
    assert.equal(readStreamsCache(), null);
  });
  withStorage({ 'imi.streams': '{}' }, () => assert.equal(readStreamsCache(), null));
  withStorage({ 'imi.streams': '[1,2]' }, () => assert.equal(readStreamsCache(), null));
  withStorage({ 'imi.streams': '{bad json' }, () => assert.equal(readStreamsCache(), null));
  withStorage({}, () => assert.equal(readStreamsCache(), null));
});

test('writeStreamsCache / removeStreamsCache: 正常写入与删除，存储抛错时静默', () => {
  withStorage({}, (map) => {
    writeStreamsCache({ cam_1: { producers: [] } });
    assert.deepEqual(JSON.parse(map.get('imi.streams')), { cam_1: { producers: [] } });
    removeStreamsCache();
    assert.equal(map.has('imi.streams'), false);
  });
  const saved = globalThis.localStorage;
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('blocked'); } };
  try {
    assert.doesNotThrow(() => writeStreamsCache({ a: 1 }));
    assert.doesNotThrow(() => removeStreamsCache());
    assert.equal(readStreamsCache(), null);
  } finally {
    if (saved === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = saved;
  }
});

// ---------------------------------------------------------------- L2-10: 运行期切换播放模式复位 ready/live
test('CameraCard: playerMode 变化时复位 ready/status（不再 LIVE + 空白舞台），并移除卸载保存死代码', () => {
  assert.match(cameraCardSource, /const playerModeRef = useRef\(playerMode\);/, '缺少 playerMode 变化检测');
  const m = cameraCardSource.match(/if \(playerModeRef\.current === playerMode\) return;[\s\S]{0,420}?\}, \[playerMode, camera\.name\]\);/);
  assert.ok(m, '未找到 playerMode 复位 effect');
  assert.match(m[0], /setReady\(false\)/);
  assert.match(m[0], /setStatus\('connecting'\)/);
  assert.doesNotMatch(cameraCardSource, /Save the latest frame and unregister/, '卸载保存死代码应已删除');
});

test('Viewer: playerMode 变化时复位 live/errored/slow', () => {
  assert.match(viewerSource, /const playerModeRef = useRef\(playerMode\);/);
  const m = viewerSource.match(/if \(playerModeRef\.current === playerMode\) return;[\s\S]{0,300}?\}, \[playerMode, demo\]\);/);
  assert.ok(m, '未找到 playerMode 复位 effect');
  assert.match(m[0], /setLive\(demo\)/);
  assert.match(m[0], /setErrored\(false\)/);
  assert.match(m[0], /setSlow\(false\)/);
});

// ---------------------------------------------------------------- L2-09: 注释与实测口径一致
test('rtcWarm 注释说明预热不提前首画面（不宣称「出画面更早」）', () => {
  assert.match(rtcWarmSource, /不缩短总耗时、也不提前首画面/);
  assert.doesNotMatch(rtcWarmSource, /出画面更早/);
});

// ---------------------------------------------------------------- L2-13 + L3-S-03: 退出登录清理本机缓存
test('AppHeader.logout: reload 前清掉封面与 imi.streams，避免换人后看到上一使用者画面/清单', () => {
  assert.match(appHeaderSource, /import \{ clearStills \} from '\.\.\/lib\/stills\.js';/);
  const m = appHeaderSource.match(/const logout = async \(\) => \{[\s\S]*?location\.reload\(\);\s*\};/);
  assert.ok(m, '未找到 logout 实现');
  assert.match(m[0], /clearStills\(\)/);
  assert.match(m[0], /localStorage\.removeItem\('imi\.streams'\)/);
  assert.ok(m[0].indexOf('clearStills()') < m[0].indexOf('location.reload()'), '清理必须在 reload 之前');
});

// ---------------------------------------------------------------- L3-S-02: 封面清理冷却期（墓碑）接线
test('stills 清理冷却期：forget/clear 记录墓碑，rememberStill 在冷却期内拒绝写回', () => {
  const stillsSource = read('../src/lib/stills.js');
  assert.match(stillsSource, /function markForgotten\(name\)/);
  assert.match(stillsSource, /function isForgotten\(name\)/);
  assert.match(stillsSource, /if \(isForgotten\(name\)\) return;/, 'rememberStill 必须检查墓碑');
  assert.match(stillsSource, /export function forgetStill\(name\) \{\s*\n\s*markForgotten\(name\);/, 'forgetStill 必须记录墓碑');
  assert.match(stillsSource, /export function forgetStills\(names\) \{[\s\S]{0,120}?markForgotten\(name\);/, 'forgetStills 必须记录墓碑');
  assert.match(stillsSource, /export function clearStills\(\) \{[\s\S]{0,640}?markForgotten\(name\);/, 'clearStills 必须对已知名字记录墓碑');
});
