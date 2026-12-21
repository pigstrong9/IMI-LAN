import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveRecordingSupport,
  parseSegmentName,
  groupRecordingFilesByDate,
  recordingStateText,
  recordingClock,
  formatDuration,
  withRanges,
  pickClipAt,
  resolveSeekOffset,
  UNKNOWN_CLIP_SECS,
} from '../src/lib/recording.js';

test('desktop query wins over gateway health', () => {
  assert.deepEqual(
    resolveRecordingSupport({ search: '?recBase=http%3A%2F%2F127.0.0.1%3A19842&recording=1', health: null }),
    { base: 'http://127.0.0.1:19842', desktop: true },
  );
  assert.deepEqual(
    resolveRecordingSupport({ search: '?recBase=http://127.0.0.1:19842/&recording=1', health: { service: 'imi-gateway', recording: true } }),
    { base: 'http://127.0.0.1:19842', desktop: true },
  );
});

test('gateway health enables fnOS mode, otherwise null', () => {
  assert.deepEqual(
    resolveRecordingSupport({ search: '', health: { service: 'imi-gateway', recording: true } }),
    { base: '', desktop: false },
  );
  assert.equal(resolveRecordingSupport({ search: '', health: { service: 'go2rtc' } }), null);
  assert.equal(resolveRecordingSupport({ search: '', health: { service: 'imi-gateway' } }), null);
  assert.equal(resolveRecordingSupport({ search: '', health: null }), null);
  // recBase without recording=1 is not treated as desktop support
  assert.equal(resolveRecordingSupport({ search: '?recBase=http://x', health: null }), null);
});

test('parseSegmentName extracts local date/time parts', () => {
  assert.deepEqual(parseSegmentName('20261220-230500.mp4'), { date: '20261220', time: '23:05:00' });
  assert.equal(parseSegmentName('junk.mp4'), null);
  assert.equal(parseSegmentName('2026122-230500.mp4'), null);
  assert.equal(parseSegmentName(''), null);
});

test('groups files by date newest first', () => {
  const g = groupRecordingFilesByDate([
    { name: '20261219-010000.mp4', start: 100, size: 10 },
    { name: '20261220-010000.mp4', start: 200, size: 20 },
    { name: '20261220-000000.mp4', start: 150, size: 30 },
  ]);
  assert.deepEqual(g.map((d) => d.date), ['20261220', '20261219']);
  assert.equal(g[0].files.length, 2);
  assert.equal(g[0].files[0].name, '20261220-010000.mp4');
  assert.equal(g[1].files.length, 1);
});

test('state text covers disabled / disk low / missing ffmpeg / recording', () => {
  assert.match(recordingStateText({ enabled: false, disk_low: false }), /未启用/);
  assert.match(recordingStateText({ enabled: true, disk_low: true }), /空间不足/);
  assert.match(recordingStateText({ enabled: true, available: false }), /ffmpeg/);
  assert.match(recordingStateText({ enabled: true, ffmpeg_version: '' }), /ffmpeg/);
  assert.match(recordingStateText({
    enabled: true, available: true, ffmpeg_version: 'ffmpeg version x', dir_writable: false, dir_error: '不可写',
  }), /不可用/);
  assert.match(recordingStateText({
    enabled: true, available: true, ffmpeg_version: 'ffmpeg version x', dir_writable: true,
    cameras: [
      { name: 'cam_1', enabled: true, state: 'recording' },
      { name: 'cam_2', enabled: true, state: 'idle' },
      { name: 'cam_3', enabled: false, state: 'disabled' },
    ],
  }), /录像中（1\/2 路）/);
});

test('withRanges marks missing duration / gap as unknown fixed short blocks', () => {
  const base = 1766000000; // 任意起点
  // 300s 配置下中断 1200s 后恢复：后端对前一段标 gap 且不输出 duration；最新非活动段也无 duration。
  const files = [
    { name: '20261220-120500.mp4', start: base, gap: true },
    { name: '20261220-122500.mp4', start: base + 1200 },
  ];
  const r = withRanges(files, { activeName: '', now: base + 1300 });
  assert.equal(r.length, 2);
  assert.equal(r[0].dur, UNKNOWN_CLIP_SECS);
  assert.equal(r[0].unknown, true);
  assert.equal(r[1].dur, UNKNOWN_CLIP_SECS);
  assert.equal(r[1].unknown, true);
  // 缺口不再被推算成 1200s 或钳成 2h 大色块
  assert.ok(r[0].end - r[0].start <= 60);
});

test('withRanges keeps real duration even when gap is flagged after it', () => {
  const base = 1766000000;
  // 后端实测真实时长 60s 并标记其后存在中断缺口：仍按真实 60s 展示，而不是 unknown
  const r = withRanges(
    [
      { name: 'a', start: base, duration: 60, gap: true },
      { name: 'b', start: base + 1200, duration: 120 },
    ],
    { activeName: '', now: base + 1300 },
  );
  assert.equal(r[0].dur, 60);
  assert.equal(r[0].unknown, false);
  assert.equal(r[1].dur, 120);
  assert.equal(r[1].unknown, false);
});

test('withRanges treats absurd explicit duration as unknown and uses age only for active clip', () => {
  const base = 1766000000;
  const r = withRanges(
    [
      { name: 'a', start: base, duration: 9 * 3600 },
      { name: 'b', start: base + 9 * 3600, dur: 0 },
      { name: 'c', start: base + 10 * 3600 },
    ],
    { activeName: 'c', now: base + 10 * 3600 + 1800 },
  );
  assert.equal(r[0].unknown, true);
  assert.equal(r[0].dur, UNKNOWN_CLIP_SECS);
  assert.equal(r[1].unknown, true);
  assert.equal(r[1].dur, UNKNOWN_CLIP_SECS);
  assert.equal(r[2].active, true);
  assert.equal(r[2].unknown, false);
  assert.equal(r[2].dur, 1800);
});

test('pickClipAt hits known clips but never clamps gap clicks to clip end', () => {
  const base = 1766000000;
  const clips = withRanges(
    [
      { name: 'a', start: base, duration: 300 },
      { name: 'b', start: base + 1200 },
    ],
    { activeName: '', now: base + 1300 },
  );
  const hit = pickClipAt(clips, base + 120);
  assert.equal(hit.clip.name, 'a');
  assert.equal(hit.offset, 120);
  // 落在缺口（a 结束之后、b 开始之前）：选最近片段并从片段开头播放
  for (const ts of [base + 600, base + 1500]) {
    const picked = pickClipAt(clips, ts);
    assert.equal(picked.offset, 0);
    assert.ok(picked.offset < picked.clip.dur || picked.clip.unknown);
  }
  // 落在未知时长片段 b 的短块范围内：不参与命中，仍从片段开头播放
  const unknownHit = pickClipAt(clips, base + 1210);
  assert.equal(unknownHit.clip.name, 'b');
  assert.equal(unknownHit.offset, 0);
});

test('resolveSeekOffset never clamps out-of-range offset to the very end', () => {
  // 时长内：正常保留，靠末尾时留 0.2s 余量
  assert.equal(resolveSeekOffset(120, 300), 120);
  assert.equal(resolveSeekOffset(299.95, 300), 299.8);
  // 超出/等于真实时长：回到片段开头，不能钳到 duration-0.2 触发 ended 自动连播
  assert.equal(resolveSeekOffset(300, 300), 0);
  assert.equal(resolveSeekOffset(600, 300), 0);
  // 非有限时长保留请求偏移；非法输入归零
  assert.equal(resolveSeekOffset(120, Number.NaN), 120);
  assert.equal(resolveSeekOffset(120, Number.POSITIVE_INFINITY), 120);
  assert.equal(resolveSeekOffset(-5, 300), 0);
  assert.equal(resolveSeekOffset(10, 0), 0);
});

test('clock and duration formatting', () => {
  const d = new Date(2026, 11, 20, 23, 5, 7);
  assert.equal(recordingClock(Math.floor(d.getTime() / 1000)), '23:05:07');
  assert.equal(recordingClock(0), '');
  assert.equal(formatDuration(42), '42 秒');
  assert.equal(formatDuration(300), '5 分钟');
  assert.equal(formatDuration(305), '5 分 5 秒');
  assert.equal(formatDuration(''), '');
});
