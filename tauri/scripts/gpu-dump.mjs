// Dump chrome://gpu "Graphics Feature Status" via CDP. Keep ASCII-only.
// Usage: CDP_PORT=9333 node tauri/scripts/gpu-dump.mjs
const CDP = process.env.CDP_PORT || '9222';

// open a new chrome://gpu tab (PUT is required by newer Chrome)
await fetch(`http://127.0.0.1:${CDP}/json/new?chrome://gpu`, { method: 'PUT' }).catch(() => {});
await new Promise(r => setTimeout(r, 1500));

const targets = await fetch(`http://127.0.0.1:${CDP}/json`).then(r => r.json());
const page = targets.find(t => t.type === 'page' && /^(chrome|edge):\/\/gpu/.test(t.url));
if (!page) throw new Error(`no gpu target; ${targets.map(t => t.url).join(', ')}`);

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

let seq = 0;
const pending = new Map();
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
};
function cdp(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value;
}

const text = await evaluate(`document.body.innerText`);
const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
const out = lines.filter(l => /^(compositing|video decode|video encode|webgl|webgpu|raster|canvas|dxva|hardware|software|gpu compositing)/i.test(l) || /accelerated|software only|disabled/i.test(l));
console.log('===== Graphics Feature Status =====');
console.log(out.join('\n'));
await evaluate(`window.close()`);
ws.close();
