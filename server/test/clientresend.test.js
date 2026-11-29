'use strict';
// lib/clientresend.js: a batch the hub stored, sent again because its answer was lost, is not stored or
// reported twice, even when the copy arrives while the first is still being written; a batch the hub
// failed to store, and lines alike within one batch, are kept.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResendGuard } = require('../lib/clientresend');

const fail = { src: 'watch', ev: 'request-failed', t: '2026-11-28T04:10:39.120Z', build: '238', level: 'error', path: '/api/voice-messages' };
const link = (reachable) => ({ src: 'watch', ev: 'phone-link', t: '2026-11-28T04:10:40.004Z', build: '238', reachable });

test('lines of a stored batch that come again are dropped, new lines with them kept', async () => {
  const g = createResendGuard();
  const first = await g.take([fail]);
  assert.deepEqual([first.kept, first.dropped], [[fail], 0]);
  first.settle(true);
  const again = await g.take([{ ...fail }, link(true), link(false)]);
  assert.equal(again.dropped, 1);
  assert.deepEqual(again.kept, [link(true), link(false)]);
});

test('field order does not make a resent line look new', async () => {
  const g = createResendGuard();
  (await g.take([fail])).settle(true);
  const reordered = Object.fromEntries(Object.entries(fail).reverse());
  assert.equal((await g.take([reordered])).dropped, 1);
});

test('a batch the hub did not store comes through whole when it is sent again', async () => {
  const g = createResendGuard();
  (await g.take([fail])).settle(false);
  assert.equal((await g.take([fail])).dropped, 0);
});

test('a resend arriving while the first copy is being written waits, and is dropped once it is stored', async () => {
  const g = createResendGuard();
  const first = await g.take([fail, link(true)]);
  let second = null;
  const waiting = g.take([{ ...fail }, link(false)]).then((t) => { second = t; });
  await new Promise((r) => setImmediate(r));
  assert.equal(second, null, 'checked before the first copy settled');
  first.settle(true);
  await waiting;
  assert.equal(second.dropped, 1);
  assert.deepEqual(second.kept, [link(false)]);
});

test('a resend waiting on a copy whose write failed is kept', async () => {
  const g = createResendGuard();
  const first = await g.take([fail]);
  const waiting = g.take([{ ...fail }]);
  first.settle(false);
  assert.equal((await waiting).dropped, 0);
});

test('a batch sharing no line with one in flight does not wait', async () => {
  const g = createResendGuard();
  await g.take([fail]);     // never settled
  assert.equal((await g.take([link(true)])).dropped, 0);
});

test('identical lines within one batch are each kept', async () => {
  const g = createResendGuard();
  assert.equal((await g.take([fail, { ...fail }])).kept.length, 2);
});

test('a line is forgotten after the keep window and past the cap', async () => {
  const g = createResendGuard({ keepMs: 1000, cap: 2 });
  (await g.take([fail], 0)).settle(true, 0);
  const expired = await g.take([fail], 2000);
  assert.equal(expired.dropped, 0);
  expired.settle(false, 2000);
  (await g.take([fail, link(true), link(false)], 3000)).settle(true, 3000);
  const capped = await g.take([fail], 3000);
  assert.equal(capped.dropped, 0);
  capped.settle(false, 3000);
  assert.equal((await g.take([link(false)], 3000)).dropped, 1);
});
