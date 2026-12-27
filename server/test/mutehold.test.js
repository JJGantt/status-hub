'use strict';
// A mute is held by name (routes/settings.js): `voice_muted` is 1 while any holder has it, and a hold
// never given back stops counting, is emptied and is reported.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });

const mute = (holder, on) => hub.req('/api/voice-mute', { method: 'POST',
  headers: { 'X-Hub-Token': h.PASSWORD_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ holder, on }) });
const setting = (key) => ((supa.tables.app_settings || []).find((r) => r.key === key) || {}).value;

test('the mute lasts until the last holder gives it back', async () => {
  await mute('watch', true);
  await mute('mac', true);
  assert.equal(setting('voice_muted'), '1');
  await mute('watch', false);
  assert.equal(setting('voice_muted'), '1');
  await mute('mac', false);
  assert.equal(setting('voice_muted'), '0');
});

test('holders taking and giving back at the same moment leave the mute matching who still holds it', async () => {
  await Promise.all([mute('a', true), mute('b', true), mute('c', true)]);
  await Promise.all([mute('a', false), mute('b', false)]);
  assert.equal(setting('voice_muted'), '1');
  await mute('c', false);
  assert.equal(setting('voice_muted'), '0');
});

test('a hold older than fifteen minutes is emptied and the mics released at the next recompute', async () => {
  await mute('phone', true);
  const row = supa.tables.app_settings.find((r) => r.key === 'voice_mute_phone');
  row.value = new Date(Date.now() - 16 * 60 * 1000).toISOString();   // its holder died mid-capture
  await mute('watch', true);    // any holder's write recomputes (a fresh settings read follows every write)
  await mute('watch', false);
  assert.equal(setting('voice_mute_phone'), '');
  assert.equal(setting('voice_muted'), '0');
});
