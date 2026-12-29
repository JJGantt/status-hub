'use strict';
// lib/jobs.js dueTick: a dated item that has come due is pushed exactly once, even when several of its
// triggers (the due-moment timer, a list_items change, the minute interval) start a tick at the same moment.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createJobs } = require('../lib/jobs');

const tick = () => new Promise((r) => setImmediate(r));

function world({ items, now = () => '2026-12-14T16:17:12', slow = tick, failLedger = false, pushed = [] }) {
  const ledger = new Set(pushed), log = [];
  let ledgerReads = 0;
  const pushes = [];
  let reads = 0;
  const jobs = createJobs({
    etNowString: now,
    apns: { configured: () => true },
    itemTitle: (i) => i.title || i.text,
    alarmLog: () => {}, ringerReport: () => ({}), syncBadge: async () => {},
    dirtyRows: () => {}, pushLists: (f) => log.push(['quiet', f.quiet]), broadcast: () => {},
    sbWrite: async (path, method, body) => { log.push(['write', path, Object.keys(body)]); },
    sb: async (path) => {
      await tick();
      if (path.startsWith('list_items?')) { reads++; return items; }
      if (path.startsWith('lists?')) return [];
      const m = /^notifications\?dedupe_key=in\.\(([^&]+)\)&/.exec(path);
      assert.ok(m, `unexpected read ${path}`);
      assert.ok(path.length < 6000, `a ${path.length}-character request`);
      ledgerReads++; log.push(['ledger']);
      await slow();
      if (failLedger) throw new Error('503');
      return decodeURIComponent(m[1]).split(',').map((k) => k.slice(1, -1)).filter((k) => ledger.has(k)).map((k) => ({ dedupe_key: k }));
    },
    pushAll: async (kind, title, body, key) => {
      await tick();
      pushes.push(key);
      ledger.add(key);
      return { ok: true };
    },
  });
  return { jobs, pushes, log, reads: () => reads, ledgerReads: () => ledgerReads };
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

test('overdue items share their ledger reads, and only the one not yet pushed is', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...due, id: `old${i}`, due: '2026-12-01T09:00:00' }));
  const w = world({ items: [...items, due], pushed: items.map((i) => `reminder:${i.id}:${i.due}`) });
  await w.jobs.dueTick();
  assert.deepEqual(w.pushes, ['reminder:a6:2026-12-14T16:17:11']);
  assert.ok(w.ledgerReads() <= 3, `${w.ledgerReads()} reads`);
});

test('an unreadable ledger pushes nothing, and the next tick tries again', async () => {
  const w = world({ items: [due], failLedger: true });
  const error = console.error; console.error = () => {};
  try { await w.jobs.dueTick(); await w.jobs.dueTick(); } finally { console.error = error; }
  assert.deepEqual(w.pushes, []);
  assert.equal(w.reads(), 2);
});

const timer = { ...due, id: 't1', alarm: true, timer: true };

test('a timer rings its ten seconds, then ends before the tick waits on anything else', async () => {
  let now = '2026-12-14T16:17:20';
  const w = world({ items: [timer], now: () => now });
  await w.jobs.dueTick();
  assert.equal(w.log.some(([k]) => k === 'quiet'), false, 'ended early');
  now = '2026-12-14T16:17:21';
  w.log.length = 0;
  w.jobs.dirtyDue();
  await w.jobs.dueTick();
  assert.deepEqual(w.log.map(([k]) => k), ['write', 'quiet', 'ledger']);
  assert.equal(w.log[1][1], 't1');
});

test('a timer ended late is reported, one ended on time is not', async () => {
  for (const [at, reports] of [['2026-12-14T16:17:22', 0], ['2026-12-14T16:17:35', 1]]) {
    const said = [], error = console.error;
    console.error = (m) => said.push(m);
    try { await world({ items: [timer], now: () => at }).jobs.dueTick(); } finally { console.error = error; }
    assert.equal(said.filter((m) => /longer than it should/.test(m)).length, reports, at);
  }
});
