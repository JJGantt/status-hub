'use strict';
// The surf page's public live stream: how many one address may hold open.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });

test('one address holds twenty live streams and no more; closing one makes room', async () => {
  const open = async () => {
    const stop = new AbortController();
    const r = await fetch(hub.base + '/api/surf/stream', { signal: stop.signal });
    return { status: r.status, stop: () => stop.abort() };
  };
  const held = [];
  for (let i = 0; i < 20; i++) held.push(await open());
  assert.ok(held.every((s) => s.status === 200));
  const over = await open();
  assert.equal(over.status, 429);
  held.pop().stop();
  let again;
  for (let i = 0; i < 40; i++) {
    again = await open();
    if (again.status === 200) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(again.status, 200);
  for (const s of [...held, again]) s.stop();
});
