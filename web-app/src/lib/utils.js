// Small utilities — ported verbatim from web/app.js.

export function escapeHTML(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function pad(n) { return String(n).padStart(2, '0'); }

export function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function safeFile(name) {
  return String(name || 'camera').replace(/[\\/:*?"<>|]/g, '_');
}

export function haptic(ms = 8) {
  try { navigator.vibrate?.(ms); } catch { /* unsupported */ }
}

export function maskUser(value) {
  const s = String(value || '');
  if (!s) return '未登录';
  if (s.length <= 4) return '****';
  if (s.length <= 6) return s.slice(0, 2) + '****' + s.slice(-2);
  return s.slice(0, 3) + '****' + s.slice(-3);
}

/** Copy text; falls back to textarea+execCommand for Android WebView. */
export async function copyText(text, notify) {
  const value = (text || '').trim();
  if (!value || value === '—') {
    notify?.('暂无可复制的内容', true);
    return false;
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      notify?.('已复制');
      return true;
    }
  } catch { /* fall through */ }

  const ta = document.createElement('textarea');
  ta.value = value;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* noop */ }
  ta.remove();
  notify?.(ok ? '已复制' : '复制失败', !ok);
  return ok;
}

let savingDownload = false;

/** Android WebView: <a download> cannot save blobs; stream chunks to the shell. */
async function saveBlobToAndroid(blob, filename, notify) {
  if (savingDownload) {
    notify?.('正在保存，请稍候');
    return;
  }
  savingDownload = true;
  notify?.('正在保存…');
  let id = '';
  try {
    id = window.IMIAndroid.beginDownload(filename, blob.type || 'application/octet-stream');
    const CHUNK = 128 * 1024;
    for (let off = 0; off < blob.size; off += CHUNK) {
      const buf = new Uint8Array(await blob.slice(off, off + CHUNK).arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      }
      window.IMIAndroid.appendDownload(id, btoa(bin));
    }
    window.IMIAndroid.finishDownload(id);
    id = '';
  } catch (e) {
    if (id) { try { window.IMIAndroid.abortDownload(id); } catch { /* noop */ } }
    notify?.('保存失败：' + (e?.message || '未知错误'), true);
  } finally {
    savingDownload = false;
  }
}

export function download(blob, filename, notify) {
  if (window.IMIAndroid?.beginDownload) {
    saveBlobToAndroid(blob, filename, notify);
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  notify?.('已保存');
}

/** AbortSignal.timeout is missing on older Android WebViews. */
export function timeoutSignal(ms) {
  try { if (AbortSignal.timeout) return AbortSignal.timeout(ms); } catch { /* fall through */ }
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), ms);
  return ctrl.signal;
}

/** Doorbell / battery-powered models are hidden by the "过滤门铃/电池设备" option. */
export function isBatteryModel(model) {
  return /\.(cateye|feeder|chime)\./i.test(String(model || ''));
}

/** Snapshot a <video> to JPG. Mirrors legacy snapshot(). */
export function snapshot(video, name, notify) {
  if (!video || !video.videoWidth) {
    notify?.('画面还没准备好', true);
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  canvas.toBlob((blob) => {
    if (!blob) return;
    download(blob, `${safeFile(name)}_${stamp()}.jpg`, notify);
  }, 'image/jpeg', 0.94);
}
