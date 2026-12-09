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
