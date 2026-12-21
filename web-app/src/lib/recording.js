// 录像设置/文件相关的前端逻辑与 API 封装。
// 桌面端通过 go2rtc 页面地址的 ?recBase=...&recording=1 指向本机侧车网关；
// fnOS 通过 /__imi/health 的 recording 能力位判断（同源相对路径）。
import { gatewayHealthSnapshot } from './api.js';

export function resolveRecordingSupport({ search, health } = {}) {
  let params;
  try {
    params = new URLSearchParams(search || '');
  } catch {
    params = new URLSearchParams('');
  }
  const recBase = params.get('recBase');
  if (recBase && params.get('recording') === '1') {
    return { base: recBase.replace(/\/+$/, ''), desktop: true };
  }
  if (health && health.service === 'imi-gateway' && health.recording === true) {
    return { base: '', desktop: false };
  }
  return null;
}

export function recordingSupport() {
  if (typeof window === 'undefined') return null;
  return resolveRecordingSupport({
    search: window.location?.search || '',
    health: gatewayHealthSnapshot(),
  });
}

const SEGMENT_RE = /^(\d{8})-(\d{6})\.mp4$/;

export function parseSegmentName(name) {
  const m = SEGMENT_RE.exec(String(name || ''));
  if (!m) return null;
  const time = m[2];
  return { date: m[1], time: `${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}` };
}

export function groupRecordingFilesByDate(files) {
  const byDate = new Map();
  for (const f of files || []) {
    const p = parseSegmentName(f?.name);
    const date = p ? p.date : '未知日期';
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(f);
  }
  const out = [...byDate.entries()].map(([date, list]) => ({
    date,
    files: [...list].sort((a, b) => (Number(b.start) || 0) - (Number(a.start) || 0)),
  }));
  out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return out;
}

export function recordingStateText(status) {
  if (!status) return '加载中…';
  if (status.disk_low) return '磁盘空间不足，已暂停录像';
  if (!status.enabled) return '未启用录像';
  if (status.available === false || !status.ffmpeg_version) return '录像不可用：未检测到 ffmpeg';
  if (status.dir_writable === false) {
    return `存储目录不可用${status.dir_error ? `：${status.dir_error}` : ''}`;
  }
  const cams = status.cameras || [];
  const enabled = cams.filter((c) => c.enabled);
  const active = enabled.filter((c) => c.state === 'recording');
  if (active.length > 0) return `录像中（${active.length}/${enabled.length} 路）`;
  return `已启用录像（${enabled.length} 路）`;
}

export function recordingClock(startSec) {
  const n = Number(startSec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatDuration(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 60) return `${Math.round(n)} 秒`;
  const m = Math.floor(n / 60);
  const s = Math.round(n % 60);
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function recUrl(support, path) {
  return `${support?.base || ''}${path}`;
}

async function recFetch(support, path, options = {}) {
  const res = await fetch(recUrl(support, path), {
    cache: 'no-store',
    credentials: 'include',
    ...options,
  });
  if (!res.ok) {
    let msg = '';
    try {
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        msg = data?.error || text;
      } catch {
        msg = text;
      }
    } catch { /* noop */ }
    const err = new Error(msg || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

export async function fetchRecordingStatus(support) {
  const res = await recFetch(support, '/recording/status');
  return res.json();
}

export async function fetchRecordingSettings(support) {
  const res = await recFetch(support, '/recording/settings');
  return res.json();
}

export async function saveRecordingSettings(support, patch) {
  const res = await recFetch(support, '/recording/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return res.json();
}

export async function fetchRecordingFiles(support, camera) {
  const qs = new URLSearchParams({ camera });
  const res = await recFetch(support, `/recording/files?${qs.toString()}`);
  return res.json();
}

export async function deleteRecordingFile(support, camera, name) {
  const qs = new URLSearchParams({ camera, name });
  await recFetch(support, `/recording/file?${qs.toString()}`, { method: 'DELETE' });
}

export function recordingFileUrl(support, camera, name, { inline = false, play = false } = {}) {
  const qs = new URLSearchParams({ camera, name });
  if (inline) qs.set('inline', '1');
  // play=1 走网关的 HEVC→H.264 转码回放端点（浏览器无法直接解码 HEVC 时使用）
  if (play) return recUrl(support, `/recording/play?${qs.toString()}`);
  return recUrl(support, `/recording/file?${qs.toString()}`);
}

// 分片间隔的合理上限（2×最大分片 3600s + 30s）。超过此值的间隔视为录制中断
// 缺口，不作为真实分片时长：否则时间轴色块横跨数小时、点击定位被钳到片尾连播。
export const MAX_CLIP_GAP_SECS = 7230;

/**
 * 给升序分片补上 end：优先用网关给的 duration，缺失时用下一段起点推算；
 * 最后一段离现在很近就按已录时长算，否则兜底 60 秒。
 * 显式/推算 duration 都按 MAX_CLIP_GAP_SECS 钳制，缺口不参与定位。
 */
export function withRanges(files) {
  const asc = [...(files || [])].sort((a, b) => Number(a.start) - Number(b.start));
  return asc.map((f, i) => {
    const start = Number(f.start);
    let dur = Number(f.duration) || 0;
    if (!dur && i < asc.length - 1) dur = Math.max(0, Number(asc[i + 1].start) - start);
    if (!dur) {
      const age = Math.floor(Date.now() / 1000) - start;
      dur = age > 0 && age < 3600 ? age : 60;
    }
    if (dur > MAX_CLIP_GAP_SECS) dur = MAX_CLIP_GAP_SECS;
    return { ...f, start, end: start + dur, dur };
  });
}
