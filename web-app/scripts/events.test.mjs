import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearEventCache,
  clipSegmentUrls,
  eventDayList,
  eventDuration,
  eventLabel,
  fetchEvents,
  supportsHevc,
} from '../src/lib/events.js';

test('eventDayList dedupes and sorts newest first', () => {
  assert.deepEqual(
    eventDayList([
      { day: '2026-12-06' },
      { day: '2026-12-07' },
      { day: '2026-12-06' },
      {},
    ]),
    ['2026-12-07', '2026-12-06'],
  );
  assert.deepEqual(eventDayList(null), []);
});

test('eventLabel maps known types and keeps engine labels', () => {
  assert.equal(eventLabel('motion'), '移动侦测');
  assert.equal(eventLabel('Ring'), '有人按铃');
  assert.equal(eventLabel({ label: 'AI', event_type: 'AI' }), 'AI');
  assert.equal(eventLabel('unknown'), 'unknown');
  assert.equal(eventLabel(''), '事件');
});

test('eventDuration formats seconds/minutes', () => {
  assert.equal(eventDuration({ duration: 9 }), '9 秒');
  assert.equal(eventDuration({ duration: 120 }), '2 分钟');
  assert.equal(eventDuration({ duration: 0 }), '');
});

test('clipSegmentUrls appends codec without breaking existing query', () => {
  const clip = { segments: [{ url: '/api/xiaomi/events/seg?tok=a' }, { url: '/api/xiaomi/events/seg?tok=b' }] };
  assert.deepEqual(clipSegmentUrls(clip, 'h264'), [
    '/api/xiaomi/events/seg?tok=a&codec=h264',
    '/api/xiaomi/events/seg?tok=b&codec=h264',
  ]);
  assert.deepEqual(clipSegmentUrls(clip), ['/api/xiaomi/events/seg?tok=a', '/api/xiaomi/events/seg?tok=b']);
  assert.deepEqual(clipSegmentUrls(null, 'h264'), []);
});

test('supportsHevc is false without a DOM', () => {
  assert.equal(supportsHevc(), false);
});

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

test('fetchEvents builds URL, caches for 60s, and maps errors', async () => {
  clearEventCache();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse(200, { days: ['2026-12-07'], events: [{ day: '2026-12-07' }] });
  };
  const params = { id: '30072847', region: 'cn', did: '448549397', model: 'chuangmi.camera.029a02', days: 7 };
  const first = await fetchEvents(params, { fetchImpl });
  const second = await fetchEvents(params, { fetchImpl });
  assert.equal(first.events.length, 1);
  assert.equal(second.events.length, 1);
  assert.equal(calls.length, 1, 'second call must use cache');
  assert.match(calls[0], /\/api\/xiaomi\/events\?/);
  assert.match(calls[0], /id=30072847/);
  assert.match(calls[0], /did=448549397/);
  assert.match(calls[0], /days=7/);

  clearEventCache();
  await assert.rejects(
    fetchEvents(params, { fetchImpl: async () => jsonResponse(502, { error: 'boom' }) }),
    (err) => err.status === 502 && /云端/.test(err.message),
  );
  await assert.rejects(fetchEvents({ id: '', did: '1' }, { fetchImpl }), (err) => err.status === 400);
});
