'use strict';
// lib/pushretry.js: a push that reaches no device is tried again while it is still wanted; a permanent
// answer is not retried; only the last failure is an error.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pushRetried, delivered } = require('../lib/pushretry');

function capture() {
  const logs = { error: [], warn: [] };
  const orig = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...a) => logs.error.push(a.join(' '));
  console.warn = (...a) => logs.warn.push(a.join(' '));
  console.log = () => {};
  return { logs, restore: () => Object.assign(console, orig) };
}
const pusher = (answers) => {
  const calls = [];
  const push = async (...a) => { calls.push(a); return answers[Math.min(calls.length - 1, answers.length - 1)]; };
  return { push, calls };
};
const ARGS = ['handoff', 'Session', 'Sign in', 'handoff-1', { payload: {} }];

test('a push that reached no device is retried, quietly, until it lands', async () => {
  const { logs, restore } = capture();
  const { push, calls } = pusher([{ ok: false, detail: 'abc=503' }, { ok: true }]);
  try { await pushRetried(push, '[t]', ARGS, { delays: [1, 1] }); } finally { restore(); }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(0, 5), ARGS);
  assert.deepEqual(calls[0][5], { quiet: true });
  assert.equal(logs.warn.length, 1);
  assert.deepEqual(logs.error, []);
});

test('only the last failure is an error', async () => {
  const { logs, restore } = capture();
  const { push, calls } = pusher([{ ok: false, detail: 'abc=410(BadDeviceToken)' }]);
  try { await pushRetried(push, '[t]', ARGS, { delays: [1, 1] }); } finally { restore(); }
  assert.equal(calls.length, 3);
  assert.equal(logs.warn.length, 2);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /reached no device: abc=410/);
});

test('a permanent answer is not retried, and is an error', async () => {
  const { logs, restore } = capture();
  const { push, calls } = pusher([{ ok: false, detail: 'no device tokens' }]);
  try { await pushRetried(push, '[t]', ARGS, { delays: [1, 1] }); } finally { restore(); }
  assert.equal(calls.length, 1);
  assert.match(logs.error[0], /not sent: no device tokens/);
});

test('a retry is dropped once the push is no longer wanted', async () => {
  const { logs, restore } = capture();
  const { push, calls } = pusher([{ ok: false, detail: 'abc=503' }]);
  try { await pushRetried(push, '[t]', ARGS, { delays: [1, 1], still: async () => false }); } finally { restore(); }
  assert.equal(calls.length, 1);
  assert.deepEqual(logs.error, []);
});

test('delivered passes a delivered push through and throws for a transient failure', () => {
  assert.deepEqual(delivered('[t]', { ok: true, detail: 'x' }), { ok: true, detail: 'x' });
  assert.throws(() => delivered('[t]', { ok: false, detail: 'device token read failed' }), /reached no device/);
});
