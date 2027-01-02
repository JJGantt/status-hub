'use strict';
// POST /api/lobby/approaches: which approaches start a race, and that one race sends one message, the email.
// Never the live responder: the reporter reads these before ~/.config/ops/env (as test/harness.js sets them).
const os = require('node:os');
const path = require('node:path');
Object.assign(process.env, { OPS_TOKEN: '', OPS_URLS: 'http://127.0.0.1:9',
  OPS_SPOOL: path.join(os.tmpdir(), `lobby-route-test-${process.pid}.jsonl`) });
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { createRowSigner } = require('../lib/rowsign');
const gmail = require('../lib/gmail');

const DB = 'http://db.invalid';
const ago = (s) => new Date(Date.now() - s * 1e3).toISOString();
const realFetch = globalThis.fetch;

/** The hub's lobby routes over a fake database: `rides`, `opens`, and the races and rows written. */
async function hub({ rides = [], opens = [] }) {
  const db = { lobby_races: [], lobby_approaches: [], lobby_events: [] };
  const mails = [];
  mock.method(gmail, 'configured', () => true);
  mock.method(gmail, 'api', async (p) => { mails.push(p); return {}; });
  mock.method(globalThis, 'fetch', async (url, o) => {
    if (!String(url).startsWith(DB)) return realFetch(url, o);
    const table = String(url).split('/').pop();
    const row = { id: `${table}-${db[table].length + 1}`, created_at: new Date().toISOString(), nonce: 'abcdefgh1234', ...JSON.parse(o.body) };
    db[table].push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  });
  const sb = async (q) => {
    const table = q.split('?')[0];
    if (table === 'elevator_rides') return rides;
    if (table === 'door_events') return opens.map((at) => ({ at }));
    if (table === 'app_settings') return [{ value: q.includes('lobby_icloud_email') ? 'someone@example.com' : '' }];
    return db[table] || [];
  };
  const app = express(), gated = express.Router(), pub = express.Router();
  app.use(pub); app.use(gated);
  require('../routes/lobby')({ SUPABASE_KEY: 'k', SUPABASE_URL: DB, gated, pub, sb,
    signedSettings: { read: async () => JSON.stringify({ lobby: true }) },
    rowSigner: createRowSigner(crypto.randomBytes(32).toString('base64url')) });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  return { db, mails, get: async (p) => (await realFetch(url + p)).json(),
    approach: async (b) => (await realFetch(`${url}/api/lobby/approaches`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: ago(0), door: 'main', distance_m: 5, speed_mps: 1.2, eta_s: 4, lead_s: 10, ...b }) })).json(),
    close: async () => { mock.restoreAll(); srv.closeAllConnections(); await new Promise((r) => srv.close(r)); } };
}
mock.timers.enable({ apis: ['setTimeout'] });   // the 90 s no-report check must not hold the process

test('the phone is told each door\'s own lead time, and one for a build that reads only that', async () => {
  const h = await hub({});
  const s = await h.get('/api/lobby/approach');
  assert.ok(s.leads.main < s.leads.north);
  assert.equal(typeof s.lead_s, 'number');
  await h.close();
});

test('coming back starts one race with one email, and the steps moments later start no second one', async () => {
  const h = await hub({ rides: [{ started_at: ago(3600), outcome: 'down' }] });
  assert.equal((await h.approach({})).live, true);
  assert.equal((await h.approach({ trigger: 'steps' })).live, false);
  assert.equal(h.db.lobby_races.length, 1);
  assert.equal(h.mails.length, 1);
  assert.match(h.db.lobby_approaches[1].error, /a race for main started/);
  await h.close();
});

test('two approaches to one door in the same moment start one race', async () => {
  const h = await hub({ rides: [{ started_at: ago(3600), outcome: 'down' }] });
  const live = (await Promise.all([h.approach({ trigger: 'car' }), h.approach({ trigger: 'steps' })])).map((a) => a.live);
  assert.deepEqual(live.sort(), [false, true]);
  assert.equal(h.mails.length, 1);
  await h.close();
});

test('a run out to the car and back opens the door on the walk up, minutes after he left', async () => {
  const h = await hub({ rides: [{ started_at: ago(2700), outcome: 'unlocked' }], opens: [ago(140)] });
  const last_ride = { at: ago(60), outcome: 'down' };
  assert.equal((await h.approach({ last_ride, returning: false })).live, false);
  assert.equal((await h.approach({ last_ride, returning: true, trigger: 'car', eta_s: 0, speed_mps: 0 })).live, true);
  assert.equal(h.mails.length, 1);
  await h.close();
});

test('a quick trip out and back is raced by the climb, on the ride down only the phone knows of yet', async () => {
  const h = await hub({ rides: [{ started_at: ago(2700), outcome: 'unlocked' }], opens: [ago(140)] });
  const last_ride = { at: ago(60), outcome: 'down' };
  assert.equal((await h.approach({ last_ride })).live, false);   // GPS: he may still be walking out
  assert.equal((await h.approach({ trigger: 'steps' })).live, false);   // no ride down known
  assert.equal((await h.approach({ trigger: 'steps', last_ride })).live, true);
  assert.equal(h.db.lobby_races.length, 1);
  await h.close();
});

test('a race the phone never reports is an error that names its door and the race before it', async () => {
  const report = mock.method(require('../lib/report'), 'report', () => {});
  const h = await hub({ rides: [{ started_at: ago(3600), outcome: 'down' }] });
  await h.approach({});
  mock.timers.tick(90e3);
  for (let i = 0; i < 200 && !report.mock.calls.length; i++) await new Promise((r) => setImmediate(r));
  const [msg, opts] = report.mock.calls.at(-1).arguments;
  assert.match(msg, /no phone report came back/);
  assert.equal(opts.service, 'status-hub:lobby');
  assert.equal(opts.context.door, 'main');
  assert.equal(opts.context.earlier, null);
  assert.equal(opts.context.phone.uploads, 0);   // the phone's own state goes with it: nothing came from it here
  assert.equal(opts.context.phone.error, undefined);
  await h.close();
});
