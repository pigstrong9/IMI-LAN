import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveWallMode } from '../src/lib/wallMode.js';

test('?wall=1 boots directly into wall mode', () => {
  assert.equal(resolveWallMode('?wall=1'), true);
});

test('missing or unrelated params keep the normal dashboard', () => {
  assert.equal(resolveWallMode(''), false);
  assert.equal(resolveWallMode('?tv=1'), false);
  assert.equal(resolveWallMode('?room=1'), false);
});

test('only the literal value 1 enables wall mode', () => {
  assert.equal(resolveWallMode('?wall=0'), false);
  assert.equal(resolveWallMode('?wall=true'), false);
  assert.equal(resolveWallMode('?wall='), false);
});

test('wall combines with other boot params', () => {
  assert.equal(resolveWallMode('?tv=1&wall=1'), true);
  assert.equal(resolveWallMode('?wall=1&tv=1'), true);
});
