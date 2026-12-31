'use strict';
// lib/phonealarms.js: which alarms iOS may hold on the phone, and that the phone is asked until it holds them;
// and lib/alarmlog.js whatRang, what counts as an alarm having sounded.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPhoneAlarms } = require('../lib/phonealarms');
const { whatRang } = require('../lib/alarmlog');

const NOW = '2026-12-31T14:00:00';
const alarm = (id, due, x = {}) => ({ id, text: 'wake', due, scheduled_at: due, alarm: true, timer: false, ...x });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Until `ok`, then long enough for one more try to have shown. */
async function settled(ok) { for (let i = 0; i < 400 && !ok(); i++) await sleep(5); await sleep(80); }
async function errorsOf(run) {
  const errors = [], real = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try { await run(); } finally { console.error = real; }
  return errors;
}

// `phone(pushes)` is the phone's last alarm-held line after that many wakes, or null for none.
function world({ rows = [], surf = [], phone = () => null, surfFails = false }) {
  const pushes = [];
  let asked = 0;
  const it = createPhoneAlarms({
    configured: () => true, nowLocal: () => NOW, askAgainMs: [5, 5], settleMs: 1,
    devices: { list: async () => [{ token: 'aaaaaaaa' }], sendTo: async (d, m) => { pushes.push(m); return d.map(() => ({ ok: true })); } },
    sb: async (q) => {
      if (q.startsWith('surf_alarms')) { if (surfFails) throw new Error('503'); return surf; }
      if (q.startsWith('list_items')) return rows;
      asked++;
      const p = phone(pushes.length);
      return p ? [{ data: p }] : [];
    },
  });
  return { it, pushes, asked: () => asked };
}

test('an ordinary alarm goes on the phone; a timer, a plain item and a surf alarm the hub may still move do not', async () => {
  const rows = [alarm('a', '2026-12-31T15:00'), alarm('t', '2026-12-31T15:00', { timer: true }), alarm('p', '2026-12-31T15:00', { alarm: false }),
    alarm('s', '2027-01-01T06:00', { text: 'Surf, Mayport Poles' }), alarm('snoozed', '2026-12-31T14:05', { text: 'Surf, Mayport Poles' })];
  const surf = [{ state: { item: { id: 's', at: '2027-01-01T06:00' } } }, { state: { item: { id: 'snoozed', at: '2026-12-31T13:56' } } }];
  assert.deepEqual([...await world({ surf }).it.holdable(rows)], ['a', 'snoozed']);
  const errors = await errorsOf(async () => assert.deepEqual([...await world({ surfFails: true }).it.holdable(rows)], ['a']));
  assert.equal(errors.length, 1, 'the failed read is reported');
});

test('a new alarm wakes the phone, and it is asked again until it holds it', async () => {
  const w = world({ rows: [alarm('a', '2026-12-31T15:00')], phone: (n) => ({ state: 'authorized', held: n < 2 ? [] : ['a:2026-12-31T15:00'] }) });
  const errors = await errorsOf(async () => { w.it.changed(); w.it.changed(); await settled(() => w.pushes.length >= 2); });
  assert.deepEqual(w.pushes, [{ payload: { alarms: 1 } }, { payload: { alarms: 1 } }]);
  assert.deepEqual(errors, []);
});

test('an alarm taken off wakes the phone that still holds it; one already right, or one past, does not', async () => {
  const gone = world({ phone: (n) => ({ state: 'authorized', held: n ? [] : ['a:2026-12-31T15:00'] }) });
  gone.it.changed(); await settled(() => gone.pushes.length);
  assert.equal(gone.pushes.length, 1);
  const right = world({ rows: [alarm('a', '2026-12-31T15:00'), alarm('old', '2026-12-31T13:00')], phone: () => ({ state: 'authorized', held: ['a:2026-12-31T15:00'] }) });
  right.it.changed(); await settled(() => right.asked());
  assert.equal(right.pushes.length, 0);
});

test('a phone that never takes it is reported once; one in Guided Access, or an app from before this, is not', async () => {
  const rows = [alarm('a', '2026-12-31T15:00')];
  const run = async (phone) => { const w = world({ rows, phone }); return { errors: await errorsOf(async () => { w.it.changed(); await settled(() => w.asked() >= 3); }), pushes: w.pushes.length }; };
  const denied = await run(() => ({ state: 'denied', held: [] }));
  assert.equal(denied.errors.length, 1);
  assert.match(denied.errors[0], /does not hold the alarms it should.*"state":"denied"/);
  assert.equal(denied.pushes, 2);
  assert.deepEqual(await run(() => ({ state: 'guided', held: [] })), { errors: [], pushes: 0 });
  assert.deepEqual((await run(() => null)).errors, []);
});

test('only what really sounded counts as an alarm having rung', () => {
  const it = { id: 'a', when: '2026-12-31T15:00' };
  const row = (source, ev, detail = {}) => ({ source, ev, detail });
  assert.deepEqual(whatRang(it, {}), []);
  // The page behind another app, the wall's silent browser, and a TV player that keeps dying.
  assert.deepEqual(whatRang(it, { log: [row('phone@iphone', 'ring'), row('tv@pi', 'sound', { ok: true }), row('tv', 'state', { player: true }), row('tv', 'player-died', { rc: 251 })] }), []);
  assert.deepEqual(whatRang(it, { log: [row('tv', 'state', { player: true }), row('phone@iphone', 'sound', { ok: true })] }), ['tv', 'phone@iphone']);
  assert.deepEqual(whatRang(it, { held: { data: { held: ['a:2026-12-31T15:00'] } }, watch: [{ data: { id: 'a' } }] }), ['iphone', 'watch']);
  assert.deepEqual(whatRang(it, { held: { data: { held: ['a:2026-12-31T14:00'] } }, watch: [{ data: { id: 'b' } }] }), [], 'another moment, another alarm');
});
