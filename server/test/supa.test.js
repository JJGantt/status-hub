'use strict';
// lib/supa.js: a read is retried once on a Supabase 5xx, 409 or no answer, the retry is a warning
// (an occurrence), and a second failure or a 4xx throws. Writes are not retried.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const makeSupa = require('../lib/supa');

let answers, calls, warned, realFetch, realWarn;
beforeEach(() => {
  calls = 0; warned = [];
  realFetch = global.fetch; realWarn = console.warn;
  global.fetch = async () => {
    calls++;
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return { ok: a < 300, status: a, json: async () => [{ n: calls }], text: async () => '' };
  };
  console.warn = (...a) => warned.push(a.join(' '));
});
afterEach(() => { global.fetch = realFetch; console.warn = realWarn; });
const supa = () => makeSupa({ SUPABASE_URL: 'http://x', SUPABASE_KEY: 'k', READ_RETRY_MS: 1 });

test('a read that succeeds first time is fetched once and warns nothing', async () => {
  answers = [200];
  assert.deepEqual(await supa().sb('lists'), [{ n: 1 }]);
  assert.equal(calls, 1); assert.equal(warned.length, 0);
});

test('a single 5xx is retried, answered from the retry, and counted as an occurrence', async () => {
  answers = [555, 200];
  assert.deepEqual(await supa().sb('lists?select=name,emoji'), [{ n: 2 }]);
  assert.equal(calls, 2);
  assert.match(warned[0], /read lists\?select=name,emoji answered 555 \(will retry\)/);
});

test('a request with no answer is retried', async () => {
  answers = [new TypeError('fetch failed'), 200];
  assert.deepEqual(await supa().sb('lists'), [{ n: 2 }]);
  assert.match(warned[0], /got no answer \(will retry\): fetch failed/);
});

test('a second 5xx throws', async () => {
  answers = [503, 502];
  await assert.rejects(supa().sb('lists'), /supabase lists -> 502/);
  assert.equal(calls, 2);
});

test('a 409 on a read is retried once', async () => {
  answers = [409, 200];
  assert.deepEqual(await supa().sb('desk_sessions?id=eq.x&select=*'), [{ n: 2 }]);
  assert.equal(calls, 2);
  assert.match(warned[0], /answered 409 \(will retry\)/);
});

test('an error carries the body Supabase sent', async () => {
  global.fetch = async () => { calls++; return { ok: false, status: 400, text: async () => '{"code":"42703"}' }; };
  await assert.rejects(supa().sb('lists'), /supabase lists -> 400 \{"code":"42703"\}/);
});

test('a 4xx is not retried', async () => {
  answers = [400];
  await assert.rejects(supa().sb('lists'), /supabase lists -> 400/);
  assert.equal(calls, 1); assert.equal(warned.length, 0);
});

test('a paged read retries a 5xx page and accepts 206', async () => {
  answers = [500, 206];
  assert.deepEqual(await supa().sbRange('lists'), [{ n: 2 }]);
  assert.equal(calls, 2);
});

test('a write is not retried', async () => {
  answers = [503];
  await assert.rejects(supa().sbWrite('lists', 'PATCH', {}), /-> 503/);
  assert.equal(calls, 1);
});
