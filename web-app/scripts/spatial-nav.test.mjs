import test from 'node:test';
import assert from 'node:assert/strict';
import { pickNextIndex } from '../src/lib/spatialNav.js';

const rect = (left, top, right, bottom) => ({ left, top, right, bottom });

test('right picks the nearest element to the right, not a far diagonal one', () => {
  const cur = rect(0, 0, 100, 100);
  const list = [
    rect(120, 0, 220, 100),   // 0: aligned right
    rect(150, 400, 250, 500), // 1: right but far below
    rect(-200, 0, -100, 100), // 2: left
  ];
  assert.equal(pickNextIndex(list, cur, 'right'), 0);
});

test('down prefers the element below that overlaps horizontally', () => {
  const cur = rect(100, 0, 200, 100);
  const list = [
    rect(240, 120, 340, 220), // 0: below but no horizontal overlap
    rect(110, 130, 210, 230), // 1: below and aligned
  ];
  assert.equal(pickNextIndex(list, cur, 'down'), 1);
});

test('returns -1 when nothing exists in that direction', () => {
  const cur = rect(0, 0, 100, 100);
  const list = [rect(-200, 0, -100, 100), rect(0, -200, 100, -100)];
  assert.equal(pickNextIndex(list, cur, 'right'), -1);
  assert.equal(pickNextIndex(list, cur, 'down'), -1);
});

test('up and left work symmetrically', () => {
  const cur = rect(200, 200, 300, 300);
  const list = [rect(200, 50, 300, 150), rect(50, 200, 150, 300)];
  assert.equal(pickNextIndex(list, cur, 'up'), 0);
  assert.equal(pickNextIndex(list, cur, 'left'), 1);
});

test('tie on distance falls back to the better aligned candidate', () => {
  const cur = rect(0, 0, 100, 100);
  const list = [
    rect(140, 260, 240, 360), // diagonal down-right, same primary distance
    rect(140, 120, 240, 220), // nearly aligned
  ];
  assert.equal(pickNextIndex(list, cur, 'right'), 1);
});
