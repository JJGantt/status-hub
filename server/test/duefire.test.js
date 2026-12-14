'use strict';
// lib/jobs.js dueTick: a dated item that has come due is pushed exactly once, even when several of its
// triggers (the due-moment timer, a list_items change, the minute interval) start a tick at the same moment.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createJobs } = require('../lib/jobs');

const tick = () => new Promise((r) => setImmediate(r));

function world({ items }) {
  const ledger = new Set();
  const pushes = [];
  let reads = 0;
  const jobs = createJobs({
    etNowString: () => '2026-12-14T16:17:12',
    apns: { configured: () => true },
    itemTitle: (i) => i.title || i.text,
    alarmLog: () => {}, ringerReport: () => ({}), syncBadge: async () => {},
    dirtyRows: () => {}, pushLists: () => {}, broadcast: () => {},
    sbWrite: async () => {},
    sb: async (path) => {
      await tick();
      if (path.startsWith('list_items?')) { reads++; return items; }
      if (path.startsWith('lists?')) return [];
      const m = /^notifications\?dedupe_key=eq\.([^&]+)/.exec(path);
      assert.ok(m, `unexpected read ${path}`);
      return ledger.has(decodeURIComponent(m[1])) ? [{ id: 1 }] : [];
    },
    pushAll: async (kind, title, body, key) => {
      await tick();
      pushes.push(key);
      ledger.add(key);
      return { ok: true };
    },
  });
  return { jobs, pushes, reads: () => reads };
}

const due = { id: 'a6', list_name: 'Alarms', text: 'Timer', due: '2026-12-14T16:17:11', priority: 0, timer: false };

test('a due item is pushed once under its occurrence key', async () => {
  const w = world({ items: [due] });
  await w.jobs.dueTick();
  assert.deepEqual(w.pushes, ['reminder:a6:2026-12-14T16:17:11']);
});

test('ticks started together push a due item once', async () => {
  const w = world({ items: [due] });
  await Promise.all([w.jobs.dueTick(), w.jobs.dueTick(), w.jobs.dueTick()]);
  assert.deepEqual(w.pushes, ['reminder:a6:2026-12-14T16:17:11']);
});

test('a tick asked for mid-run runs once more after it, not alongside it', async () => {
  const w = world({ items: [due] });
  const first = w.jobs.dueTick();
  await tick();
  w.jobs.dirtyDue();               // a list change mid-run: the rerun must read again
  await w.jobs.dueTick();
  await first;
  assert.equal(w.reads(), 2);
  assert.equal(w.pushes.length, 1);
});
