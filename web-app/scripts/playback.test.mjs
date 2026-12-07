import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MERGE_GAP_SECONDS,
  clampSeek,
  dayOf,
  dayStart,
  fetchPlaybackPos,
  fetchTimeline,
  formatClock,
  goLive,
  isPlaybackCapable,
  mergeTimelineRuns,
  normalizeSpeed,
  percentToTs,
  positionToPercent,
  secondsOfDay,
  seekPlayback,
  segmentInDay,
} from '../src/lib/playback.js';

/** Local Unix seconds helper so the tests are timezone-independent. */
function localTs(y, mo, d, h = 0, mi = 0, s = 0) {
  return Math.floor(new Date(y, mo - 1, d, h, mi, s, 0).getTime() / 1000);
}

/* ------------------------------------------------------------------ */
/* mergeTimelineRuns                                                   */
/* ------------------------------------------------------------------ */

test('mergeTimelineRuns merges runs separated by exactly the 2s tolerance', () => {
  assert.equal(MERGE_GAP_SECONDS, 2);
  const runs = mergeTimelineRuns([
    { start: 100, duration: 60, type: 0 },
    { start: 162, duration: 60, type: 0 }, // gap = 162 - 160 = 2 → merged
    { start: 300, duration: 60, type: 1 },
  ]);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0], { start: 100, end: 222, duration: 122, type: 0 });
  assert.deepEqual(runs[1], { start: 300, end: 360, duration: 60, type: 1 });
});

test('mergeTimelineRuns keeps runs split when the gap exceeds 2s', () => {
  const runs = mergeTimelineRuns([
    { start: 100, duration: 60, type: 0 },
    { start: 163, duration: 60, type: 0 }, // gap = 3 → separate
  ]);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].start, 163);
});

test('mergeTimelineRuns never crosses event-type boundaries', () => {
  const runs = mergeTimelineRuns([
    { start: 100, end: 160, duration: 60, type: 0 },
    { start: 161, end: 221, duration: 60, type: 1 },
    { start: 222, end: 282, duration: 60, type: 1 },
    { start: 283, end: 343, duration: 60, type: 2 },
  ]);
  assert.deepEqual(runs.map((r) => r.type), [0, 1, 2]);
  assert.equal(runs[1].end, 282);
});

test('mergeTimelineRuns sorts unsorted input and absorbs overlaps', () => {
  const runs = mergeTimelineRuns([
    { start: 300, duration: 60, type: 0 }, // 300–360
    { start: 100, duration: 100, type: 0 }, // 100–200 overlaps next
    { start: 190, duration: 20, type: 0 }, // 190–210
  ]);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0], { start: 100, end: 210, duration: 110, type: 0 });
  assert.deepEqual(runs[1], { start: 300, end: 360, duration: 60, type: 0 });
});

test('mergeTimelineRuns returns an empty list for an empty card', () => {
  assert.deepEqual(mergeTimelineRuns([]), []);
  assert.deepEqual(mergeTimelineRuns(null), []);
  assert.deepEqual(mergeTimelineRuns(undefined), []);
});

/* ------------------------------------------------------------------ */
/* clampSeek                                                           */
/* ------------------------------------------------------------------ */

test('clampSeek clamps into the nearest segment', () => {
  const seg = [{ start: 100, end: 200, duration: 100, type: 0 }];
  assert.deepEqual(clampSeek(seg, 50), { start: 100, offset: 0 });
  assert.deepEqual(clampSeek(seg, 150), { start: 100, offset: 50 });
  // After the run: stick to the last usable second of the file.
  assert.deepEqual(clampSeek(seg, 9000), { start: 100, offset: 99 });
  // Exactly on the run end never seeks past EOF.
  assert.deepEqual(clampSeek(seg, 200), { start: 100, offset: 99 });
});

test('clampSeek picks the closest of several runs', () => {
  const segs = [
    { start: 100, end: 200, duration: 100, type: 0 },
    { start: 1000, end: 1100, duration: 100, type: 1 },
  ];
  assert.deepEqual(clampSeek(segs, 260), { start: 100, offset: 99 });
  assert.deepEqual(clampSeek(segs, 900), { start: 1000, offset: 0 });
  assert.deepEqual(clampSeek(segs, 1050), { start: 1000, offset: 50 });
});

test('clampSeek returns null for an empty card or bad input', () => {
  assert.equal(clampSeek([], 123), null);
  assert.equal(clampSeek([], undefined), null);
  assert.equal(clampSeek([{ start: 100, end: 200, duration: 100, type: 0 }], 'nope'), null);
});

/* ------------------------------------------------------------------ */
/* Cross-day handling                                                  */
/* ------------------------------------------------------------------ */

test('cross-day: a run spanning midnight is visible on both days', () => {
  const start = localTs(2026, 12, 6, 23, 50);
  const seg = { start, end: start + 1200, duration: 1200, type: 0 };
  assert.equal(dayOf(seg.start), '2026-12-06');
  assert.equal(dayOf(seg.end), '2026-12-07');
  assert.equal(segmentInDay(seg, '2026-12-06'), true);
  assert.equal(segmentInDay(seg, '2026-12-07'), true);
  assert.equal(segmentInDay(seg, '2026-12-08'), false);
});

test('cross-day: seek after midnight snaps into the next day run', () => {
  const segs = [
    { start: localTs(2026, 12, 6, 22, 0), duration: 3600, type: 0 }, // 22:00–23:00
    { start: localTs(2026, 12, 7, 0, 0), duration: 3600, type: 0 }, // 00:00–01:00
  ];
  const target = localTs(2026, 12, 7, 0, 0, 5);
  const hit = clampSeek(segs, target);
  assert.equal(hit.start, localTs(2026, 12, 7, 0, 0));
  assert.equal(hit.offset, 5);
});

test('day helpers round-trip local midnight', () => {
  const base = dayStart('2026-12-07');
  assert.equal(base, localTs(2026, 12, 7));
  assert.equal(dayOf(base), '2026-12-07');
  assert.equal(secondsOfDay(base + 3661), 3661);
  assert.equal(dayStart('nope'), null);
});

test('positionToPercent clamps to the selected day and inverts with percentToTs', () => {
  const day = '2026-12-07';
  const base = dayStart(day);
  assert.equal(positionToPercent(base, day), 0);
  assert.equal(positionToPercent(base + 43200, day), 50);
  assert.equal(positionToPercent(base + 86400 * 2, day), 100);
  assert.equal(positionToPercent(base - 500, day), 0);
  assert.equal(percentToTs(50, day), base + 43200);
  const ts = base + 3600;
  assert.equal(percentToTs(positionToPercent(ts, day), day), ts);
});

test('formatClock renders clocks and day labels', () => {
  const ts = localTs(2026, 12, 7, 9, 5, 7);
  assert.equal(formatClock(ts), '09:05:07');
  assert.equal(formatClock(ts, { seconds: false }), '09:05');
  assert.equal(formatClock('2026-12-07'), '12月7日');
  assert.equal(formatClock('2026-01-09'), '1月9日');
  assert.equal(formatClock('garbage'), 'garbage');
  assert.equal(formatClock(NaN), '--:--');
});

/* ------------------------------------------------------------------ */
/* Misc helpers                                                        */
/* ------------------------------------------------------------------ */

test('isPlaybackCapable detects xiaomi streams only', () => {
  assert.equal(isPlaybackCapable({ name: 'cam_1', did: '1' }), true);
  assert.equal(isPlaybackCapable({ name: 'cam_1', model: 'xiaomi.camera.082ac1' }), true);
  assert.equal(isPlaybackCapable({ name: 'cam_1', model: 'other' }, {}), false);
  assert.equal(isPlaybackCapable({ name: 'cam_1' }, { did: '42' }), true);
  assert.equal(isPlaybackCapable(null, {}), false);
});

test('normalizeSpeed only accepts 1/4/16', () => {
  assert.equal(normalizeSpeed(4), 4);
  assert.equal(normalizeSpeed('16'), 16);
  assert.equal(normalizeSpeed(8), 1);
  assert.equal(normalizeSpeed(undefined), 1);
});

/* ------------------------------------------------------------------ */
/* API wrappers + error mapping                                        */
/* ------------------------------------------------------------------ */

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : '') },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

test('fetchTimeline parses the timeline payload and URL-encodes the name', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, {
      name: 'cam_1', did: '1', channel: '0',
      segments: [{ start: 100, end: 160, duration: 60, type: 0 }],
      days: ['2026-12-06'], raw_count: 1, elapsed_ms: 87, protocol: 'cs2+udp+reuse',
    });
  };
  const data = await fetchTimeline('cam_1', { fetchImpl });
  assert.equal(data.raw_count, 1);
  assert.equal(calls[0].url, '/api/xiaomi/timeline?name=cam_1');
  assert.equal(calls[0].init.method, undefined);

  await fetchTimeline('cam 1/2', { fetchImpl });
  assert.equal(calls[1].url, '/api/xiaomi/timeline?name=cam%201%2F2');

  await fetchTimeline('cam_1', { refresh: true, fetchImpl });
  assert.equal(calls[2].url, '/api/xiaomi/timeline?name=cam_1&refresh=1');
});

test('fetchPlaybackPos reads the position payload', async () => {
  const fetchImpl = async (url) => {
    assert.equal(url, '/api/xiaomi/playback?name=cam_1');
    return jsonResponse(200, { name: 'cam_1', ts: 1765000450, speed: 4, active: true, is_playback: true, seeking: false });
  };
  const pos = await fetchPlaybackPos('cam_1', { fetchImpl });
  assert.equal(pos.speed, 4);
  assert.equal(pos.is_playback, true);
});

test('seekPlayback posts ts + speed (normalized) to the seek action', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, { ok: true, name: 'cam_1', file_start: 100, offset: 50, speed: 4 });
  };
  const res = await seekPlayback('cam_1', 150.9, 4, { fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].url, '/api/xiaomi/playback?name=cam_1&action=seek&ts=150&speed=4');

  await seekPlayback('cam_1', 150, 8, { fetchImpl });
  assert.match(calls[1].url, /speed=1$/);
});

test('goLive posts to the live action', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, { ok: true, name: 'cam_1' });
  };
  await goLive('cam_1', { fetchImpl });
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].url, '/api/xiaomi/playback?name=cam_1&action=live');
});

test('error mapping: 404 / 409 / 502 / 400 carry status + stable code', async () => {
  const cases = [
    [404, 'NOT_FOUND', /不存在/],
    [409, 'NO_SESSION', /先播放画面/],
    [502, 'UPSTREAM', /暂时不可用/],
    [400, 'BAD_REQUEST', /参数/],
  ];
  for (const [status, code, re] of cases) {
    const fetchImpl = async () => jsonResponse(status, { error: 'boom' });
    await assert.rejects(fetchTimeline('cam_1', { fetchImpl }), (err) => {
      assert.equal(err.status, status);
      assert.equal(err.code, code);
      assert.match(err.message, re);
      return true;
    });
  }
});

test('error mapping: a network failure surfaces as UNKNOWN with the cause attached', async () => {
  const boom = new Error('offline');
  const fetchImpl = async () => { throw boom; };
  await assert.rejects(goLive('cam_1', { fetchImpl }), (err) => {
    assert.equal(err.status, 0);
    assert.equal(err.code, 'UNKNOWN');
    assert.equal(err.cause, boom);
    return true;
  });
});

test('wrappers reject a missing stream name without calling fetch', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return jsonResponse(200, {}); };
  await assert.rejects(fetchTimeline('', { fetchImpl }), /流名/);
  await assert.rejects(seekPlayback('cam_1', 0, 1, { fetchImpl }), (err) => err.status === 400);
  assert.equal(called, false);
});
