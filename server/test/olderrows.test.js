'use strict';
// lib/olderrows.js: the unread answers /api/voice-messages puts ahead of the current context, each after
// the words that asked for it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { olderRows } = require('../lib/olderrows');

const row = (id, role, rid, at) => ({ id, role, request_id: rid, created_at: `2026-11-29T${at}+00:00` });

test('each unread answer follows its words, the answers in time order', () => {
  // Written in one transaction: the same millisecond, 0.4 us apart.
  const w1 = row('w1', 'user', 'r1', '17:27:48.270422'), a1 = row('a1', 'assistant', 'r1', '17:27:48.270839');
  const w2 = row('w2', 'user', 'r2', '09:00:00.100000'), a2 = row('a2', 'assistant', 'r2', '09:00:05.000000');
  assert.deepEqual(olderRows([a1, a2], [w1, w2]).map((r) => r.id), ['w2', 'a2', 'w1', 'a1']);
  assert.deepEqual(olderRows([a2, a1], [w2, w1]).map((r) => r.id), ['w2', 'a2', 'w1', 'a1']);
});

test('an answer whose words are missing or already shown stands alone', () => {
  const a1 = row('a1', 'assistant', 'r1', '10:00:00.000000'), a2 = row('a2', 'assistant', null, '11:00:00.000000');
  assert.deepEqual(olderRows([a2, a1], []).map((r) => r.id), ['a1', 'a2']);
});
