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
