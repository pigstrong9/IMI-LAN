// Run after build:release. The legacy requests go to the unchanged official mock.
import { startMock } from './mock-server.mjs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const mock = await startMock();
const url = 'http://127.0.0.1:' + mock.webPort;
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  for (const partial of process.env.CHECK_AUDIO ? [false, true] : [false]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const puts = [];
    for (const path of ['reset', 'gateway?enabled=1', 'recording?enabled=1']) {
      assert((await fetch(url + '/__mock/' + path)).ok);
    }
    const get = async () => (await fetch(url + '/recording/settings')).json();
    const flags = s => [s.cameras.cam_1001.enabled, s.cameras.cam_1002.enabled];
    const before = await get();
    assert.deepEqual(flags(before), [true, false]);
    assert.equal(before.retention_days, 7);
    const modern = structuredClone(before);
    modern.cameras.cam_1002.audio = true;
    const trace = [];
    await page.route('**/*', async route => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.origin !== url) return route.abort();
      if (partial && u.pathname === '/recording/status') {
        const st = await (await route.fetch()).json();
        st.audio_supported = true;
        st.cameras.forEach(c => Object.assign(c, modern.cameras[c.name]));
        return route.fulfill({ json: st });
      }
      if (u.pathname === '/recording/settings') {
        if (req.method() === 'PUT') {
          const patch = req.postDataJSON();
          puts.push(patch);
          if (partial) {
            const { cameras, ...fields } = patch;
            Object.assign(modern, fields);
            for (const [k, v] of Object.entries(cameras || {})) Object.assign(modern.cameras[k], v);
            return route.fulfill({ json: { ok: true } });
          }
        } else if (partial) return route.fulfill({ json: modern });
      }
      return route.continue();
    });
    await page.addInitScript(() => {
      localStorage.setItem('imi.settings', JSON.stringify({ theme: 'light', layout: '2x2', setTab: 'display' }));
      localStorage.setItem('imi.defaultsV2', '1');
      localStorage.setItem('imi.memV1', '1');
    });
    await page.goto(url);
    await page.locator('[aria-label="设置"]').first().evaluate(e => e.click());
    await page.getByRole('tab', { name: '录像', exact: true }).click();
    const panel = page.getByTestId('recording-panel');
    await panel.waitFor();
    const click = async (element, want) => {
      const count = puts.length;
      const read = page.waitForResponse(r => r.url() === url + '/recording/settings' &&
        r.request().method() === 'GET' && puts.length > count);
      await element.evaluate(e => e.click());
      await (await read).finished();
      await page.waitForFunction(() => !document.querySelector('.rec-panel .seg button:disabled'));
      const result = partial ? structuredClone(modern) : await get();
      assert.equal(puts.length, count + 1);
      assert.deepEqual(flags(result), want);
      trace.push({ put: puts.at(-1), get: { enabled: flags(result), retention_days: result.retention_days } });
      return result;
    };
    for (const [label, key, value] of [['14 天', 'retention_days', 14], ['10 GB', 'max_bytes', 10 * 1024 ** 3],
      ['10 分钟', 'segment_secs', 600]]) {
      const result = await click(panel.getByRole('button', { name: label, exact: true }), [true, false]);
      assert.equal(result[key], value);
      if (!process.env.CONTROL) assert.deepEqual(puts.at(-1), { [key]: value });
    }
    for (const summary of await panel.locator('details.rec-camera summary').all()) await summary.click();
    const b = panel.getByRole('switch', { name: /^录制 / }).nth(1);
    for (const on of [true, false]) {
      await click(b, [true, on]);
      if (!process.env.CONTROL) assert.deepEqual(Object.keys(puts.at(-1).cameras), ['cam_1002']);
    }
    if (partial) {
      const audio = panel.getByRole('switch', { name: /录制声音/ }).first();
      for (const on of [true, false]) {
        await click(audio, [true, false]);
        const patch = puts.at(-1).cameras;
        assert.deepEqual(Object.keys(patch), ['cam_1001']);
        assert.equal(patch.cam_1001.audio, on);
        assert(!('enabled' in patch.cam_1001));
        assert.equal(modern.cameras.cam_1002.audio, true);
      }
    }
    console.log(JSON.stringify({ partial, before: flags(before), trace }));
    await page.close();
  }
} finally {
  await browser?.close();
  await mock.close();
}
