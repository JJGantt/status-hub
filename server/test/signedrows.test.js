'use strict';
// Rows only the hub writes carry its signature (lib/rowsign.js, docs/HUB-INTERNALS.md § Signed command rows):
// the row a route writes verifies under the public key of HUB_SIGNING_KEY, for that row's own fields.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./harness');
const { createRowSigner, verifyRowToken } = require('../lib/rowsign');

const PUB = createRowSigner(h.SIGNING_KEY).publicKey;
let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });

test('a screen share the hub records is signed for its id and its offer', async () => {
  const offer = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
  const r = await fetch(`${hub.base}/api/screen`, { method: 'POST',
    headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ offer }) });
  const row = (supa.tables.screen_shares || []).at(-1);
  assert.ok(row, `no screen_shares row (answered ${r.status})`);
  const digest = crypto.createHash('sha256').update(offer).digest('base64url');
  assert.ok(verifyRowToken(PUB, row.token, 'screen_shares', [row.id, digest]));
  assert.equal(verifyRowToken(PUB, row.token, 'screen_shares', [row.id, crypto.createHash('sha256').update('x').digest('base64url')]), false);
});

test('a screen share takes the id the phone chose, signed, and refuses one that is not a uuid', async () => {
  const offer = 'v=0', id = crypto.randomUUID();
  const ask = (b) => fetch(`${hub.base}/api/screen`, { method: 'POST',
    headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await (await ask({ id, offer })).json()).id, id);
  const row = supa.tables.screen_shares.at(-1);
  assert.equal(row.id, id);
  assert.ok(verifyRowToken(PUB, row.token, 'screen_shares', [id, crypto.createHash('sha256').update(offer).digest('base64url')]));
  const n = supa.tables.screen_shares.length;
  assert.equal((await ask({ id: 'x&status=eq.live', offer })).status, 400);
  assert.equal(supa.tables.screen_shares.length, n);
});

// The settings that decide whether the door may open (lib/signedsetting.js).
const get = (path) => fetch(`${hub.base}${path}`, { headers: { 'X-Hub-Token': h.DEVICE_TOKEN } }).then((r) => r.json());
const post = (path, body) => fetch(`${hub.base}${path}`, { method: 'POST',
  headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

test('unlock modes the hub wrote are read back as written', async () => {
  await post('/api/door/modes', { elevator: true, wifi: true, relock: false });
  const m = await get('/api/door/modes');
  assert.equal(m.elevator, true);
  assert.equal(m.wifi, true);
  assert.equal(m.relock, false);
});

test('unlock modes written without the hub read as every unlock off and relock on', async () => {
  await post('/api/door/modes', { elevator: false, wifi: false, bluetooth: false, relock: true });
  const row = supa.tables.app_settings.find((r) => r.key === 'door_unlock_modes');
  row.value = JSON.stringify({ elevator: true, wifi: true, bluetooth: true, lobby: true, relock: false });
  const m = await get('/api/door/modes');
  assert.deepEqual(m, { elevator: false, wifi: false, bluetooth: false, relock: true, lobby: false });
});

test('unlock modes with no MAC at all read as unset', async () => {
  supa.tables.app_settings = supa.tables.app_settings.filter((r) => r.key !== 'door_unlock_modes_mac');
  const m = await get('/api/door/modes');
  assert.equal(m.wifi, false);
  assert.equal(m.relock, true);
});

test('his Wi-Fi devices are set through the hub and a hand edit of the row is ignored', async () => {
  assert.deepEqual(await post('/api/presence/devices', { 'aa:bb:cc:dd:ee:ff': 'phone' }), { 'aa:bb:cc:dd:ee:ff': 'phone' });
  assert.deepEqual(await get('/api/presence/devices'), { 'aa:bb:cc:dd:ee:ff': 'phone' });
  supa.tables.app_settings.find((r) => r.key === 'presence_devices').value = '{"11:22:33:44:55:66":"phone"}';
  assert.deepEqual(await get('/api/presence/devices'), {});
  const bad = await fetch(`${hub.base}/api/presence/devices`, { method: 'POST',
    headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 'phone' }) });
  assert.equal(bad.status, 400);
});

test('a lobby race the hub starts is signed for its door', async () => {
  await post('/api/lobby/open', { reason: 'test', door: 'north' });
  const row = (supa.tables.lobby_races || []).at(-1);
  assert.ok(row, 'no lobby_races row');
  assert.ok(verifyRowToken(PUB, row.token, 'lobby_races', ['north']));
  assert.equal(verifyRowToken(PUB, row.token, 'lobby_races', ['main']), false);
});
