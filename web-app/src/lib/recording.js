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

// 分片间隔的合理上限（2×最大分片 3600s + 30s）。显式 duration 超过此值的视为脏数据，
// 按「未知时长」处理而不是钳成超大色块；缺失/标记 gap 的片段也用固定短块展示。
export const MAX_CLIP_GAP_SECS = 7230;
// 未知时长分片（录制缺口后的片段、缺少 duration 的非活动分片）的展示宽度（秒）。
export const UNKNOWN_CLIP_SECS = 60;

/**
 * 给升序分片补上 end。网关已从 MP4 mvhd 给出真实 duration，只有该值可信时才直接采用；
 * 缺失 duration 或超过 MAX_CLIP_GAP_SECS 的脏数据标记 unknown，按固定短块
 * （UNKNOWN_CLIP_SECS）展示，不再用下一段起点推算（否则缺口会被画成长片段）。
 * gap 仅表示该片段之后有录制中断（可能是真实时长），不单独触发 unknown。
 * 正在录制中的活动分片按已录时长（now - start）估算；其余未知片段不参与时间轴定位。
 */
export function withRanges(files, { activeName = '', now = Math.floor(Date.now() / 1000) } = {}) {
  const asc = [...(files || [])].sort((a, b) => Number(a.start) - Number(b.start));
  return asc.map((f) => {
    const start = Number(f.start);
    const raw = Number(f.duration) || 0;
    const active = !!activeName && f.name === activeName;
    let dur = raw;
    let unknown = false;
    if (!(raw > 0 && raw <= MAX_CLIP_GAP_SECS)) {
      if (active) {
        const age = now - start;
        dur = age > 0 && age <= MAX_CLIP_GAP_SECS ? age : UNKNOWN_CLIP_SECS;
      } else {
        dur = UNKNOWN_CLIP_SECS;
        unknown = true;
      }
    }
    return { ...f, start, end: start + dur, dur, active, unknown };
  });
}

/**
 * 计算视频元数据加载后的真实定位偏移。请求偏移超过媒体真实时长时（例如时间轴
 * 估算出的偏移比实际片段更长），必须回到片段开头播放，不能钳到片尾 duration-0.2：
 * 否则视频会立刻 ended 并触发自动连播跳到下一段。偏移在时长内时正常钳到末尾前 0.2s。
 * duration 非有限数（未知/流式）时保留请求偏移。
 */
export function resolveSeekOffset(requestedOffset, duration) {
  const req = Math.max(0, Number(requestedOffset) || 0);
  if (req <= 0) return 0;
  if (typeof duration !== 'number' || !Number.isFinite(duration)) return req;
  if (duration <= 0) return 0;
  if (req >= duration) return 0;
  return Math.min(req, Math.max(0, duration - 0.2));
}

/**
 * 时间轴定位：命中有明确时长（非 unknown）的片段时返回相对片段起点的偏移；
 * 落在录制缺口或未知时长片段上时改为最近的片段并从片段开头播放（offset=0），
 * 绝不把 offset 钳到片尾导致立刻 ended 并自动连播跳走。
 */
export function pickClipAt(clips, ts) {
  if (!clips || !clips.length) return null;
  const hit = clips.find((c) => !c.unknown && ts >= c.start && ts < c.end);
  if (hit) return { clip: hit, offset: Math.max(0, ts - hit.start) };
  let best = clips[0];
  let bestDist = Infinity;
  for (const c of clips) {
    const dist = ts < c.start ? c.start - ts : ts > c.end ? ts - c.end : 0;
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return { clip: best, offset: 0 };
}
