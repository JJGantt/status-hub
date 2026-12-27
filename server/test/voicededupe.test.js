'use strict';
// A send carrying a client_msg_id is enqueued once, however its copies arrive: one after another, or
// together while the first is still being handled (routes/voice.js claimMsgId).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });

const send = (body) => hub.req('/api/voice-text', { method: 'POST',
  headers: { 'X-Hub-Token': h.PASSWORD_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

test('copies of one message sent at the same moment make one command', async () => {
  const answers = await Promise.all([1, 2, 3].map(() => send({ text: 'log a banana', client_msg_id: 'm-together' })));
  const rows = (supa.tables.voice_requests || []).filter((r) => r.transcript === 'log a banana');
  assert.equal(rows.length, 1);
  assert.equal(answers.filter((a) => a.duplicate).length, 2);
  for (const a of answers) assert.equal(a.id, rows[0].id);
});

test('a copy sent after the first was answered is a duplicate with the same id', async () => {
  const first = await send({ text: 'log an apple', client_msg_id: 'm-later' });
  const again = await send({ text: 'log an apple', client_msg_id: 'm-later' });
  assert.equal(again.duplicate, true);
  assert.equal(again.id, first.id);
  assert.equal(supa.tables.voice_requests.filter((r) => r.transcript === 'log an apple').length, 1);
});

test('a send whose write failed does not block its retry', async () => {
  supa.failWrites = true;
  const failed = await send({ text: 'log a pear', client_msg_id: 'm-retry' });
  assert.ok(failed.error);
  supa.failWrites = false;
  const retry = await send({ text: 'log a pear', client_msg_id: 'm-retry' });
  assert.equal(retry.enqueued, true);
  assert.ok(!retry.duplicate);
  assert.equal(supa.tables.voice_requests.filter((r) => r.transcript === 'log a pear').length, 1);
});
