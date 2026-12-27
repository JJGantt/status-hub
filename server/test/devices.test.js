'use strict';
// Pushes to his devices: a token Apple says is gone is dropped, the badge settles on the newest count, and a
// delivered push is never sent twice because its ledger row failed to write.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createDevices } = require('../lib/devices');
const { createBadge } = require('../lib/badge');
const notify = require('../routes/notify');
const weight = require('../lib/weightReminder');

const OK = { ok: true, status: 200, detail: '' };
const no = (status, reason) => ({ ok: false, status, detail: JSON.stringify({ reason }) });

let errors, restore;
beforeEach(() => {
  errors = [];
  const { error, warn, log } = console;
  console.error = (...a) => errors.push(a.join(' ')); console.warn = () => {}; console.log = () => {};
  restore = () => Object.assign(console, { error, warn, log });
});
afterEach(() => restore());

// `answers[token]`: what Apple says to a push to that device.
function world(answers) {
  let rows = Object.keys(answers).map((token) => ({ token, environment: 'production' }));
  const sent = [];
  const apns = { configured: () => true, send: async (token, m) => { sent.push([token, m]); return answers[token]; } };
  const sb = async (p) => { assert.ok(p.startsWith('device_tokens?')); return rows; };
  const sbWrite = async (p, method) => {
    assert.equal(method, 'DELETE');
    assert.match(p, /&last_seen=lt\./, 'a token registered again meanwhile is kept');
    rows = rows.filter((r) => r.token !== /token=eq\.([^&]+)/.exec(p)[1]);
  };
  return { apns, sent, sb, answers, devices: createDevices({ apns, sb, sbWrite }), left: () => rows.map((r) => r.token) };
}

test('a device Apple says is gone is dropped', async () => {
  const w = world({ aaaa: OK, bbbb: no(410, 'Unregistered'), cccc: no(400, 'BadDeviceToken') });
  const r = await w.devices.sendTo(await w.devices.list(), { title: 't' });
  assert.deepEqual(w.left(), ['aaaa']);
  assert.deepEqual(r.map((x) => x.gone), [false, true, true]);
});

test('BadDeviceToken from every device drops none: that is a wrong gateway', async () => {
  const w = world({ aaaa: no(400, 'BadDeviceToken'), bbbb: no(400, 'BadDeviceToken') });
  await w.devices.sendTo(await w.devices.list(), {});
  assert.deepEqual(w.left(), ['aaaa', 'bbbb']);
});

test('any other refusal keeps the device', async () => {
  const w = world({ aaaa: OK, bbbb: no(503, 'ServiceUnavailable'), cccc: no(403, 'InvalidProviderToken') });
  await w.devices.sendTo(await w.devices.list(), {});
  assert.deepEqual(w.left(), ['aaaa', 'bbbb', 'cccc']);
});

test('the badge is sent once per change, and again only to a device that missed it', async () => {
  const w = world({ aaaa: OK, bbbb: no(503, 'ServiceUnavailable') });
  const { syncBadge } = createBadge({ ...w, overdueCount: async () => 3 });
  await syncBadge();
  assert.equal(errors.length, 1);
  w.answers.bbbb = OK;
  await syncBadge();
  await syncBadge();
  assert.deepEqual(w.sent.map(([t, m]) => [t, m.badge]), [['aaaa', 3], ['bbbb', 3], ['bbbb', 3]]);
});

test('overlapping badge syncs end on the newest count', async () => {
  const w = world({ aaaa: OK });
  let n = 1;
  const { syncBadge } = createBadge({ ...w, overdueCount: async () => n });
  const first = syncBadge();
  await new Promise((r) => setImmediate(r));
  n = 2;
  await Promise.all([first, syncBadge()]);
  assert.equal(w.sent.at(-1)[1].badge, 2);
});

function pusher(w, insert) {
  const gated = { post() {} };
  const lists = async (p) => (p.startsWith('list_items?') ? [] : w.sb(p));
  return notify({ devices: w.devices, sb: lists, sbInsert: insert, gated, etNowString: () => '', lateMoment: (d) => d }).pushAll;
}

test('a delivered push whose ledger row failed is recorded later, not sent again', async (t) => {
  const apns = require('../lib/apns');
  t.mock.method(apns, 'configured', () => true);
  const w = world({ aaaa: OK });
  let up = false; const ledger = [];
  const pushAll = pusher(w, async (_, row) => { if (up) ledger.push(row); return up; });
  assert.equal((await pushAll('reminder', 'T', 'b', 'k1')).ok, true);
  up = true;
  assert.equal((await pushAll('reminder', 'T', 'b', 'k1')).ok, true);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(ledger.map((r) => [r.dedupe_key, r.ok]), [['k1', true]]);
});

test('a push that reached nobody is sent again when asked, and never carries the key', async (t) => {
  const apns = require('../lib/apns');
  t.mock.method(apns, 'configured', () => true);
  const w = world({ aaaa: no(503, 'ServiceUnavailable') });
  const ledger = [];
  const pushAll = pusher(w, async (_, row) => { ledger.push(row); return true; });
  await pushAll('reminder', 'T', 'b', 'k1');
  await pushAll('reminder', 'T', 'b', 'k1');
  assert.equal(w.sent.length, 2);
  assert.ok(ledger.every((r) => !r.dedupe_key && !r.ok));
});

test('a push that one device refused and another took is counted, not raised', async (t) => {
  const apns = require('../lib/apns');
  t.mock.method(apns, 'configured', () => true);
  const warn = t.mock.method(console, 'warn', () => {}), error = t.mock.method(console, 'error', () => {});
  const w = world({ aaaa: OK, bbbb: no(503, 'ServiceUnavailable') });
  assert.equal((await pusher(w, async () => true)('reminder', 'T', 'b', 'k1')).ok, true);
  assert.match(warn.mock.calls.map((c) => c.arguments.join(' ')).join(), /not all: bbbb=503/);
  assert.equal(error.mock.callCount(), 0);
});

test('a weigh-in reminder that reached no device is tried again, then settles the day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-14T18:00:00Z') });
  let ok = false; const pushes = [];
  const ctx = { sb: async () => [], supaInsert: async () => true, settingsAll: async () => ({ weight_reminder_time: '00:01' }),
    pushAll: async (...a) => { pushes.push(a[3]); return { ok, detail: 'x' }; } };
  await weight.tick(ctx);
  await weight.tick(ctx);
  assert.equal(pushes.length, 1, 'not hammered');
  t.mock.timers.tick(6 * 60000);
  ok = true;
  await weight.tick(ctx);
  t.mock.timers.tick(6 * 60000);
  await weight.tick(ctx);
  assert.equal(pushes.length, 2);
});
