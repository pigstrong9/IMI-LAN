// Dump the real in-page state of the app via CDP: login state, localStorage,
// and whether videos are actually decoding frames. Keep ASCII-only.
// Usage: CDP_PORT=9333 node tauri/scripts/inspect-state.mjs
const CDP = process.env.CDP_PORT || '9222';

const targets = await fetch(`http://127.0.0.1:${CDP}/json`).then(r => r.json());
const page = targets.find(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:/.test(t.url));
if (!page) throw new Error(`no app page target; targets=${targets.map(t => t.type + ':' + t.url).join(', ')}`);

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
async function evaluate(expression, awaitPromise = false) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception?.description || ''));
  return r.result.value;
}

const sample = () => evaluate(`(() => {
  const ls = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    ls[k] = (localStorage.getItem(k) || '').length;
  }
  const vids = Array.from(document.querySelectorAll('video')).map(v => ({
    w: v.videoWidth, h: v.videoHeight, rs: v.readyState, ct: +v.currentTime.toFixed(2),
    paused: v.paused, bufferedEnd: v.buffered.length ? +v.buffered.end(v.buffered.length - 1).toFixed(2) : 0,
  }));
  const steps = Array.from(document.querySelectorAll('.step.on')).map(e => e.dataset.step);
  return {
    href: location.href,
    user: localStorage.getItem('imi.user') || '',
    paused: localStorage.getItem('imi.paused') || '',
    lsKeys: ls,
    settings: localStorage.getItem('imi.settings'),
    roomsLen: (localStorage.getItem('imi.rooms') || '').length,
    steps: steps,
    videoStreams: document.querySelectorAll('video-stream').length,
    videos: vids,
    playing: vids.filter(v => v.rs >= 2 && !v.paused).length,
    advancing: vids.filter(v => v.ct > 0.5).length,
    jsHeapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1e6).toFixed(1) : null,
  };
})()`);

const first = await sample();
await new Promise(r => setTimeout(r, 2500));
const second = await sample();
second.videoCtDelta = second.videos.map((v, i) => +(v.ct - (first.videos[i]?.ct ?? 0)).toFixed(2));

console.log(JSON.stringify({ first, second }, null, 2));
ws.close();
