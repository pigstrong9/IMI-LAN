// Minimal Edge/Chrome CDP driver (no npm deps). Finds the browser on
// Windows / macOS / Linux; EDGE_PATH always wins.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Per-CDP-message ceiling. Generous enough for a cold Runtime.evaluate on a big
// page, short enough that a dropped reply fails a scenario instead of hanging
// the run. Override with VERIFY_CDP_TIMEOUT_MS.
const SEND_TIMEOUT_MS = Number(process.env.VERIFY_CDP_TIMEOUT_MS || 30000);

const CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export function findBrowser() {
  const hit = CANDIDATES.find((p) => existsSync(p));
  if (!hit) throw new Error('Edge/Chrome not found; set EDGE_PATH');
  return hit;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ port, profileDir, url, width = 1440, height = 900 }) {
  const exe = findBrowser();
  mkdirSync(profileDir, { recursive: true });
  const child = spawn(exe, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${resolve(profileDir)}`,
    `--window-size=${width},${height}`,
    url,
  ], { stdio: 'ignore', windowsHide: true });

  let targets = [];
  for (let i = 0; i < 60; i += 1) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (targets.some((t) => t.type === 'page' && t.url.includes(new URL(url).port))) break;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  const target = targets.find((t) => t.type === 'page' && t.url.includes(new URL(url).port)) || targets.find((t) => t.type === 'page');
  if (!target) { child.kill(); throw new Error('no CDP page target'); }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let seq = 0;
  const errors = [];
  const requests = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id).ok(msg); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push({ type: 'exception', text: msg.params?.exceptionDetails?.text || 'exception' });
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      errors.push({ type: 'console', text: (msg.params.args || []).map((a) => a.value || a.description || '').join(' ') });
    } else if (msg.method === 'Network.requestWillBeSent') {
      requests.push({ url: msg.params.request.url, method: msg.params.request.method, t: Date.now() });
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}, timeoutMs = SEND_TIMEOUT_MS) => new Promise((res, rej) => {
    const id = ++seq;
    // A dropped CDP reply used to leave this promise pending forever, which hung
    // the whole suite — and the `verify` gate in release.yml with it. Reject
    // instead: each scenario is wrapped in try/catch (run.mjs), so a lost reply
    // now costs one scenario, not the run.
    const timer = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`CDP timeout: ${method} (${timeoutMs}ms)`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    pending.set(id, {
      ok: (msg) => { clearTimeout(timer); res(msg); },
      fail: (err) => { clearTimeout(timer); rej(err); },
    });
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      rej(error);
    }
  });

  // A closed socket will never answer anything still in flight; fail those now
  // rather than waiting for their individual timeouts. Reject (not resolve) so a
  // dropped connection surfaces as "socket closed" instead of a TypeError deep
  // inside whichever scenario happened to be running.
  ws.onclose = () => {
    for (const [, entry] of pending) entry.fail(new Error('CDP socket closed'));
    pending.clear();
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(1000);

  const session = {
    errors,
    requests,
    clearErrors: () => { errors.length = 0; },
    send,
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) return undefined;
      return r.result?.result?.value;
    },
    async waitFor(expression, timeout = 6000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        if (await session.eval(expression)) return true;
        await sleep(100);
      }
      return false;
    },
    async reload() {
      await send('Page.reload', { ignoreCache: true });
      await sleep(1800);
    },
    async addInitScript(source) {
      const r = await send('Page.addScriptToEvaluateOnNewDocument', { source });
      return r.result?.identifier;
    },
    async removeInitScript(identifier) {
      if (identifier) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    },
    async screenshot(path) {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      if (r.result?.data) writeFileSync(path, Buffer.from(r.result.data, 'base64'));
    },
    async close() {
      try { await send('Browser.close'); } catch { /* noop */ }
      ws.close();
      try { child.kill(); } catch { /* noop */ }
    },
  };
  return session;
}
