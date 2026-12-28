'use strict';
// lib/clientkeep.js: which client log lines are kept in client_log, and the row each becomes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { keepRow } = require('../lib/clientkeep');

const T = '2026-12-23T21:08:02.653Z';

test("a page's counted failure is kept with the request it was", () => {
  assert.deepEqual(keepRow({ src: 'web', ev: 'occurrence', page: '/', msg: 'request cut by the page being suspended: Load failed',
    detail: 'GET /api/surf/history', t: T }),
  { src: 'web', ev: 'occurrence', at: T,
    data: { page: '/', msg: 'request cut by the page being suspended: Load failed', detail: 'GET /api/surf/history' } });
});

test("a page's error is not kept: the responder has all of it", () => {
  assert.equal(keepRow({ src: 'web', ev: 'error', page: '/', msg: 'x', t: T }), null);
});

test("the watch's, the phone's and the TV's lines are kept, their heartbeats and per-frame lines are not", () => {
  for (const src of ['watch', 'phone', 'tv']) {
    assert.deepEqual(keepRow({ src, ev: 'record-start', id: 'a', t: T }), { src, ev: 'record-start', data: { id: 'a' }, at: T });
    for (const ev of ['frame', 'geo', 'alarmclock', 'tvring']) assert.equal(keepRow({ src, ev, t: T }), null, ev);
  }
});

test('a line from no known source, or naming no event, is not kept', () => {
  assert.equal(keepRow({ ev: 'alarmclock', surface: 'phone' }), null);
  assert.equal(keepRow({ src: 'watch' }), null);
  assert.equal(keepRow(null), null);
});

test('a line with no readable time is stamped when it arrived', () => {
  const now = Date.parse(T);
  assert.equal(keepRow({ src: 'phone', ev: 'x' }, now).at, T);
  assert.equal(keepRow({ src: 'phone', ev: 'x', t: 'nonsense' }, now).at, T);
});

test('what the device knew at a failure is not kept a second time here', () => {
  assert.deepEqual(keepRow({ src: 'phone', ev: 'app-crash', diagnostic: { kind: 'crash' }, stack: 'x', signal: 5, t: T }).data, { signal: 5 });
});
