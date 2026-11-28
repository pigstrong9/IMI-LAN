// Per-process memory breakdown of the browser (JS/GPU/native) via
// SystemInfo.getProcessInfo on the browser-level CDP socket. ASCII-only.
// Usage: CDP_PORT=9333 node tauri/scripts/get-procinfo.mjs
const CDP = process.env.CDP_PORT || '9222';

const version = await fetch(`http://127.0.0.1:${CDP}/json/version`).then(r => r.json());
const ws = new WebSocket(version.webSocketDebuggerUrl);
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

try {
  const r = await cdp('SystemInfo.getProcessInfo');
  const rows = r.processInfo.map(p => ({
    type: p.type,
    name: (p.name || '').slice(0, 40),
    pid: p.osProcessId,
    cpuPct: p.cpuTime ? +(p.cpuTime * 100).toFixed(1) : undefined,
    memMB: p.memory ? {
      jsMB: +(p.memory.jsBytesUsed / 1e6).toFixed(1),
      gpuMB: +(p.memory.gpuBytesUsed / 1e6).toFixed(1),
      privateMB: +(p.memory.privateBytes / 1e6).toFixed(1),
      residentMB: +(p.memory.residentBytes / 1e6).toFixed(1),
    } : undefined,
  }));
  const gb = rows.filter(p => p.memMB && p.memMB.privateMB > 5)
    .sort((a, b) => b.memMB.privateMB - a.memMB.privateMB);
  for (const p of gb) console.log(JSON.stringify(p));
} catch (e) {
  console.log('getProcessInfo unavailable:', e.message);
}
ws.close();
process.exit(0);
