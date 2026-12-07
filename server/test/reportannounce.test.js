'use strict';
// lib/jobs.js reportTick: a published report is announced on the phone exactly once, even when two ticks
// (the reports INSERT event and the backstop) run at the same moment, and a failed claim sends nothing.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createJobs } = require('../lib/jobs');

const realFetch = global.fetch;
const realError = console.error;
afterEach(() => { global.fetch = realFetch; console.error = realError; });

function world({ reports, claimFails = false }) {
  const rows = reports.map((r) => ({ notified: false, ...r }));
  const pushes = [];
  const errors = [];
  console.error = (...a) => errors.push(a.join(' '));
  global.fetch = async (url, init) => {
    const m = /\/rest\/v1\/reports\?id=eq\.([^&]+)&notified=eq\.false$/.exec(url);
    assert.ok(m, `unexpected fetch ${url}`);
    assert.equal(init.method, 'PATCH');
    assert.equal(init.headers.Prefer, 'return=representation');
    await new Promise((r) => setImmediate(r));
    if (claimFails) return { ok: false, status: 503, text: async () => 'down' };
    const row = rows.find((x) => x.id === decodeURIComponent(m[1]) && !x.notified);
    if (row) row.notified = true;
    return { ok: true, json: async () => (row ? [row] : []) };
  };
  const jobs = createJobs({
    SUPABASE_KEY: 'k', SUPABASE_URL: 'https://sb.example',
    sb: async (path) => {
      assert.match(path, /^reports\?notified=eq\.false/);
      await new Promise((r) => setImmediate(r));
      return rows.filter((r) => !r.notified).map(({ id, title, summary }) => ({ id, title, summary }));
    },
    pushAll: async (...args) => { pushes.push(args); return { ok: true }; },
  });
  return { jobs, rows, pushes, errors };
}

test('a report is announced once, with its id in the payload and its own dedupe key', async () => {
  const w = world({ reports: [{ id: 'r1', title: 'Fix', summary: 'Did it.' }] });
  await w.jobs.reportTick();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.pushes.length, 1);
  const [kind, title, body, key, extra] = w.pushes[0];
  assert.deepEqual([kind, title, body, key], ['report', 'Fix', 'Did it.', 'report:r1']);
  assert.deepEqual(extra.payload, { report_id: 'r1', url: '/report/r1' });
  assert.equal(w.rows[0].notified, true);
});

test('two ticks at once announce the report once', async () => {
  const w = world({ reports: [{ id: 'r1', title: 'Fix', summary: '' }] });
  await Promise.all([w.jobs.reportTick(), w.jobs.reportTick()]);
  await new Promise((r) => setImmediate(r));
  assert.equal(w.pushes.length, 1);
  assert.equal(w.pushes[0][2], 'Tap to read the write-up.');
});

test('a failed claim sends nothing, reports the failure and leaves the row for the next tick', async () => {
  const w = world({ reports: [{ id: 'r1', title: 'Fix' }], claimFails: true });
  await w.jobs.reportTick();
  assert.equal(w.pushes.length, 0);
  assert.equal(w.rows[0].notified, false);
  assert.ok(w.errors.some((e) => e.includes('[reports] claiming r1 failed')));
});
