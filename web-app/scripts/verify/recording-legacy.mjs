// 旧网关（无 audio_supported、摄像头对象整体覆盖）与支持局部更新的网关双向兼容回归。
// Run after build:release. 使用与 verify 相同的零依赖 CDP 驱动，不引入 playwright。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = await startMock();
const base = `http://127.0.0.1:${mock.webPort}`;
const api = (path) => fetch(base + path).then((r) => r.json());
const settings = () => fetch(base + '/recording/settings').then((r) => r.json());
const flags = (s) => [s.cameras.cam_1001.enabled, s.cameras.cam_1002.enabled];
const putLog = async () => (await api('/__mock/log')).filter((e) => e.method === 'PUT' && e.path === '/recording/settings');

async function waitUntil(fn, msg, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout: ' + msg);
    await sleep(80);
  }
}

async function runMode(partial) {
  let session;
  const puts = [];
  try {
    await fetch(base + '/__mock/reset');
    await fetch(base + '/__mock/gateway?enabled=1');
    await fetch(base + '/__mock/recording?enabled=1');
    if (partial) await fetch(base + '/__mock/recording?audio=1');
    const before = await settings();
    assert.deepEqual(flags(before), [true, false]);
    assert.equal(before.retention_days, 7);

    session = await launch({
      port: Number(process.env.VERIFY_LEGACY_PORT || 19557),
      profileDir: mkdtempSync(resolve(tmpdir(), 'imi-legacy-')),
      url: base + '/',
      width: 1280,
      height: 900,
    });
    await session.eval(`
      localStorage.setItem('imi.settings', ${JSON.stringify(JSON.stringify({ theme: 'light', layout: '2x2', setTab: 'display' }))});
      localStorage.setItem('imi.defaultsV2', '1');
      localStorage.setItem('imi.memV1', '1');
    `);
    await session.reload();
    assert.equal(await session.waitFor(`!!document.querySelector('[aria-label="设置"]')`, 8000), true, 'settings button');
    await session.eval(`document.querySelector('[aria-label="设置"]')?.click()`);
    assert.equal(await session.waitFor(`!!document.querySelector('[data-testid="settings-drawer"]')`, 6000), true, 'settings drawer');
    const tabClicked = await waitUntil(() => session.eval(`(() => {
      const t=[...document.querySelectorAll('[data-testid="settings-drawer"] [role="tab"]')].find(x=>x.textContent.trim()==='录像');
      if(!t) return false; t.click(); return true;
    })()`), 'recording tab');
    assert.equal(tabClicked, true);
    assert.equal(await session.waitFor(`!!document.querySelector('[data-testid="recording-panel"]')`, 8000), true, 'recording panel');
    await waitUntil(() => session.eval(`(() => {
      const p=document.querySelector('[data-testid="recording-panel"]');
      return !!(p && p.querySelector('.seg button') && p.querySelector('[role="switch"]'));
    })()`), 'recording panel loaded');

    const panel = `document.querySelector('[data-testid="recording-panel"]')`;
    const button = (text) => `[...${panel}.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`;
    const cameraSwitch = (idx) => `[...${panel}.querySelectorAll('[role="switch"]')].filter(x=>/^录制 /.test(x.getAttribute('aria-label')||''))[${idx}]`;
    const audioSwitch = (idx) => `[...${panel}.querySelectorAll('[role="switch"]')].filter(x=>x.getAttribute('aria-label')==='录制声音')[${idx}]`;

    const clickAndWait = async (targetExpr, check) => {
      const beforePuts = (await putLog()).length;
      const clicked = await session.eval(`(() => { const el=${targetExpr}; if(!el) return false; el.click(); return true; })()`);
      assert.equal(clicked, true, 'click target missing: ' + targetExpr);
      await waitUntil(async () => (await putLog()).length > beforePuts, 'PUT /recording/settings after click');
      const body = JSON.parse((await putLog()).at(-1).body);
      puts.push(body);
      await waitUntil(async () => check(await settings()), 'settings reflect click');
      await session.waitFor(`!${panel}.querySelector('.seg button:disabled')`, 5000);
      await sleep(120);
      return body;
    };

    for (const [label, key, value] of [['14 天', 'retention_days', 14], ['10 GB', 'max_bytes', 10 * 1024 ** 3],
      ['10 分钟', 'segment_secs', 600]]) {
      const body = await clickAndWait(button(label), (s) => s[key] === value && JSON.stringify(flags(s)) === JSON.stringify([true, false]));
      assert.deepEqual(body, { [key]: value });
    }
    for (const on of [true, false]) {
      const body = await clickAndWait(cameraSwitch(1), (s) => s.cameras.cam_1002.enabled === on && s.cameras.cam_1001.enabled === true);
      assert.deepEqual(Object.keys(body.cameras), ['cam_1002']);
      assert.deepEqual(flags(await settings()), [true, on]);
    }
    if (partial) {
      for (const on of [true, false]) {
        const body = await clickAndWait(audioSwitch(0), (s) => s.cameras.cam_1001.audio === on);
        assert.deepEqual(Object.keys(body.cameras), ['cam_1001']);
        assert.equal(body.cameras.cam_1001.audio, on);
        assert(!('enabled' in body.cameras.cam_1001));
        const after = await settings();
        assert.equal(after.cameras.cam_1002.audio, true);
        assert.equal(after.cameras.cam_1001.enabled, true);
      }
    }
    console.log(JSON.stringify({ partial, before: flags(before), puts }));
  } finally {
    await session?.close();
  }
}

try {
  for (const partial of process.env.CHECK_AUDIO ? [false, true] : [false]) await runMode(partial);
} finally {
  await mock.close();
}
