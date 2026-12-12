'use strict';
// public/hiding.js: a session hidden with the × stays out of the list until the hub's list drops it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/hiding.js'), 'utf8')));
const payload = (res, ev = []) => ({ resident: res.map((id) => ({ id })), evicted: ev.map((id) => ({ id })) });
const ids = (p) => [...p.resident, ...p.evicted].map((r) => r.id);

test('a stale payload that still lists a hidden session does not bring it back', async () => {
  const { hidingStore } = await load();
  const h = hidingStore();
  h.hide('a');
  assert.deepEqual(ids(h.filter(payload(['a', 'b'], ['c']))), ['b', 'c']);
  h.answered('a');
  assert.deepEqual(ids(h.filter(payload(['b'], ['a', 'c']))), ['b', 'c']);
});

test('the hold ends once the hub lists the session no more', async () => {
  const { hidingStore } = await load();
  const h = hidingStore();
  h.hide('a');
  h.filter(payload(['b']));
  assert.equal(h.has('a'), false);
  // New activity brings it back afterwards, as the hub decides.
  assert.deepEqual(ids(h.filter(payload(['a', 'b']))), ['a', 'b']);
});

test('a session still listed ttl after the hub answered shows again', async () => {
  const { hidingStore } = await load();
  let t = 0;
  const h = hidingStore({ ttl: 1000, now: () => t });
  h.hide('a');
  t = 50000;   // no expiry while the request is still out
  assert.deepEqual(ids(h.filter(payload(['a']))), []);
  h.answered('a');
  t += 999;
  assert.deepEqual(ids(h.filter(payload(['a']))), []);
  t += 1;
  assert.deepEqual(ids(h.filter(payload(['a']))), ['a']);
});

test('a failed hide puts the row back', async () => {
  const { hidingStore } = await load();
  const h = hidingStore();
  h.hide('a');
  h.release('a');
  assert.deepEqual(ids(h.filter(payload(['a']))), ['a']);
});
