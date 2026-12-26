import test from 'node:test';
import assert from 'node:assert/strict';
import { recordingPatch } from '../src/lib/recordingPatch.js';

const meta = { a: { name: '入口' }, b: { name: '走廊' } };
for (const partial of [undefined, true]) {
  for (const labels of [undefined, meta]) {
    test('isolated recording updates: partial=' + partial + ', labels=' + !!labels, () => {
      const state = { a: true, b: false };
      const send = patch => {
        const request = recordingPatch(patch, labels, partial);
        for (const [name, change] of Object.entries(request.cameras || {})) {
          if (!partial || 'enabled' in change) state[name] = !!change.enabled;
        }
        return request;
      };
      for (const patch of [{ retention_days: 14 }, { max_bytes: 10 * 1024 ** 3 },
        { segment_secs: 600 }, { dir: '/storage/second' }, { enabled: true }]) {
        assert.deepEqual(send(patch), patch);
        assert.deepEqual(state, { a: true, b: false });
      }
      for (const enabled of [true, false]) {
        const { cameras } = send({ cameras: { b: enabled } });
        assert.deepEqual(Object.keys(cameras), ['b']);
        assert.equal(cameras.b.label, labels?.b.name);
        assert.deepEqual(state, { a: true, b: enabled });
      }
      const edit = { cameras: { a: { audio: true } } };
      if (partial) {
        const { cameras } = send(edit);
        assert.deepEqual(cameras.a, { ...(labels ? { label: labels.a.name } : {}), ...edit.cameras.a });
        assert.deepEqual(state, { a: true, b: false });
      } else {
        assert.throws(() => send(edit), /不支持/);
      }
    });
  }
}
