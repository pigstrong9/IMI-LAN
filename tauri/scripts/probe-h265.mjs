// 阶段 0 验证:通过 WebView2 远程调试协议,在 Tauri 窗口内真实播放 H.265 主码流。
// 用法:先以 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 启动应用,
//      再 node tauri/scripts/probe-h265.mjs [streamName]
import fs from 'node:fs/promises';

const CDP = process.env.CDP_PORT || '9222';
const streamArg = process.argv[2] || '';

const targets = await fetch(`http://127.0.0.1:${CDP}/json`).then(r => r.json());
const page = targets.find(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:/.test(t.url));
if (!page) throw new Error(`no app page target; targets=${targets.map(t => t.type + ':' + t.url).join(', ')}`);

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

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
  const r = await cdp('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception?.description || ''));
  return r.result.value;
}

const caps = await evaluate(`(() => {
  const codecs = (RTCRtpReceiver.getCapabilities?.('video')?.codecs || []).map(c => c.mimeType + '/' + (c.sdpFmtpLine || ''));
  return {
    ua: navigator.userAgent,
    hevcMse: ['hvc1.1.6.L93.B0', 'hev1.1.6.L93.B0', 'hvc1.2.4.L153.B0']
      .map(c => [c, MediaSource.isTypeSupported('video/mp4; codecs="' + c + '"')]),
    hevcRtc: codecs.filter(c => /hevc|h265/i.test(c)),
    allRtcCodecs: codecs.slice(0, 20),
    webgl: !!document.createElement('canvas').getContext('webgl'),
  };
})()`);

const stream = streamArg || await evaluate(`fetch('/api/streams').then(r => r.json()).then(d => Object.keys(d)[0] || '')`, true);
if (!stream) throw new Error('no stream available from /api/streams');

await evaluate(`(() => {
  document.querySelectorAll('#h265probe').forEach(e => e.remove());
  const box = document.createElement('div');
  box.id = 'h265probe';
  box.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:360px;z-index:99999;background:#000';
  const el = document.createElement('video-stream');
  el.style.cssText = 'width:640px;height:360px';
  box.appendChild(el);
  document.body.appendChild(box);
  window.__probe = { el, t0: Date.now(), firstFrame: 0 };
  el.src = ${JSON.stringify('/api/ws?src=' + stream)};
  return true;
})()`);

const started = Date.now();
let probe = null;
while (Date.now() - started < 25000) {
  probe = await evaluate(`(() => {
    const p = window.__probe;
    if (!p) return null;
    const v = p.el.video;
    const w = v && v.videoWidth || 0;
    const rs = v && v.readyState || 0;
    const ct = v && v.currentTime || 0;
    if (w && rs >= 2 && ct > 0.1 && !p.firstFrame) p.firstFrame = Date.now() - p.t0;
    return {
      width: w,
      height: v && v.videoHeight || 0,
      readyState: rs,
      error: v && v.error ? v.error.code + ':' + v.error.message : '',
      mode: p.el.querySelector('.mode')?.textContent || '',
      status: p.el.querySelector('.status')?.textContent || '',
      firstFrameMs: p.firstFrame,
      elapsedMs: Date.now() - p.t0,
      paused: v ? v.paused : null,
      currentTime: ct,
      cards: Array.from(document.querySelectorAll('video-stream')).filter(e => e !== p.el).map(e => ({
        mode: e.querySelector('.mode')?.textContent || '',
        status: (e.querySelector('.status')?.textContent || '').slice(0, 160),
        wsURL: e.wsURL || '',
        wsState: e.wsState || '',
        pcState: e.pcState || '',
        hasSrcObject: !!e.video?.srcObject,
        w: e.video?.videoWidth || 0,
        rs: e.video?.readyState || 0,
        ct: e.video?.currentTime || 0,
      })),
    };
  })()`);
  if (probe?.firstFrameMs || probe?.error || /error/i.test(probe?.mode || '')) break;
  await new Promise(r => setTimeout(r, 500));
}

let screenshotPath = '';
try {
  const shot = await cdp('Page.captureScreenshot', { format: 'png' });
  screenshotPath = 'tauri/probe-h265.png';
  await fs.writeFile(screenshotPath, Buffer.from(shot.data, 'base64'));
} catch (e) {
  screenshotPath = 'screenshot failed: ' + e.message;
}

const result = {
  stream,
  caps,
  probe,
  verdict: probe?.firstFrameMs ? 'H265_PLAYBACK_OK' : 'H265_PLAYBACK_FAILED',
  screenshotPath,
};
console.log(JSON.stringify(result, null, 2));

await evaluate(`document.getElementById('h265probe')?.remove()`);
ws.close();
