// 渲染平板 4:3 (1600x1200) 干净场景截图，全部为引擎占位画面。
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const APP = resolve(import.meta.dirname, '../..');
const ROOT = resolve(APP, '..');
const OUT = resolve(ROOT, '.tmp-debug', 'tablet-4x3');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });
const W = 1600, H = 1200;

const SEED = {
  layout: '2x2', gridLayout: '2x2', scope: 'all', theme: 'auto',
  pinCardControls: true, quality: 'sd', keepAlive: false, bgSleep: true,
  hideBattery: true, cameraOrder: [], ptzFlip: 'none', ptzStep: 1, setTab: 'display',
};

const scenes = [
  { name: 'tablet-grid' },
  { name: 'tablet-single', overrides: { layout: '1x1', gridLayout: '1x1' },
    prep: async (s) => { await s.waitFor('document.querySelectorAll(".camera-card").length >= 1', 8000); await sleep(900); } },
  { name: 'tablet-login', login: true },
  { name: 'tablet-wall', prep: async (s) => {
    await s.eval(`document.querySelector('button[aria-label="墙模式"]')?.click()`); await sleep(1400);
  } },
  { name: 'tablet-settings', prep: async (s) => {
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
    port: 9390 + i, profileDir: resolve(OUT, `p${i}`), url: base, width: W, height: H,
  });
  await s.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  if (!scene.login) await s.addInitScript(`localStorage.setItem('imi.settings', ${JSON.stringify(JSON.stringify(settings))});`);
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
  } else if (scene.prep) await scene.prep(s);
  const path = resolve(OUT, `${scene.name}.png`);
  await s.screenshot(path);
  console.log(`${scene.name} -> ${path}`);
  await s.close();
  await mock.close();
}
for (const [i, scene] of scenes.entries()) await render(scene, i);
process.exit(0);
