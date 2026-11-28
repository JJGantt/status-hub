'use strict';
// lib/creatine.js: the 8 PM check pushes only when no creatine is in today's log, once a day.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCreatineCheck, hasCreatine } = require('../lib/creatine');

test('hasCreatine finds it by entry name, pantry ingredient, or inside a shake; ignores staged', () => {
  assert.equal(hasCreatine([{ name: 'Creatine', ingredients: [] }]), true);
  assert.equal(hasCreatine([{ name: 'Drink', ingredients: [{ food: 'Creatine Monohydrate' }] }]), true);
  assert.equal(hasCreatine([{ name: 'Shake', ingredients: [{ food: 'whey' }, { food: 'creatine monohydrate' }] }]), true);
  assert.equal(hasCreatine([{ name: 'Creatine', staged: true, ingredients: [] }]), false);
  assert.equal(hasCreatine([{ name: 'Protein powder', ingredients: [{ food: 'Nutricost Whey' }] }]), false);
  assert.equal(hasCreatine([]), false);
});

function rig({ hm, entries = [], seen = false, pushOk = true }) {
  const calls = { reads: 0, pushes: [], inserts: [] };
  const check = createCreatineCheck({
    nowHM: () => hm,
    sb: async (q) => { calls.reads++; if (q.startsWith('notifications')) return seen ? [{ id: 1 }] : []; return entries; },
    sbInsert: async (t, row) => calls.inserts.push(row),
    pushAll: async (...a) => { calls.pushes.push(a); return { ok: pushOk }; },
  });
  return { check, calls };
}

test('before 8 PM nothing is read', async () => {
  const { check, calls } = rig({ hm: '19:59' });
  await check.tick();
  assert.equal(calls.reads, 0);
});

test('at 8 PM with nothing logged it pushes once, keyed to the day', async () => {
  const { check, calls } = rig({ hm: '20:00' });
  await check.tick(); await check.tick();
  assert.equal(calls.pushes.length, 1);
  assert.match(calls.pushes[0][3], /^creatine:\d{4}-\d{2}-\d{2}$/);
});

test('logged creatine means no push, and the skip is recorded', async () => {
  const { check, calls } = rig({ hm: '21:30', entries: [{ name: 'Creatine', ingredients: [] }] });
  await check.tick();
  assert.equal(calls.pushes.length, 0);
  assert.equal(calls.inserts.length, 1);
});

test('already handled today (restart) does nothing; a failed push retries', async () => {
  const a = rig({ hm: '20:05', seen: true }); await a.check.tick();
  assert.equal(a.calls.pushes.length, 0);
  const b = rig({ hm: '20:05', pushOk: false }); await b.check.tick(); await b.check.tick();
  assert.equal(b.calls.pushes.length, 2);
});
