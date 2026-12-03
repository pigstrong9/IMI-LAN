import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTvMode } from '../src/lib/tvMode.js';

test('?tv=1 forces TV mode even on touch devices', () => {
  assert.equal(resolveTvMode({ forced: true, shellTv: false, maxTouchPoints: 5 }), true);
});

test('shell TV detection is ignored when a touchscreen is present', () => {
  assert.equal(resolveTvMode({ shellTv: true, maxTouchPoints: 5 }), false);
});

test('touch-less shell TV device enables TV mode', () => {
  assert.equal(resolveTvMode({ shellTv: true, maxTouchPoints: 0 }), true);
});

test('no TV signal keeps the normal dashboard', () => {
  assert.equal(resolveTvMode({ shellTv: false, maxTouchPoints: 0 }), false);
});
