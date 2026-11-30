'use strict';
// public/threadorder.js: where a live row goes in a phone view of the hub thread, and what counts as a
// reply drawn above its own command (which is reported as a page error).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// public/ is browser ESM inside a CommonJS package, so the file is loaded as a module from its own source.
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/threadorder.js'), 'utf8')));

const at = (s) => `2026-11-29T20:41:${s}+00:00`;
const before = { id: 'old', role: 'assistant', rid: 'r0', at: at('10.000000') };
const words = { id: 'u', role: 'user', rid: 'r1', at: at('47.756841') };
const reply = { id: 'a', role: 'assistant', rid: 'r1', at: at('47.758539') };

test('a live row goes in by when it was written', async () => {
  const { placeAt } = await load();
  const take = (rows, arriving) => { const t = [...rows]; for (const r of arriving) t.splice(placeAt(t, r), 0, r); return t.map((r) => r.id); };
  assert.deepEqual(take([before], [words, reply]), ['old', 'u', 'a']);
  assert.deepEqual(take([before], [reply, words]), ['old', 'u', 'a'], 'a reply that arrives first goes under its words');
  const later = { id: 'n', role: 'user', rid: 'r2', at: at('59.000000') };
  assert.deepEqual(take([before, later], [reply, words]), ['old', 'u', 'a', 'n']);
  const untimed = { id: 'f', role: 'assistant', rid: 'r3' };
  assert.deepEqual(take([before], [untimed]), ['old', 'f'], 'no time: the end');
  assert.deepEqual(take([before, untimed], [{ id: 'fu', role: 'user', rid: 'r3' }]), ['old', 'fu', 'f'], 'words above their reply, time or not');
});

test('a reply above its own words is found, and nothing else is', async () => {
  const { misordered, checkOrder } = await load();
  assert.deepEqual(misordered([before, words, reply]), []);
  assert.deepEqual(misordered([before, reply, words]), [{ rid: 'r1', replyAt: 1, wordsAt: 2 }]);
  assert.deepEqual(misordered([{ role: 'assistant' }, { role: 'user' }]), [], 'rows with no request are never paired');
  const sent = [];
  const report = (m, d) => sent.push([m, d]);
  checkOrder('chat', [reply, words], report);
  checkOrder('chat', [reply, words], report);
  assert.equal(sent.length, 1, 'once per command');
  assert.match(sent[0][0], /^thread misordered: .*\(chat\)$/);
});
