'use strict';
// Front-door commands, Bluetooth first (lib/doorcmd.js): a listener's claim decides the path, and every
// way the Bluetooth path can fail ends in the cloud, reported.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDoorCommands, listenerReady } = require('../lib/doorcmd');

function harness({ claimer = null, result = { ok: true, ms: 900 }, cloudWins = true, deaf = false, together = false, up = true } = {}) {
  const rows = new Map();
  const reports = [];
  const handledFlags = [];
  let cloudCalls = 0;
  let dc;
  const api = {
    insert: async (want, reason) => {
      const row = { id: rows.size + 1, want, reason, claimed_by: null, done_at: null };
      rows.set(row.id, row);
      if (claimer && together) setTimeout(() => {
        // Claim and done delivered back to back, before run() is waiting for the done.
        row.claimed_by = claimer;
        dc.changed({ ...row });
        Object.assign(row, { done_at: 'now', ...result });
        dc.changed({ ...row });
      }, 10);
      else if (claimer) setTimeout(() => {
        row.claimed_by = claimer;
        if (!deaf) dc.changed({ ...row });
        setTimeout(() => {
          if (result) Object.assign(row, { done_at: 'now', ...result });
          if (result && !deaf) dc.changed({ ...row });
        }, 20);
      }, 10);
      return row;
    },
    claimAsCloud: async (id) => { const r = rows.get(id); if (r.claimed_by || !cloudWins) return false; r.claimed_by = 'cloud'; return true; },
    read: async (id) => ({ ...rows.get(id) }),
    cloud: async (want) => { cloudCalls++; return { body: { lockState: want } }; },
    finish: async (id, patch) => Object.assign(rows.get(id), patch),
    report: (m, { handled }) => { reports.push(m); handledFlags.push(handled); },
    listenersUp: async () => up,
    claimMs: 50, doneMs: 80,
  };
  dc = createDoorCommands(api);
  return { dc, reports, handledFlags, cloud: () => cloudCalls };
}

test('a listener that claims and succeeds does it over Bluetooth, with no cloud call and no report', async () => {
  const h = harness({ claimer: 'mac' });
  const r = await h.dc.run('unlocked', 'test');
  assert.equal(r.via, 'bluetooth');
  assert.equal(r.by, 'mac');
  assert.equal(h.cloud(), 0);
  assert.equal(h.reports.length, 0);
});

test('no claim in time: the cloud does it, and it is reported', async () => {
  const h = harness();
  const r = await h.dc.run('locked', 'test');
  assert.equal(r.via, 'cloud');
  assert.equal(h.cloud(), 1);
  assert.match(h.reports[0], /no door listener claimed it/);
  assert.deepEqual(h.handledFlags, [false]);
});

test('a Bluetooth failure falls back to the cloud, counted, with the reason on its first line and the steps under it', async () => {
  const h = harness({ claimer: 'pi', result: { ok: false, ms: 3000, error: 'timeout\n+0.0s Connecting\n+0.5s Device unexpectedly disconnected' } });
  const r = await h.dc.run('unlocked', 'test');
  assert.equal(r.via, 'cloud');
  assert.equal(h.reports[0], 'Front door unlock went through the SwitchBot cloud: pi failed over Bluetooth (timeout)\n+0.0s Connecting\n+0.5s Device unexpectedly disconnected');
  assert.deepEqual(h.handledFlags, [true]);
});

test('a claimer that never reports falls back to the cloud', async () => {
  const h = harness({ claimer: 'mac', result: null });
  const r = await h.dc.run('locked', 'test');
  assert.equal(r.via, 'cloud');
  assert.match(h.reports[0], /reported nothing/);
  assert.deepEqual(h.handledFlags, [false]);
});

test('with realtime deaf, the claim and result are read back instead of sending it twice', async () => {
  const h = harness({ claimer: 'mac', deaf: true });
  const r = await h.dc.run('unlocked', 'test');
  assert.equal(r.via, 'bluetooth');
  assert.equal(h.cloud(), 0);
});

test('a claim and a done that arrive back to back still count as done over Bluetooth, with no wait', async () => {
  const h = harness({ claimer: 'mac', together: true, result: { ok: true, ms: 1 } });
  const t0 = Date.now();
  const r = await h.dc.run('locked', 'test');
  assert.equal(r.via, 'bluetooth');
  assert.ok(Date.now() - t0 < 60, 'did not wait for the done timeout');
  assert.equal(h.cloud(), 0);
});

test('with no listener ready the command goes straight to the cloud, with no wait and no report', async () => {
  const h = harness({ claimer: 'mac', up: false });
  const t0 = Date.now();
  const r = await h.dc.run('unlocked', 'test');
  assert.equal(r.via, 'cloud');
  assert.ok(Date.now() - t0 < 40, 'did not wait for a claim');
  assert.equal(h.cloud(), 1);
  assert.deepEqual(h.reports, []);
});

test('a listener is ready only while its machine is live, its beat is fresh and it is near the lock', () => {
  const m = (live, ago_s, info) => ({ live, services: { 'door-listener': { every_s: 120, ago_s, info } } });
  assert.equal(listenerReady({ mac: m(true, 30, null) }), true);
  assert.equal(listenerReady({ mac: m(true, 30) }), true, 'a responder that sends no info');
  assert.equal(listenerReady({ mac: m(true, 30, { out_of_range: true }) }), false, 'the Mac is away from home');
  assert.equal(listenerReady({ mac: m(true, 30, { out_of_range: true }), pi: m(true, 30, null) }), true, 'the Pi is at the door');
  assert.equal(listenerReady({ mac: m(true, 500, null) }), false);
  assert.equal(listenerReady({ mac: m(false, 30, null) }), false);
  assert.equal(listenerReady({ mac: { live: true, services: {} } }), false);
  assert.equal(listenerReady(undefined), false);
});
