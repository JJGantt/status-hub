'use strict';
// The app_settings cache (lib/settings.js): one read shared by everyone asking at once, and a read
// overtaken by a write never cached.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSettings } = require('../lib/settings');

function harness() {
  const reads = [];
  const sb = () => new Promise((resolve) => reads.push(resolve));
  const s = createSettings({ sb, onDirty: () => {} });
  return { s, reads, answer: (i, map) => reads[i](Object.entries(map).map(([key, value]) => ({ key, value }))) };
}

test('callers arriving during one read share it, and the answer is kept', async () => {
  const h = harness();
  const a = h.s.settingsAll(), b = h.s.settingsAll();
  assert.equal(h.reads.length, 1);
  h.answer(0, { wall_mode: 'standard' });
  assert.deepEqual(await a, { wall_mode: 'standard' });
  assert.deepEqual(await b, { wall_mode: 'standard' });
  await h.s.settingsAll();
  assert.equal(h.reads.length, 1);
});

test('a read a write overtook is not cached: the next caller reads the new values', async () => {
  const h = harness();
  const before = h.s.settingsAll();
  h.s.dirtySettings();                       // a setting was written while that read was out
  const after = h.s.settingsAll();
  assert.equal(h.reads.length, 2);
  h.answer(1, { wall_mode: 'health' });
  h.answer(0, { wall_mode: 'standard' });    // the older read lands last
  await before; await after;
  assert.deepEqual(await h.s.settingsAll(), { wall_mode: 'health' });
  assert.equal(h.reads.length, 2);
});
