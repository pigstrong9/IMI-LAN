// Navigate the app page to about:blank via CDP (tears down all videos).
// Usage: CDP_PORT=9333 node tauri/scripts/nav-blank.mjs
const CDP = process.env.CDP_PORT || '9222';

const targets = await fetch(`http://127.0.0.1:${CDP}/json`).then(r => r.json());
const page = targets.find(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:/.test(t.url));
if (!page) throw new Error('no app page target');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0;
const pending = new Map();
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg.result);
    pending.delete(msg.id);
  }
};
const id = ++seq;
ws.send(JSON.stringify({ id, method: 'Page.navigate', params: { url: 'about:blank' } }));
await new Promise(r => setTimeout(r, 1000));
console.log('navigated to about:blank');
ws.close();
process.exit(0);
