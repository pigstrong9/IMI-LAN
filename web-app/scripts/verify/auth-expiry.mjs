// Browser verification for the auth-expiry QR auto-popup fix.
// Usage: npm run verify:auth   (needs web/ built; run npm run build:release first)
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMock } from './mock-server.mjs';
import { launch } from './edge.mjs';

const APP = resolve(import.meta.dirname, '../..');
const OUT = resolve(APP, '.verify', 'auth-expiry');
const PROFILE = resolve(OUT, 'profile');
const CDP_PORT = Number(process.env.VERIFY_AUTH_CDP_PORT || 19443);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let mock = null;
let session = null;
let failed = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed += 1;
}

if (!existsSync(resolve(APP, '../web/index.html'))) {
  console.error('web/ not built. Run `npm run build:release` first.');
  process.exit(1);
}

try {
  rmSync(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  mock = await startMock();
  if (!mock.helperPort) throw new Error('19841 busy; close Electron/dev helper first');
  session = await launch({
    port: CDP_PORT, profileDir: PROFILE,
    url: `http://127.0.0.1:${mock.webPort}/`, width: 1440, height: 900,
  });
  await session.waitFor(`document.querySelectorAll('.camera-card').length >= 2`, 10000);
  check('dashboard ready with cards', true, String(await session.eval(`document.querySelectorAll('.camera-card').length`)));

  const loginVisible = `!!document.querySelector('.modal-card.login-card')`;
  const closeLogin = `(() => { const b=[...document.querySelectorAll('.login-card button')].find(e=>e.getAttribute('aria-label')==='关闭'); if(b){b.click();return true;} return false; })()`;

  // Expiring credentials must auto-open the QR login modal.
  await session.eval(`window.dispatchEvent(new CustomEvent('imi-auth-expired'))`);
  await sleep(400);
  check('imi-auth-expired auto-opens login modal', await session.eval(loginVisible) === true,
    await session.eval(`document.querySelector('.login-card h2')?.textContent || ''`));
  check('toast explains why', (await session.eval(`document.querySelector('.toast-host')?.textContent || ''`)).includes('重新扫码'));

  // Dedupe: closing it and repeating the event must not re-open.
  await session.eval(closeLogin);
  await sleep(250);
  check('closed cleanly', await session.eval(loginVisible) === false);
  await session.eval(`window.dispatchEvent(new CustomEvent('imi-auth-expired'))`);
  await sleep(400);
  check('dedupe: second expiry event stays quiet', await session.eval(loginVisible) === false);

  // Explicit click path bypasses dedupe.
  await session.eval(`window.dispatchEvent(new CustomEvent('imi-relogin'))`);
  await sleep(400);
  check('imi-relogin still opens modal manually', await session.eval(loginVisible) === true);
  check('QR pane rendered', await session.eval(`!!document.querySelector('.login-card .qr-pane')`) === true,
    await session.eval(`document.querySelector('.login-card .qr-status')?.textContent || ''`));
} catch (e) {
  console.error('ERROR', e?.stack || e);
  failed += 1;
} finally {
  if (session) { try { await session.close(); } catch { /* noop */ } }
  if (mock) { try { await mock.close(); } catch { /* noop */ } }
  try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* Edge may hold profile briefly */ }
}
console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
process.exit(failed ? 1 : 0);
