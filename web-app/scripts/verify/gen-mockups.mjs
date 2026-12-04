// 生成应用商店用的「设备样机」底图：手机竖屏 / 平板横屏真实界面。
// 复用 verify 的 mock server + headless Edge，界面来自当前 web/ 产物。
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const APP = resolve(import.meta.dirname, '../..');
const OUT = resolve(APP, '.verify', 'mockup-raw');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });

const mock = await startMock();
if (!mock.helperPort) { console.error('helper port 19841 busy'); process.exit(1); }
const base = `http://127.0.0.1:${mock.webPort}/`;
const js = (s, expr) => s.eval(expr);

const plans = [
  { name: 'phone-portrait', width: 390, height: 844, mobile: true },
  { name: 'tablet-landscape', width: 1180, height: 820, mobile: false },
];

for (const [i, plan] of plans.entries()) {
  const s = await launch({
    port: 9340 + i,
    profileDir: resolve(OUT, `profile-${plan.name}`),
    url: base,
    width: plan.width,
    height: plan.height,
  });
  // 用真实手机 UA + 视口，触发前端的移动端重排逻辑
  await s.send('Emulation.setDeviceMetricsOverride', {
    width: plan.width, height: plan.height, deviceScaleFactor: 2, mobile: plan.mobile,
  });
  await s.reload();
  await s.waitFor('document.querySelectorAll(".camera-card").length >= 2', 8000);
  await sleep(1200);
  const out = resolve(OUT, `${plan.name}.png`);
  await s.screenshot(out);
  console.log(`${plan.name}: ${out}`);
  await s.close();
}

if (mock.close) await mock.close();
process.exit(0);
