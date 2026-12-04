// 生成「干净」的场景截图：视频区全部是引擎占位画面，无真实家庭画面。
// 每个场景独立 mock server + 浏览器，避免状态互相污染。
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const APP = resolve(import.meta.dirname, '../..');
const ROOT = resolve(APP, '..');
const OUT = resolve(ROOT, '.tmp-debug', 'clean-scenes');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });

const SEED = {
  layout: '2x2', gridLayout: '2x2', scope: 'all', theme: 'auto',
  pinCardControls: true, quality: 'sd', keepAlive: false, bgSleep: true,
  hideBattery: true, cameraOrder: [], ptzFlip: 'none', ptzStep: 1,
  setTab: 'display',
};

// 场景定义：name / 视口 / 操作
const scenes = [
  // ===== 桌面（对应 01-05）=====
  { name: 'desktop-grid', w: 1600, h: 1000, prep: async () => {} },
  { name: 'desktop-single', w: 1600, h: 1000, overrides: { layout: '1x1', gridLayout: '1x1' },
    prep: async (s) => { await s.waitFor('document.querySelectorAll(".camera-card").length >= 1', 8000); await sleep(900); } },
  { name: 'desktop-login', w: 1600, h: 1000, login: true },
  { name: 'desktop-wall', w: 1600, h: 1000, prep: async (s) => {
    await s.eval(`document.querySelector('button[aria-label="墙模式"]')?.click()`); await sleep(1400);
  } },
  { name: 'desktop-settings', w: 1600, h: 1000, overrides: { theme: 'light' }, prep: async (s) => {
    await s.eval(`document.querySelector('button[aria-label="设置"]')?.click()`);
    await s.waitFor('!!document.querySelector("[data-testid=settings-drawer]")', 8000); await sleep(800);
  } },
  // ===== 平板（对应 tablet-*）=====
  { name: 'tablet-grid', w: 1180, h: 820, prep: async () => {} },
  { name: 'tablet-single', w: 1180, h: 820, overrides: { layout: '1x1', gridLayout: '1x1' },
    prep: async (s) => { await s.waitFor('document.querySelectorAll(".camera-card").length >= 1', 8000); await sleep(900); } },
  { name: 'tablet-login', w: 1180, h: 820, login: true },
  { name: 'tablet-wall', w: 1180, h: 820, prep: async (s) => {
    await s.eval(`document.querySelector('button[aria-label="墙模式"]')?.click()`); await sleep(1400);
  } },
  { name: 'tablet-settings', w: 1180, h: 820, prep: async (s) => {
    await s.eval(`document.querySelector('button[aria-label="设置"]')?.click()`);
    await s.waitFor('!!document.querySelector("[data-testid=settings-drawer]")', 8000); await sleep(800);
  } },
];

async function render(scene, i) {
  const mock = await startMock();
  const base = `http://127.0.0.1:${mock.webPort}/`;
  if (scene.login) await fetch(`${base}__mock/user?enabled=0`);
  const settings = { ...SEED, ...(scene.overrides || {}) };
  const s = await launch({
    port: 9380 + i,
    profileDir: resolve(OUT, `p${i}`),
    url: base, width: scene.w, height: scene.h,
  });
  await s.send('Emulation.setDeviceMetricsOverride', {
    width: scene.w, height: scene.h, deviceScaleFactor: 1, mobile: false,
  });
  if (!scene.login) {
    await s.addInitScript(`localStorage.setItem('imi.settings', ${JSON.stringify(JSON.stringify(settings))});`);
  }
  await s.reload();
  await s.waitFor('document.querySelectorAll(".camera-card").length >= 1', 8000);
  await sleep(1100);

  if (scene.login) {
    await fetch(`${base}__mock/user?enabled=0`);
    await s.reload();
    await sleep(1600);
    await s.eval(`[...document.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==='添加摄像头')?.click()`);
    await s.waitFor('!!document.querySelector(".login-card")', 8000);
    await sleep(1300);
  } else if (scene.prep) {
    await scene.prep(s);
  }

  const path = resolve(OUT, `${scene.name}.png`);
  await s.screenshot(path);
  console.log(`${scene.name} -> ${path}`);
  await s.close();
  await mock.close();
}

for (const [i, scene] of scenes.entries()) await render(scene, i);
process.exit(0);
