'use strict';
// lib/feedcheck.js: a feed the hub asked for that failed, or never ended, is reported; one that was done
// is not, and a done that realtime never delivered is reported as realtime's miss.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFeedCheck } = require('../lib/feedcheck');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
function check(row) {
  const reports = [];
  const reads = [];
  const c = createFeedCheck({ read: async (id) => { reads.push(id); return row; }, report: (m) => reports.push(m), timeoutMs: 20 });
  return { c, reports, reads };
}

test('a feed confirmed done is not reported, and its row is not read again', async () => {
  const { c, reports, reads } = check(null);
  c.watch('f1');
  c.changed({ id: 'f1', status: 'pending', claimed_by: 'pi' });   // a claim does not end it
  c.changed({ id: 'f1', status: 'done' });
  await tick(40);
  assert.deepEqual(reports, []);
  assert.deepEqual(reads, []);
});

test('a feed the collector marks failed is reported with why', async () => {
  const { c, reports } = check(null);
  c.watch('f2');
  c.changed({ id: 'f2', status: 'failed', result: 'feeder offline' });
  await tick(40);
  assert.deepEqual(reports, ['[feeder] feed f2 from the hub failed: feeder offline']);
});

test('a feed still pending at the deadline is reported', async () => {
  const { c, reports, reads } = check({ id: 'f3', status: 'pending' });
  c.watch('f3');
  await tick(40);
  assert.deepEqual(reads, ['f3']);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /f3 from the hub unanswered after 0.02s \(status pending\)/);
});

test('a feed done without realtime saying so is reported as the miss, not as a failed feed', async () => {
  const { c, reports } = check({ id: 'f4', status: 'done' });
  c.watch('f4');
  await tick(40);
  assert.deepEqual(reports, ['[feeder] feed f4 reached done but realtime never delivered its update to the hub']);
});

test("other rows' updates are ignored", async () => {
  const { c, reports } = check({ id: 'f5', status: 'done' });
  c.changed({ id: 'other', status: 'failed' });
  assert.deepEqual(reports, []);
});
