'use strict';
// lib/surfalarm.js's `item` output: what the hub may still do to an alarm item once its moment has come.
// A wrong answer re-rings a snoozed alarm at once, or deletes it before it rings again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSurfAlarms } = require('../lib/surfalarm');

// One engaged alarm for `day`, holding item `it1`, with no forecast at all: the decision is then
// "no alarm", which on an untouched item means delete it.
function harness({ itemDue, stateAt, now }) {
  const writes = [];
  const sb = async (q) => {
    if (q.startsWith('surf_alarms')) {
      return [{ day: '2026-11-05', engaged: true, outputs: ['item'], rules: [{ hours: [], wake: '07:00' }],
                state: { item: { id: 'it1', ...(stateAt ? { at: stateAt } : {}) } }, decided: null }];
    }
    if (q.startsWith('surf_snapshots')) return [];
    if (q.startsWith('list_items')) return [{ id: 'it1', due: itemDue, deleted: false, completed_at: null }];
    return [];
  };
  const sbWrite = async (path, method, body) => { writes.push({ path, method, body }); };
  const alarms = createSurfAlarms({ sb, sbWrite, uuid: () => 'new', nowLocal: () => now,
                                    today: () => '2026-11-05', tz: () => 'America/New_York', log: () => {} });
  return { alarms, itemWrites: () => writes.filter((w) => w.path.startsWith('list_items')) };
}

test('an alarm not yet due follows the decision', async () => {
  const h = harness({ itemDue: '2026-11-05T07:00', stateAt: '2026-11-05T07:00', now: '2026-11-05T05:00:00' });
  await h.alarms.tick('test');
  assert.deepEqual(h.itemWrites().map((w) => w.body.deleted), [true]);
});

test('an alarm that is ringing is left alone', async () => {
  const h = harness({ itemDue: '2026-11-05T07:00', stateAt: '2026-11-05T07:00', now: '2026-11-05T07:02:00' });
  await h.alarms.tick('test');
  assert.deepEqual(h.itemWrites(), []);
});

test('a snoozed alarm is left alone, though its due is in the future again', async () => {
  const h = harness({ itemDue: '2026-11-05T07:11', stateAt: '2026-11-05T07:00', now: '2026-11-05T07:04:00' });
  await h.alarms.tick('test');
  assert.deepEqual(h.itemWrites(), []);
});

// The same alarm, with a forecast in hand: `rows` are that snapshot's hours.
function withForecast({ rows, fail }) {
  const writes = [], errors = [];
  const sb = async (q) => {
    if (q.startsWith('surf_alarms')) {
      if (fail) throw new Error('surf_alarms read 503');
      return [{ day: '2026-11-05', engaged: true, outputs: ['item'], rules: [{ hours: [7, 8], wake: '06:00' }],
                state: { item: { id: 'it1', at: '2026-11-05T06:00' } }, decided: null }];
    }
    if (q.startsWith('surf_snapshots')) return [{ captured_at: '2026-11-04T22:00:00Z', rows }];
    if (q.startsWith('list_items')) return [{ id: 'it1', due: '2026-11-05T06:00', deleted: false, completed_at: null }];
    return [];
  };
  const sbWrite = async (path, method, body) => { writes.push({ path, method, body }); };
  const alarms = createSurfAlarms({ sb, sbWrite, uuid: () => 'new', nowLocal: () => '2026-11-05T01:00:00',
                                    today: () => '2026-11-05', tz: () => 'America/New_York', log: () => {},
                                    error: (m) => errors.push(m) });
  return { alarms, writes, errors };
}

test('a forecast with no hours for the alarm\'s day leaves the alarm as it was, and says so', async () => {
  const h = withForecast({ rows: [{ ts: Date.parse('2026-11-06T17:00:00Z') / 1000, rating: 'FAIR' }] });
  await h.alarms.tick('test');
  assert.deepEqual(h.writes, []);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /2026-11-05.*no hours for that day/);
});

test('a decision that cannot be made is reported as an error', async () => {
  const h = withForecast({ rows: [], fail: true });
  await h.alarms.tick('test');
  assert.deepEqual(h.writes, []);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /could not decide \(test\): surf_alarms read 503/);
});

test('an item whose record was never saved is taken up again, not given a twin', async () => {
  const items = [], record = { state: {}, fail: true };
  const sb = async (q) => {
    if (q.startsWith('surf_alarms')) return [{ day: '2026-11-05', engaged: true, outputs: ['item'], rules: [{ hours: [], wake: '07:00' }], state: record.state, decided: null }];
    if (q.startsWith('surf_snapshots')) return [{ captured_at: '2026-11-04T22:00:00Z', rows: [{ ts: Date.parse('2026-11-05T12:00:00Z') / 1000, rating: 'FAIR' }] }];
    return items;
  };
  const sbWrite = async (path, method, body) => {
    if (path === 'list_items') items.push(body);
    if (path.startsWith('surf_alarms')) { if (record.fail) throw new Error('surf_alarms write 503'); record.state = body.state; }
  };
  let n = 0;
  const alarms = createSurfAlarms({ sb, sbWrite, uuid: () => `new${++n}`, nowLocal: () => '2026-11-05T01:00:00',
                                    today: () => '2026-11-05', tz: () => 'America/New_York', log: () => {}, error: () => {} });
  await alarms.tick('test');
  record.fail = false;
  await alarms.tick('test');
  assert.deepEqual(items.map((i) => i.id), ['new1']);
  assert.equal(record.state.item.id, 'new1');
});

test('set again on a morning whose alarm was already stopped, it makes a new alarm', async () => {
  const items = [{ id: 'old', due: '2026-11-05T06:00', deleted: false, completed_at: '2026-11-05T06:01' }];
  const sb = async (q) => {
    if (q.startsWith('surf_alarms')) return [{ day: '2026-11-05', engaged: true, outputs: ['item'], rules: [{ hours: [], wake: '07:30' }], state: {}, decided: null }];
    if (q.startsWith('surf_snapshots')) return [{ captured_at: '2026-11-04T22:00:00Z', rows: [{ ts: Date.parse('2026-11-05T12:00:00Z') / 1000, rating: 'FAIR' }] }];
    return q.includes('completed_at=is.null') ? items.filter((i) => !i.completed_at) : items;
  };
  const alarms = createSurfAlarms({ sb, sbWrite: async (path, method, body) => { if (path === 'list_items') items.push(body); }, uuid: () => 'fresh',
    nowLocal: () => '2026-11-05T06:05:00', today: () => '2026-11-05', tz: () => 'America/New_York', log: () => {}, error: () => {} });
  await alarms.tick('test');
  assert.deepEqual(items.map((i) => [i.id, i.due]), [['old', '2026-11-05T06:00'], ['fresh', '2026-11-05T07:30']]);
});
