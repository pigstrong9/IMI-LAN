// 渲染手机竖屏 5 个场景的真实界面截图，供应用商店使用。
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const APP = resolve(import.meta.dirname, '../..');
const OUT = resolve(APP, '.verify', 'phone-scenes');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });

const mock = await startMock();
if (!mock.helperPort) { console.error('helper port 19841 busy'); process.exit(1); }
const base = `http://127.0.0.1:${mock.webPort}/`;
const api = (p) => fetch(`http://127.0.0.1:${mock.webPort}${p}`).then((r) => r.json());

async function fresh(i, overrides = {}, skipSeed = false) {
  const settings = {
    layout: '2x2', gridLayout: '2x2', scope: 'all', theme: 'auto',
    pinCardControls: true, quality: 'sd', keepAlive: false, bgSleep: true,
    hideBattery: true, cameraOrder: [], ptzFlip: 'none', ptzStep: 1,
    setTab: 'display', ...overrides,
  };
  const s = await launch({
    port: 9350 + i,
    profileDir: resolve(OUT, `p${i}`),
    url: base, width: 390, height: 844,
  });
  await s.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  });
  if (!skipSeed) {
    await s.addInitScript(`localStorage.setItem('imi.settings', ${JSON.stringify(JSON.stringify(settings))});`);
  }
  await s.reload();
  await s.waitFor('document.querySelectorAll(".camera-card").length >= 2', 8000);
  await sleep(1100);
  return s;
}

const scenes = [
  { name: '01-grid', overrides: {}, prep: async () => {} },
  {
    name: '02-single',
    overrides: { layout: '1x1', gridLayout: '1x1' },
    prep: async (s) => { await s.waitFor('document.querySelectorAll(".camera-card").length >= 1', 8000); await sleep(900); },
  },
  {
    name: '03-login',
    overrides: {},
    skipSeed: true,
    async prep(s) {
      await api('/__mock/user?enabled=0');
      await s.reload();
      await sleep(1800);
      const clicked = await s.eval(`(() => { const b=[...document.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==='添加摄像头'); if(b) {b.click(); return true;} return false; })()`);
      console.log('  login clicked:', clicked);
      await s.waitFor('!!document.querySelector(".login-card")', 8000);
      await sleep(1200);
    },
  },
  {
    name: '04-settings',
    overrides: {},
    async prep(s) {
      await s.eval(`document.querySelector('button[aria-label="设置"]')?.click()`);
      await s.waitFor('!!document.querySelector("[data-testid=settings-drawer]")', 8000);
      await sleep(700);
    },
  },
  {
    name: '05-wall',
    overrides: {},
    async prep(s) {
      await s.eval(`document.querySelector('button[aria-label="墙模式"]')?.click()`);
      await sleep(1400);
    },
  },
];

for (const [i, scene] of scenes.entries()) {
  const s = await fresh(i, scene.overrides, scene.skipSeed);
  await scene.prep(s);
  const path = resolve(OUT, `${scene.name}.png`);
  await s.screenshot(path);
  console.log(`${scene.name}: ${path}`);
  await s.close();
  // 恢复 mock 默认状态，避免登录场景影响后续
  await api('/__mock/reset');
}

if (mock.close) await mock.close();
process.exit(0);
