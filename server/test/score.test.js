'use strict';
// What a completed item is worth on the task band (lib/score.js tasksScore).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tasksScore } = require('../lib/score');

const nowLocal = '2026-12-28T12:00:00';
const row = (x) => ({ due: '2026-12-28T10:00', scheduled_at: '2026-12-28T10:00', completed_at: '2026-12-28T10:00:10', priority: 0, ...x });

test('finishing a task earns; a timer, which the hub ends by itself, earns and owes nothing', () => {
  assert.ok(tasksScore({ events: [row()], nowLocal }).gained_today > 0);
  assert.equal(tasksScore({ events: [row({ timer: true })], nowLocal }).gained_today, 0);
  const open = { due: '2026-12-27T10:00', scheduled_at: '2026-12-27T10:00', priority: 0 };
  assert.ok(tasksScore({ events: [row()], open: [open], nowLocal }).overdue > 0);
  assert.equal(tasksScore({ events: [row()], open: [{ ...open, timer: true }], nowLocal }).overdue, 0);
});

test('an alarm he stopped still counts as a task done', () => {
  assert.ok(tasksScore({ events: [row({ alarm: true })], nowLocal }).gained_today > 0);
});
