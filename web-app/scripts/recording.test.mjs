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
  MAX_CLIP_GAP_SECS,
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

test('withRanges caps interruption gap so timeline does not span hours', () => {
  const base = 1766000000; // 任意起点
  const files = [
    { name: '20261220-230000.mp4', start: base, duration: 300 },
    // 显式 duration 为 9h 缺口：必须被钳制
    { name: '20261221-080000.mp4', start: base + 9 * 3600, duration: 9 * 3600 },
  ];
  const r = withRanges(files);
  assert.equal(r.length, 2);
  assert.equal(r[0].dur, 300);
  assert.equal(r[1].dur, MAX_CLIP_GAP_SECS);
  assert.equal(r[1].end - r[1].start, MAX_CLIP_GAP_SECS);
});

test('withRanges infers duration but caps next-start gap', () => {
  const base = 1766000000;
  const files = [
    { name: 'a', start: base },
    { name: 'b', start: base + 30 * 3600 }, // 推算 gap 30h -> 钳制
  ];
  const r = withRanges(files);
  assert.equal(r[0].dur, MAX_CLIP_GAP_SECS);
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
