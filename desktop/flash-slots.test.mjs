import test from 'node:test';
import assert from 'node:assert/strict';
import { FlashSlots } from '../web/flash-slots.js';

const fresh = () => new FlashSlots(v => JSON.stringify(v));
const nothing = { changed: [], again: [] };

test('news goes to its own slot and to no other board, project or erased data', () => {
  const f = fresh(), a = f.give('u', 1);
  assert.deepEqual(f.hear({ gen: a, data: 2 }), { changed: [['u', 2]], again: [] });
  const erased = f.give('u', null);
  assert.deepEqual(f.hear({ gen: a, data: 3 }), nothing);
  assert.deepEqual([f.current('u').data, f.current('u').token], [null, erased]);
  f.drop('u'); f.give('u', null);
  assert.deepEqual(f.hear({ gen: erased, data: 4, gone: true }), nothing);
  f.reset();
  assert.deepEqual(f.hear({ gen: erased, data: 5 }), nothing);
  assert.ok(f.give('u', 1) > erased + 1);
});

test('an undo gets the last words, whichever comes first', () => {
  let f = fresh(), a = f.give('u', 1), t = f.drop('u');
  assert.deepEqual(f.hear({ gen: a, data: 2, gone: true }), nothing);
  assert.equal(f.back('u', t, 1), 2);
  const b = f.give('u', 2, { follow: true });
  assert.equal(f.unsure('u'), true); assert.equal(f.slots.get(b).origin, null);

  f = fresh(); a = f.give('u', 1); t = f.drop('u');
  assert.equal(f.back('u', t), 1); f.give('u', 1, { follow: true });
  assert.deepEqual(f.hear({ gen: a, data: 2, gone: true }), { changed: [['u', 2]], again: ['u'] });
  assert.deepEqual(f.hear({ gen: a, data: 9, gone: true }), nothing);
});

test('undo, redo, undo: every step has the last words', () => {
  const f = fresh(), a = f.give('u', 1); f.back('u', f.drop('u'));
  const b = f.give('u', 1, { follow: true }), t = f.drop('u');
  f.back('u', t); f.give('u', 1, { follow: true });
  assert.deepEqual(f.hear({ gen: a, data: 2, gone: true }).changed, [['u', 2]]);
  // the board in between says goodbye with what it was given, which is older
  assert.deepEqual(f.hear({ gen: b, data: 1, gone: true }), { changed: [], again: ['u'] });
  assert.equal(f.current('u').data, 2);
});

test('an erase or a value of its own ends the wait for an earlier board', () => {
  let f = fresh(), a = f.give('u', 1); f.back('u', f.drop('u')); f.give('u', 1, { follow: true });
  f.give('u', null);
  assert.deepEqual(f.hear({ gen: a, data: 2, gone: true }), nothing);
  // the same with the erased board deleted again
  f = fresh(); a = f.give('u', 1); f.back('u', f.drop('u')); f.give('u', 1, { follow: true }); const e = f.give('u', null), t = f.drop('u');
  f.hear({ gen: a, data: 2, gone: true }); f.hear({ gen: e, data: null, gone: true });
  assert.equal(f.back('u', t, 7), null);
  // a newer value of the board itself
  f = fresh(); a = f.give('u', 1); f.back('u', f.drop('u')); const b = f.give('u', 1, { follow: true });
  assert.deepEqual(f.hear({ gen: b, data: 4 }).changed, [['u', 4]]);
  assert.deepEqual(f.hear({ gen: a, data: 2, gone: true }), nothing); assert.equal(f.current('u').data, 4);
  // a value that returns to the first one counts as well
  assert.deepEqual(f.hear({ gen: b, data: 1 }).changed, [['u', 1]]);
});

test('held data stays, and last words without data end the wait', () => {
  let f = fresh(); const h = f.give('u', 'theirs', { held: true });
  assert.deepEqual(f.hear({ gen: h, data: 3, gone: true }), nothing); assert.equal(f.back('u', f.drop('u')), 'theirs');
  f = fresh(); const a = f.give('u', 1); f.back('u', f.drop('u')); const b = f.give('u', 1, { follow: true });
  assert.deepEqual(f.hear({ gen: a, gone: true }), nothing); assert.equal(f.slots.get(b).origin, null);
});

test('knows when something may be missing', () => {
  const f = fresh(); assert.equal(f.unsure('u'), false);
  f.give('u', 1, { sent: false }); assert.equal(f.unsure('u'), false);
  const a = f.give('u', 1); assert.equal(f.unsure('u'), true);
  f.back('u', f.drop('u')); f.give('u', 1, { sent: false, follow: true }); assert.equal(f.unsure('u'), true);
  f.hear({ gen: a, data: 2 }); assert.equal(f.unsure('u'), true); assert.equal(f.current('u').data, 2);
  f.forget(); assert.equal(f.unsure('u'), false);
});

test('a restored board that is off does not get the last words from before', () => {
  const f = fresh(), old = f.give('u', 12); // it ran, stored 0, and a restore switched it off with 12
  const now = f.give('u', 12, { sent: false }); assert.equal(f.unsure('u'), false);
  assert.deepEqual(f.hear({ gen: old, data: 0, gone: true }), nothing); assert.equal(f.current('u').data, 12);
  // when it is switched on again it follows only itself
  const next = f.give('u', 12, { follow: true }); assert.equal(f.slots.get(next).origin, now);
  assert.deepEqual(f.hear({ gen: next, data: 3 }).changed, [['u', 3]]);
});

test('old slots go, live ones stay', () => {
  const f = fresh(), first = f.give('keep', 1); for (let i = 0; i < 1200; i++) f.give('u', i);
  assert.ok(f.slots.size <= 501 && f.slots.has(first)); assert.equal(f.current('u').data, 1199);
});
