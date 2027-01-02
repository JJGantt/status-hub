'use strict';
// A share slow to its first picture is reported with where the time went (routes/screenshare.js): the phone's
// own steps and what had arrived by then, and nothing from it but named numbers.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./harness');

let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });

const ended = async (stats) => {
  const id = crypto.randomUUID();
  supa.tables.screen_shares.push({ id, created_at: new Date().toISOString() });
  const r = await fetch(`${hub.base}/api/screen/${id}/stats`, { method: 'POST',
    headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(stats) });
  assert.equal(r.status, 200);
  return id;
};
const said = async (id) => {
  for (let i = 0; i < 40; i++) {
    const at = hub.output().indexOf(`share ${id} took`);
    if (at >= 0) { await new Promise((ok) => setTimeout(ok, 50)); return hub.output().slice(at).split('\n').slice(0, 2); }
    await new Promise((ok) => setTimeout(ok, 50));
  }
  return null;
};

test('a slow first picture says when each step came and what had arrived; an ordinary one says nothing', async () => {
  supa.tables.screen_shares = [1, 2, 3, 4, 5].map((n) => ({ id: crypto.randomUUID(), phone_stats: { first_picture_ms: 2000 + n } }));
  const fine = await ended({ first_picture_ms: 2500 });
  const slow = await ended({ first_picture_ms: 9134, steps: { asked: 500, answered: 1400, connected: 2100, 'typed words': 5, note: 'text' }, at_first: { frames: 1, bytes: 180000, lost: 0 } });
  const [head, how] = await said(slow);
  assert.match(head, /took 9134 ms to its first picture, against a median of \d+ ms/);
  assert.equal(how, 'ms from the ask: asked 500, answered 1400, connected 2100; by the first picture: frames 1, bytes 180000, lost 0');
  assert.equal(hub.output().includes(`share ${fine} took`), false);
});

test('a phone page too old to send the steps is still reported', async () => {
  const [, how] = await said(await ended({ first_picture_ms: 9000 }));
  assert.equal(how, 'ms from the ask: not sent; by the first picture: not sent');
});
