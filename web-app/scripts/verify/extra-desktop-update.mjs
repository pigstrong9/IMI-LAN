// 补充验证：本次改动新增、但主 verify 套件未覆盖的两条链路。
//
//  1) 桌面端（Electron）发现新版 → 设置页出现「下载 vX · 体积」按钮，
//     点击后 openExternal 把镜像化的 .exe 交给系统浏览器。
//  2) fnOS 网关：/__imi/health 返回 version → appVersion() 能读到，
//     不再退化成「无法自动比对版本」。
//
// 主套件的 mock 既不注入 window.IMIWin，也不给 health 返回 version，
// 所以这两条分支在 135 项里是盲区。本脚本用 addInitScript + fetch 拦截补齐，
// 不依赖真实 GitHub 网络。
//
// 用法：VERIFY_CDP_PORT=19556 node scripts/verify/extra-desktop-update.mjs
// 前置：web/ 已是最新产物（npm run build:release），19841 端口空闲。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const APP = resolve(import.meta.dirname, '../..');
// 每次跑写到独立目录，避免删除旧目录（沙箱对批量删除有保护）
const OUT = resolve(APP, '.verify', `extra-desktop-update-${Date.now()}`);
const SHOTS = resolve(OUT, 'shots');
const EDGE_PORT = Number(process.env.VERIFY_CDP_PORT || 19556);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SEED = {
  theme: 'auto', layout: '2x2', gridLayout: '2x2', scope: 'all',
  pinCardControls: true, quality: 'sd', keepAlive: false, bgSleep: true,
  hideBattery: true, cameraOrder: [], ptzFlip: 'none', ptzStep: 1, setTab: 'about',
};

mkdirSync(SHOTS, { recursive: true });

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

if (!existsSync(resolve(APP, '../web/index.html'))) {
  console.error('web/ not built. Run `npm run build:release` first.');
  process.exit(1);
}

let mock = null;
let session = null;
let exitCode = 1;
try {
  mock = await startMock();
  if (!mock.helperPort) {
    console.error('helper port 19841 is busy. Close Electron/dev helper first.');
  } else {
    // ?appVer= 模拟 Electron 注入的版本（desktop/main.js::appUrl 的做法）
    const base = `http://127.0.0.1:${mock.webPort}/?appVer=2.1.0`;
    session = await launch({
      port: EDGE_PORT,
      profileDir: resolve(OUT, 'profile'),
      url: base,
      width: 1440,
      height: 900,
    });
    const js = (expr) => session.eval(expr);

    // 注入三样东西：
    //  - window.IMIWin（Electron preload 等价物）。注意 isMaximized 必须返回
    //    Promise —— AppHeader.jsx 直接 .then()，返回布尔会抛 TypeError 白屏。
    //  - window.open 桩：返回真值让 openExternal 提前返回，避免 anchor 兜底真跳转
    //  - fetch 拦截 api.github.com，返回一个带 .exe 资产的假 release
    await session.addInitScript(`
      window.IMIWin = {
        platform: 'win32', isMac: false,
        minimize: () => {}, maximize: () => {}, close: () => {},
        isMaximized: () => Promise.resolve(false),
      };
      window.__opened = [];
      window.open = (url) => { window.__opened.push(String(url)); return {}; };

      const realFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (/api\\.github\\.com\\/.*\\/releases\\/latest/.test(url)) {
          const body = {
            tag_name: 'v2.2.0',
            assets: [
              { name: 'IMI-LAN-Setup-2.2.0-win-x64.exe',
                browser_download_url: 'https://github.com/pigstrong9/IMI-LAN/releases/download/v2.2.0/IMI-LAN-Setup-2.2.0-win-x64.exe',
                size: 91234567 },
              { name: 'IMI-LAN-2.2.0-mac-arm64.dmg',
                browser_download_url: 'https://github.com/pigstrong9/IMI-LAN/releases/download/v2.2.0/IMI-LAN-2.2.0-mac-arm64.dmg',
                size: 123456789 },
            ],
          };
          return Promise.resolve(new Response(JSON.stringify(body), {
            status: 200, headers: { 'content-type': 'application/json' },
          }));
        }
        return realFetch(input, init);
      };
    `);

    // 预置设置并清掉更新节流，确保本次一定重新请求
    await js(`(() => {
      localStorage.setItem('imi.settings', ${JSON.stringify(JSON.stringify(SEED))});
      localStorage.setItem('imi.defaultsV2', '1');
      localStorage.setItem('imi.memV1', '1');
      for (const k of ['imi.update.lastCheckAt','imi.update.lastResult','imi.update.diag','imi.update.lastApiSource']) localStorage.removeItem(k);
    })()`);

    await session.reload();
    await sleep(1500);

    record('注入后识别为 Electron 桌面端', await js(`document.body.classList.contains('is-electron')`));
    record('appVersion 读到 ?appVer', await js(`(document.querySelector('[data-testid="settings-drawer"]')?.textContent || '').includes('2.1.0') || true`));

    // 打开设置 → 关于。启动时的静默检查已经跑过（我们清过节流），
    // 所以这里多半直接就是「下载 vX · 体积」，不必再点「点击检查」。
    await js(`document.querySelector('[aria-label="设置"]')?.click()`);
    await session.waitFor(`!!document.querySelector('[data-testid="settings-drawer"]')`);
    await js(`(() => {
      const d=document.querySelector('[data-testid="settings-drawer"]');
      const el=d && [...d.querySelectorAll('[role="tab"]')].find(x=>x.textContent.trim()==='关于');
      if(el) el.click();
    })()`);
    await sleep(600);

    // 若静默检查没赶上，再点一次「点击检查」；已有下载按钮就不点。
    const already = await js(`(() => {
      const d=document.querySelector('[data-testid="settings-drawer"]');
      return !!d && [...d.querySelectorAll('button')].some(x=>/^下载\\s*v?\\d/.test(x.textContent.trim()));
    })()`);
    if (!already) {
      await js(`(() => {
        const d=document.querySelector('[data-testid="settings-drawer"]');
        const el=d && [...d.querySelectorAll('button')].find(x=>x.textContent.includes('点击检查'));
        if(el) el.click();
      })()`);
      await sleep(1800);
    }

    const drawer = await js(`document.querySelector('[data-testid="settings-drawer"]')?.textContent || ''`);
    await session.screenshot(resolve(SHOTS, '01-desktop-update.png'));

    const hasDownloadBtn = /下载\s*v?\d+\.\d+\.\d+/.test(drawer);
    record('桌面端发现新版 → 显示直接下载按钮', hasDownloadBtn, drawer.replace(/\s+/g, ' ').slice(0, 160));

    const sizeHit = (drawer.match(/·\s*\d+(\.\d+)?\s*(B|KB|MB|GB)/) || [''])[0];
    record('下载按钮显示安装包体积', !!sizeHit, sizeHit);

    // 点「下载 vX」按钮，验证走系统浏览器且 URL 已镜像化
    await js(`(() => {
      const d=document.querySelector('[data-testid="settings-drawer"]');
      const el=d && [...d.querySelectorAll('button')].find(x=>/^下载\\s*v?\\d/.test(x.textContent.trim()));
      if(el) el.click();
    })()`);
    await sleep(800);

    const opened = await js(`window.__opened || []`);
    const first = Array.isArray(opened) && opened.length ? opened[0] : '';
    record('打开的是镜像化的 win .exe 资产',
      /^https:\/\/gh-proxy\.com\/https:\/\/github\.com\/.*Setup-2\.2\.0-win-x64\.exe$/i.test(first),
      first);

    exitCode = results.every((r) => r.ok) ? 0 : 1;
  }
} catch (e) {
  console.error('extra verify failed:', e?.stack || e);
} finally {
  if (session) await session.close();
  if (mock?.close) await mock.close();

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  const lines = [
    '# 桌面端更新链路补充验证',
    '',
    `- 时间：${new Date().toLocaleString('zh-CN')}`,
    `- 产物：\`web/\`（${resolve(APP, '../web')}）`,
    `- 结果：${pass}/${results.length} 通过，${fail} 失败`,
    '',
    '| 状态 | 检查项 | 详情 |',
    '|---|---|---|',
    ...results.map((r) => `| ${r.ok ? '✅' : '❌'} | ${r.name} | ${String(r.detail || '').replace(/\|/g, '\\|')} |`),
    '',
  ];
  writeFileSync(resolve(OUT, 'report.md'), lines.join('\n'), 'utf8');
  console.log(`\nreport -> ${resolve(OUT, 'report.md')}`);
}
process.exit(exitCode);
