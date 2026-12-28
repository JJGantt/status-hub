'use strict';
// /image-edit's server half: only the part sent is kept and asked about, every edit ends for the page that waits on it,
// and old pictures go.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { fakeSide, sleep } = require('./imageeditfake');

// A JPEG as far as its size: 1536 x 1188.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 1188 >> 8, 1188 & 255, 1536 >> 8, 1536 & 255]), Buffer.alloc(200)]);
const api = require('../lib/imageapi');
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
  assert.deepEqual([side.rows[0].kind, side.rows[0].args], ['image_edit', { input: `${id}-in.jpg`, prompt: api.imagePrompt('a red door') }]);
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
  assert.deepEqual(out, [{ ok: false, code: 'limit', resets_at: 'T', said: 'No API credits' }, { ok: false, code: 'refused', stage: 'output', categories: ['other'] }, { ok: false, code: 'failed', said: 'No.' }, { ok: false, code: 'failed' }]);
});

test('with the Mac away the edit is withdrawn, so it cannot run later, and that is no error', async () => {
  await start({ claim: 60 });
  const { id } = await (await ask(good)).json();
  assert.deepEqual(await ending(id), { ok: false, code: 'offline', said: 'No API credits' });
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

const pic = (word) => Response.json({ data: [{ b64_json: Buffer.from(word).toString('base64') }], usage: { input_tokens: 1, output_tokens: 2 } });

test('with the plan used up or the Mac away the API makes the edit, and only then', async () => {
  await start({ claim: 60 });
  side.openai = () => pic('API');
  const run = async (r) => {
    const { id } = await (await ask(good)).json();
    const end = ending(id);
    await sleep(20);
    if (r) side.answer(id, r);
    return { id, end: await end };
  };
  for (const r of [{ ok: true, text: 'x' }, { ok: false, code: 'refused' }, { ok: false, error: 'codex broke' }]) await run(r);
  assert.equal(side.paid.length, 0, 'nothing was paid for');
  for (const r of [{ ok: false, code: 'limit', resets_at: 'T' }, null]) {
    const { id, end } = await run(r);
    assert.deepEqual(end, { ok: true });
    assert.equal(await (await fetch(`${side.base}/api/image-edit/${id}/result`)).text(), 'API');
    assert.deepEqual(await ending(id), { ok: true }, 'and a page that comes back later has it too');
  }
  assert.equal(side.paid.length, 2);
  assert.equal(side.paid[0].headers.Authorization, 'Bearer sk-test');
  assert.deepEqual(errors, []);
});

test('a page that reconnects while the API is at work waits for it, and one edit is paid for once', async () => {
  await start();
  let go;
  side.openai = () => new Promise((r) => { go = () => r(pic('API')); });
  const { id } = await (await ask(good)).json();
  side.answer(id, { ok: false, code: 'limit' });
  await sleep(30);
  side.api.imageEditDone(side.rows[0]);          // realtime says it twice
  const late = ending(id);
  await sleep(30);
  go();
  assert.deepEqual(await late, { ok: true });
  assert.equal(side.paid.length, 1);
});

test('an API refusal is a refusal; an API that breaks is reported and leaves the limit and its time', async () => {
  await start();
  const limit = async () => {
    const { id } = await (await ask(good)).json(), end = ending(id);
    await sleep(20);
    side.answer(id, { ok: false, code: 'limit', resets_at: 'T' });
    return end;
  };
  side.openai = () => Response.json({ error: { code: 'moderation_blocked', moderation_details: { moderation_stage: 'input', categories: ['other'] } } }, { status: 400 });
  const no = await limit();
  assert.deepEqual([no.code, no.stage, no.categories], ['refused', 'input', ['other']]);
  assert.deepEqual(errors, []);
  side.openai = () => new Response('oops', { status: 500 });
  assert.deepEqual(await limit(), { ok: false, code: 'limit', resets_at: 'T' });
  assert.match(errors.join('\n'), /API fallback failed.*500.*oops/);
});

test('reference photos are stored, named in the prompt by the numbers he sees, and sent to the API after the part', async () => {
  await start();
  side.openai = () => pic('API');
  const ref = (n) => ({ n, image: Buffer.concat([JPEG, Buffer.from([n])]).toString('base64') });
  const { id } = await (await ask({ ...good, refs: [ref(1), ref(3)] })).json();
  const { args } = side.rows[0];
  assert.deepEqual(args.refs, [`${id}-ref1.jpg`, `${id}-ref3.jpg`]);
  assert.ok(args.prompt.startsWith('a red door\n\n'));
  assert.match(args.prompt, /Attached image 2 is reference image 1\. Attached image 3 is reference image 3\./);
  const end = ending(id);
  await sleep(20);
  side.answer(id, { ok: false, code: 'limit' });
  await end;
  const sent = await Promise.all(side.paid[0].form.getAll('image[]').map(async (f) => Buffer.from(await f.arrayBuffer()).at(-1)));
  assert.deepEqual(sent, [0, 1, 3], 'the part first');
  assert.equal(side.paid[0].form.get('prompt'), args.prompt);
  for (const refs of [[ref(1), ref(1)], [{ n: 1, image: 'xx' }], [ref(0)], [1, 2, 3, 4, 5].map(ref)]) assert.equal((await ask({ ...good, refs })).status, 400);
});

test('a lassoed part is described as one cut out on white', async () => {
  await start();
  await ask({ ...good, lasso: true });
  assert.match(side.rows[0].args.prompt, /hand-drawn line, on a plain white background/);
  assert.doesNotMatch(api.imagePrompt('x'), /white|reference/);
});

test('every shape of part gets a size the API takes', () => {
  assert.deepEqual(api.jpegSize(JPEG), [1536, 1188]);
  for (const [w, h] of [[1536, 1188], [1536, 530], [530, 1536], [1536, 1536], [1536, 400]]) {
    const [a, b] = api.sizeFor(w, h).split('x').map(Number);
    assert.ok(a % 16 === 0 && b % 16 === 0 && a / b <= 3 && b / a <= 3 && a * b >= 655360 && a * b <= 8294400, `${w}x${h} -> ${a}x${b}`);
    if (w / h < 2.95 && h / w < 2.95) assert.ok(Math.abs(a / b / (w / h) - 1) < 0.025, `${w}x${h} -> ${a}x${b}`);
  }
});

test('several parts are described as a sheet, on the photo and on a reference, and a count that is not one is refused', async () => {
  await start();
  const ref = (n, parts) => ({ n, parts, image: good.image });
  await ask({ ...good, parts: 3, lasso: true, refs: [ref(1, 2), ref(2, 1), ref(4, 0)] });
  const { prompt } = side.rows[0].args;
  assert.match(prompt, /sheet of 3 parts/);
  assert.match(prompt, /hand-drawn line/);
  assert.match(prompt, /Attached image 2 is reference image 1: 2 parts .* Attached image 3 is reference image 2, a part cut out of a photo\. Attached image 4 is reference image 4\./);
  assert.doesNotMatch(api.imagePrompt('x'), /sheet|part /);
  for (const body of [{ parts: 0 }, { parts: 7 }, { parts: 'two' }, { refs: [ref(1, 7)] }]) assert.equal((await ask({ ...good, ...body })).status, 400);
});

test('covers are explained to the model, on the photo and on the reference that has them', async () => {
  await start();
  await ask({ ...good, covered: true, refs: [{ n: 1, image: good.image, covered: true }, { n: 2, image: good.image }] });
  const { prompt } = side.rows[0].args;
  assert.match(prompt, /solid black shapes in the first attached image are covers/);
  assert.match(prompt, /reference image 1\. The solid black shapes in it are covers[^.]*never copy them\. Attached image 3 is reference image 2\. A reference/);
  assert.doesNotMatch(api.imagePrompt('x'), /black/);
});
