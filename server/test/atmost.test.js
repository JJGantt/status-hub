'use strict';
// How many dashboard builds run at once, and that no change goes without one (lib/atmost.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { atMost, shareRuns } = require('../lib/atmost');

const settle = () => new Promise((r) => setImmediate(r));
function rig(max) {
  const open = [];
  let started = 0;
  const run = atMost(max, () => { started++; return new Promise((res, rej) => open.push({ res, rej })); });
  return { run, started: () => started, finish: async (how = 'res') => { open.shift()[how](new Error('x')); await settle(); } };
}

test('up to the cap, a call starts its run without waiting for the one before', async () => {
  const r = rig(2);
  r.run(); r.run(); await settle();
  assert.equal(r.started(), 2);
});

test('a burst past the cap shares one run, started after all of it', async () => {
  const r = rig(2);
  for (let i = 0; i < 16; i++) r.run();
  await settle();
  assert.equal(r.started(), 2);
  await r.finish();
  assert.equal(r.started(), 3);
  await r.finish(); await r.finish();
  assert.equal(r.started(), 3);          // nothing left owed
  r.run(); await settle();
  assert.equal(r.started(), 4);
});

test('a run that fails is reported and still frees its slot', async (t) => {
  const err = t.mock.method(console, 'error', () => {});
  const r = rig(1);
  r.run(); r.run(); await settle();
  await r.finish('rej');
  assert.equal(r.started(), 2);
  assert.equal(err.mock.callCount(), 1);
});

test('callers who ask while a run is going share one run after it, and each gets an answer', async () => {
  const open = [];
  let n = 0;
  const ask = shareRuns(() => { const id = ++n; return new Promise((res, rej) => open.push({ ok: () => res(id), no: () => rej(new Error('x')) })); });
  const first = ask(); await settle();
  const later = [ask(), ask(), ask()]; await settle();
  assert.equal(n, 1);
  open.shift().ok();
  assert.equal(await first, 1);
  await settle();
  assert.equal(n, 2);
  open.shift().ok();
  assert.deepEqual(await Promise.all(later), [2, 2, 2]);
  const bad = ask(); await settle();
  const after = ask(); await settle();
  open.shift().no();
  await assert.rejects(bad);
  await settle();
  open.shift().ok();
  assert.equal(await after, 4, 'a failed run does not fail the ones waiting on the next');
});
