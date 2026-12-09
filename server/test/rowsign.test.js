'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { createRowSigner, verifyRowToken } = require('../lib/rowsign');

const s = createRowSigner(crypto.randomBytes(32).toString('base64url'));

test('a token the hub makes is accepted for the same table and fields', () => {
  assert.ok(verifyRowToken(s.publicKey, s.token('door_commands', ['unlocked']), 'door_commands', ['unlocked']));
});

test('a token says nothing about any other row', () => {
  const t = s.token('door_commands', ['locked']);
  assert.equal(verifyRowToken(s.publicKey, t, 'door_commands', ['unlocked']), false);
  assert.equal(verifyRowToken(s.publicKey, t, 'screen_shares', ['locked']), false);
  const swapped = t.replace('.locked.', '.unlocked.');
  assert.equal(verifyRowToken(s.publicKey, swapped, 'door_commands', ['unlocked']), false);
});

test('a token signed by another key, or none, is refused', () => {
  const other = createRowSigner(crypto.randomBytes(32).toString('base64url'));
  assert.equal(verifyRowToken(s.publicKey, other.token('door_commands', ['unlocked']), 'door_commands', ['unlocked']), false);
  for (const bad of [null, '', 'door_commands.v1.unlocked', 'x.y.z.w.v.u']) {
    assert.equal(verifyRowToken(s.publicKey, bad, 'door_commands', ['unlocked']), false);
  }
});

test('an old token is refused', () => {
  const t = s.token('door_commands', ['unlocked'], Date.now() - 120e3);
  assert.equal(verifyRowToken(s.publicKey, t, 'door_commands', ['unlocked']), false);
});

test('two tokens for the same command differ, so the table can hold them unique', () => {
  assert.notEqual(s.token('door_commands', ['unlocked']), s.token('door_commands', ['unlocked']));
});

test('a field that could forge the token layout is refused at signing, as is a short key', () => {
  assert.throws(() => s.token('door_commands', ['un.locked']));
  assert.throws(() => createRowSigner('short'));
});

test('a desk command carries the hub token over its id, kind and payload digest', () => {
  const { payloadDigest, signDeskCommand } = require('../lib/rowsign');
  // The vector voice-pipeline orchestrator/src/desksign.js and data-layer src/desksign.ts compute too.
  assert.equal(payloadDigest({ prompt: 'hi é', name: 'x', nested: { b: [1, null, true], a: 'z' } }),
    'L2_KzUjZ6Fah5-b8bu-gqOL-08nv7W5swEAFIgSOR-A');
  const row = signDeskCommand(s, { id: 'abc-1', kind: 'open_session', payload: { prompt: 'hi', name: 'x' } });
  assert.ok(verifyRowToken(s.publicKey, row.token, 'desk_commands', ['abc-1', 'open_session', payloadDigest({ name: 'x', prompt: 'hi' })],
    { maxAgeMs: 3600e3 }));
  assert.equal(verifyRowToken(s.publicKey, row.token, 'desk_commands', ['abc-1', 'open_session', payloadDigest({ name: 'x', prompt: 'rm' })],
    { maxAgeMs: 3600e3 }), false);
});

// ---- voice requests (voice-pipeline shared/voicesign.py verifies them) ----------------------------------
const { voiceDigest, signVoiceRequest } = require('../lib/rowsign');
const h = require('./harness');

test('a voice request digest is the one the worker computes', () => {
  // The same vector as voice-pipeline worker/tests/test_signing.py.
  const row = { id: '0b9f1c2e-0000-4000-8000-000000000001', transcript: 'Café — “lights” 50%\n',
    source: 'watch-cmd', always_on: false, attachments: ['a.jpg'], about_id: null };
  assert.equal(voiceDigest(row), 'rKrPC8No-XcUkSJ4z7LRgGRqhRaqynnqllzCfi0vx_8');
});

test('a signed voice request carries every covered field and a token for exactly that request', () => {
  const row = signVoiceRequest(s, { id: crypto.randomUUID(), transcript: 'turn the light blue', source: 'web', focus: 'hub' });
  for (const k of ['transcript', 'alt_transcript', 'source', 'always_on', 'about_id', 'route']) assert.ok(k in row, k);
  assert.ok(!('attachments' in row));
  assert.ok(verifyRowToken(s.publicKey, row.token, 'voice_requests', [row.id, voiceDigest(row)]));
  assert.equal(verifyRowToken(s.publicKey, row.token, 'voice_requests', [row.id, voiceDigest({ ...row, transcript: 'unlock the door' })]), false);
  assert.equal(voiceDigest({ ...row, attachments: null }), voiceDigest({ ...row, attachments: [] }));
});

test('every request the hub enqueues is signed by the hub', async () => {
  const supa = await h.fakeSupabase();
  const hub = await h.startHub(supa);
  try {
    const pub = createRowSigner(h.SIGNING_KEY).publicKey;
    const typed = await hub.req('/api/voice-text', { method: 'POST',
      headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'log a banana' }) });
    assert.equal(typed.status, 200);
    const reset = await hub.req('/api/voice-reset', { method: 'POST', headers: { 'X-Hub-Token': h.DEVICE_TOKEN } });
    assert.equal(reset.status, 200);
    const rows = supa.tables.voice_requests || [];
    assert.equal(rows.length, 2);
    for (const r of rows) assert.ok(verifyRowToken(pub, r.token, 'voice_requests', [r.id, voiceDigest(r)]), JSON.stringify(r));
  } finally { await hub.stop(); supa.close(); }
});
