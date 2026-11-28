// 通过 CDP 在 Tauri 页面内回归 Rust 助手路由(不输出任何令牌/设备 DID)。
const CDP = process.env.CDP_PORT || '9333';
const targets = await fetch(`http://127.0.0.1:${CDP}/json`).then(r => r.json());
const page = targets.find(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:/.test(t.url));
if (!page) throw new Error('app page not found');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0;
const pending = new Map();
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data);
  if (pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); }
};
function cdp(method, params = {}) {
  const id = ++seq;
  return new Promise(resolve => { pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
}
async function evaluate(script) {
  const r = await cdp('Runtime.evaluate', { expression: script, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}

const result = await evaluate(`(async () => {
  const out = {};
  const health = await fetch('/health').then(r => r.json()).catch(e => ({ error: String(e) }));
  out.health = health;

  const cfg = await fetch('/api/config').then(r => r.json()).catch(() => ({}));
  const xiaomi = cfg.xiaomi || {};
  const user = Object.keys(xiaomi)[0] || '';
  out.hasToken = !!user;
  {
    const rooms = await fetch('/rooms?region=cn' + (user ? '&id=' + encodeURIComponent(user) : ''))
      .then(async r => ({ status: r.status, body: await r.json() })).catch(e => ({ error: String(e) }));
    out.rooms = {
      status: rooms.status,
      ok: rooms.body?.ok,
      roomCount: rooms.body?.rooms?.length,
      deviceCount: rooms.body?.devices?.length,
      total: rooms.body?.total,
      error: rooms.body?.error,
    };
  }

  const qr = await fetch('/qr/new').then(async r => ({ status: r.status, body: await r.json() }))
    .catch(e => ({ error: String(e) }));
  out.qr = {
    status: qr.status,
    ok: qr.body?.ok,
    hasSid: !!qr.body?.sid,
    isPngDataUrl: String(qr.body?.qr || '').startsWith('data:image/png;base64,'),
    expiresIn: qr.body?.expiresIn,
    error: qr.body?.error,
  };
  if (qr.body?.sid) {
    const img = await fetch('/qr/image?sid=' + encodeURIComponent(qr.body.sid)).then(r => ({ status: r.status, type: r.headers.get('content-type'), size: r.headers.get('content-length') }));
    out.qr.image = img;
    const st = await fetch('/qr/status?sid=' + encodeURIComponent(qr.body.sid)).then(r => r.json());
    out.qr.statusState = st.state;
    await fetch('/qr/cancel?sid=' + encodeURIComponent(qr.body.sid));
    const after = await fetch('/qr/status?sid=' + encodeURIComponent(qr.body.sid)).then(r => r.json());
    out.qr.afterCancel = after.state;
  }
  return out;
})()`);

console.log(JSON.stringify(result, null, 2));
ws.close();
