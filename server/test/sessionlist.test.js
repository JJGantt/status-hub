'use strict';
// public/sessionlist.js: the pane's full list of sessions, brought up to date by a capped payload.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/sessionlist.js'), 'utf8')));

// A parked row active `min` minutes past a fixed hour, numbered n.
const T0 = Date.parse('2026-12-12T10:00:00Z');
const row = (id, min, n, extra = {}) => ({ id, n, at: new Date(T0 + min * 60000).toISOString(), status: 'evicted', ...extra });
const ids = (p) => [...(p.resident || []), ...(p.evicted || [])].sort((a, b) => a.n - b.n).map((r) => r.id);

// Held: every parked session, newest first: p5 (n2) .. p1 (n6), and one running r (n1).
const held = () => ({
  resident: [{ id: 'r', n: 1, at: new Date(T0 + 99 * 60000).toISOString(), status: 'resident' }],
  evicted: [row('p5', 50, 2), row('p4', 40, 3), row('p3', 30, 4), row('p2', 20, 5), row('p1', 10, 6)],
  parked_total: 5,
});
// A frame capped at two parked rows.
const frame = (resident, evicted, total) => ({ resident, evicted, parked_total: total });

test('a capped frame keeps the older parked rows it could not carry, after its own', async () => {
  const { mergeList } = await load();
  const f = frame([{ id: 'r', n: 1, at: held().resident[0].at }], [row('p5', 50, 2), row('p4', 40, 3)], 5);
  assert.deepEqual(ids(mergeList(held(), f)), ['r', 'p5', 'p4', 'p3', 'p2', 'p1']);
});

test('a row missing from the frame inside its window is gone, not kept', async () => {
  const { mergeList } = await load();
  // p4 was hidden: the frame's two most recent are now p5 and p3.
  const f = frame([], [row('p5', 50, 1), row('p3', 30, 2)], 4);
  const got = mergeList(held(), f);
  assert.deepEqual(ids(got), ['p5', 'p3', 'p2', 'p1']);
});

test('older rows go after the frame even when its numbers shifted past theirs', async () => {
  const { mergeList } = await load();
  // Three new sessions started: the frame's numbers run past the old rows' stale ones.
  const f = frame([{ id: 'a', n: 1 }, { id: 'b', n: 2 }, { id: 'c', n: 3 }, { id: 'r', n: 4 }],
    [row('p5', 50, 5), row('p4', 40, 6)], 5);
  const got = mergeList(held(), f);
  assert.deepEqual(ids(got), ['a', 'b', 'c', 'r', 'p5', 'p4', 'p3', 'p2', 'p1']);
  assert.deepEqual(got.evicted.slice(2).map((r) => r.n), [7, 8, 9]);
});

test('a resumed conversation is not listed twice', async () => {
  const { mergeList } = await load();
  const h = held();
  h.evicted[4].claude_session_id = 'conv1';
  const f = frame([{ id: 'r2', n: 1, claude_session_id: 'conv1', status: 'resident' }], [row('p5', 50, 2), row('p4', 40, 3)], 4);
  assert.deepEqual(ids(mergeList(h, f)), ['r2', 'p5', 'p4', 'p3', 'p2']);
});

test('an incident he answered is held by the window of his own sessions, not the incident runs\'', async () => {
  const { mergeList } = await load();
  const h = held();
  h.evicted[3] = row('p2', 20, 5, { incident: true, mine: true });
  h.evicted.push(row('i1', 5, 7, { incident: true }));
  // His window ends at p4; the incident runs' window ends at a much older one.
  const f = frame([], [row('p5', 50, 1), row('p4', 40, 2), row('i2', 8, 3, { incident: true })], 6);
  assert.deepEqual(ids(mergeList(h, f)), ['p5', 'p4', 'i2', 'p3', 'p2', 'p1', 'i1']);
});

test('a pin outside the window does not move the cutoff', async () => {
  const { mergeList } = await load();
  const f = frame([], [row('p5', 50, 1), row('p4', 40, 2), row('p1', 10, 3, { pinned: true })], 5);
  assert.deepEqual(ids(mergeList(held(), f)), ['p5', 'p4', 'p1', 'p3', 'p2']);
});

test('a payload that lists every parked session replaces the held list', async () => {
  const { mergeList } = await load();
  const f = frame([], [row('p5', 50, 1)], 1);
  assert.deepEqual(ids(mergeList(held(), f)), ['p5']);
});

test('the same frame applied twice gives the same list', async () => {
  const { mergeList } = await load();
  const f = frame([], [row('p5', 50, 1), row('p4', 40, 2)], 5);
  const once = mergeList(held(), f);
  assert.deepEqual(mergeList(once, f), once);
});
