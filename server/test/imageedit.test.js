'use strict';
// /image-edit's server half: only the part sent is kept and asked about, every edit ends for the page that waits on it,
// and old pictures go.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { fakeSide, sleep } = require('./imageeditfake');

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(200)]);
let side, errors, realError;
beforeEach(() => { errors = []; realError = console.error; console.error = (...a) => errors.push(a.join(' ')); });
afterEach(async () => { console.error = realError; await side.close(); });

const start = async (times) => { side = await fakeSide(express(), times); return side; };
const ask = (body) => fetch(`${side.base}/api/image-edit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const good = { prompt: ' a red door ', image: JPEG.toString('base64') };
async function ending(id) {
  const text = await (await fetch(`${side.base}/api/image-edit/${id}/events`)).text();
  return JSON.parse(/event: done\ndata: (.*)\n/.exec(text)[1]);
}

test('an edit is stored, asked for, and ends on the page when its row does', async () => {
  await start();
  const { id } = await (await ask(good)).json();
  assert.deepEqual(side.files[`${id}-in.jpg`].bytes, JPEG);
  assert.deepEqual([side.rows[0].kind, side.rows[0].args], ['image_edit', { input: `${id}-in.jpg`, prompt: 'a red door' }]);
  const end = ending(id);
  await sleep(50);
  side.files[`${id}-out.png`] = { bytes: Buffer.from('PNG'), created_at: new Date().toISOString() };
  side.answer(id, { ok: true, text: 'x' });
  assert.deepEqual(await end, { ok: true });
  assert.equal(await (await fetch(`${side.base}/api/image-edit/${id}/result`)).text(), 'PNG');
  assert.deepEqual(await ending(id), { ok: true }, 'a page that comes back later is answered from the row');
  assert.deepEqual(errors, []);
});

test('the limit, a refusal and a failure each reach the page as what they are, without the inner error', async () => {
  await start();
  const out = [];
  for (const r of [{ ok: false, code: 'limit', resets_at: 'T', error: 'secret' }, { ok: false, code: 'refused', stage: 'output', categories: ['other'], error: 'secret' }, { ok: false, said: 'No.', error: 'secret' }, { ok: false, error: 'secret' }]) {
    const { id } = await (await ask(good)).json();
    const end = ending(id);
    await sleep(30);
    side.answer(id, r);
    out.push(await end);
  }
  assert.deepEqual(out, [{ ok: false, code: 'limit', resets_at: 'T' }, { ok: false, code: 'refused', stage: 'output', categories: ['other'] }, { ok: false, code: 'failed', said: 'No.' }, { ok: false, code: 'failed' }]);
});

test('with the Mac away the edit is withdrawn, so it cannot run later, and that is no error', async () => {
  await start({ claim: 60 });
  const { id } = await (await ask(good)).json();
  assert.deepEqual(await ending(id), { ok: false, code: 'offline' });
  assert.equal(side.rows[0].claimed_by, 'withdrawn');
  assert.deepEqual(errors, []);
});

test('one the Mac took is not withdrawn; never finished, it ends as failed and is reported', async () => {
  await start({ claim: 60, end: 250 });
  const { id } = await (await ask(good)).json();
  side.rows[0].claimed_by = 'mac';
  assert.deepEqual(await ending(id), { ok: false, code: 'failed' });
  assert.equal(side.rows[0].claimed_by, 'mac');
  assert.match(errors.join('\n'), /not finished/);
});

test('an end realtime never delivered is found by the re-read, and reported', async () => {
  await start({ reread: 60, settle: 40 });
  const { id } = await (await ask(good)).json();
  const end = ending(id);
  await sleep(20);
  Object.assign(side.rows[0], { claimed_by: 'mac', done_at: 'now', result: { ok: true } });
  assert.deepEqual(await end, { ok: true });
  assert.match(errors.join('\n'), /realtime never delivered/);
});

test('a request with no words, no picture or a bad id is refused, and nothing is stored', async () => {
  await start();
  assert.equal((await ask({ ...good, prompt: ' ' })).status, 400);
  assert.equal((await ask({ prompt: 'x', image: Buffer.alloc(300).toString('base64') })).status, 400);
  assert.equal((await fetch(`${side.base}/api/image-edit/nope/events`)).status, 400);
  assert.equal((await fetch(`${side.base}/api/image-edit/..%2fx/result`)).status, 400);
  assert.equal((await fetch(`${side.base}/api/image-edit/11111111-2222-3333-4444-555555555555/events`)).status, 404);
  assert.deepEqual([Object.keys(side.files), side.rows], [[], []]);
});

test('pictures a day old are deleted, newer ones kept', async () => {
  await start();
  const ago = (h) => ({ bytes: Buffer.from('x'), created_at: new Date(Date.now() - h * 3600e3).toISOString() });
  Object.assign(side.files, { 'old-in.jpg': ago(25), 'old-out.png': ago(24.5), 'new-in.jpg': ago(23) });
  await side.api.sweep();
  assert.deepEqual(Object.keys(side.files), ['new-in.jpg']);
});
