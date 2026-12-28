'use strict';
// Every page error carries what the page was doing, which for a masked "Script error." is all there is
// (public/errmoment.js), through the hub to the ops responder as `context.doing`. A real script from another
// origin throws in the hub's real page in a headless Chrome.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const h = require('./harness');
const { CHROME, opts, sleep, js, tap, open, close } = require('./phonepage');

let supa, hub, foreign, ops;
const reports = [];
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const reported = async (msg) => {
  for (let i = 0; i < 60; i++) { const r = reports.find((x) => x.message === msg); if (r) return r; await sleep(50); }
  assert.fail(`never reported: ${msg}; got ${JSON.stringify(reports).slice(0, 800)}\n${hub.output().slice(-1500)}`);
};

before(async () => {
  if (!CHROME) return;
  foreign = http.createServer((_q, res) => { res.setHeader('Content-Type', 'text/javascript'); res.end('throw new Error("secret detail")'); });
  ops = http.createServer((q, res) => {
    let b = ''; q.on('data', (d) => { b += d; });
    q.on('end', () => { try { const j = JSON.parse(b); if (q.url.startsWith('/error')) reports.push(...[].concat(j)); } catch (_) { /* a beat */ } res.end('{"ok":true}'); });
  });
  const [fp, op] = [await listen(foreign), await listen(ops)];
  foreign.at = `http://127.0.0.1:${fp}/x.js?token=abc`;
  supa = await h.fakeSupabase();
  hub = await h.startHub(supa, { FLY_APP_NAME: 'test', OPS_TOKEN: 't', OPS_URLS: `http://127.0.0.1:${op}` });
  await open(hub);
});
after(async () => {
  await close();
  if (hub) await hub.stop();
  if (supa) supa.close();
  for (const s of [foreign, ops]) if (s) s.close();
});

test('a masked error reaches the responder with the view, the last press and the frames', opts, async () => {
  await js(`(()=>{const b=document.createElement('button');b.id='probe';b.textContent='private words';
    b.style='position:fixed;top:200px;left:100px;width:80px;height:60px;z-index:2147483647';document.body.append(b);
    const f=document.createElement('iframe');f.src='/healthz?token=abc';document.body.append(f)})()`);
  await tap('#probe');
  await js(`(()=>{const s=document.createElement('script');s.src=${JSON.stringify(foreign.at)};document.head.append(s)})()`);
  const r = await reported('Script error.');
  assert.match(r.context.doing, /^visible, shown \d+\.\ds ago; last press button#probe \d+\.\ds ago; view \S+; frames .*\/healthz/);
  assert.doesNotMatch(r.context.doing, /token|private/);
});

test('an error of the page\'s own keeps its stack and says what came before it', opts, async () => {
  await js(`setTimeout(() => { throw new Error('own fault') }, 0)`);
  const r = await reported('Uncaught Error: own fault');
  assert.ok(r.stack);
  assert.match(r.context.doing, /before it: .*press button#probe/);
});

test('a failure inside the bundle names the source file and line, and the requests before it', opts, async () => {
  await js(`fetch('/api/no-such-route?token=abc').catch(() => {})`);
  const r = await reported('request failed: GET /api/no-such-route: HTTP 404');
  const line = fs.readFileSync(path.join(__dirname, '../public/shared.js'), 'utf8').split('\n').findIndex((l) => l.includes("new Error('sent from')")) + 1;
  assert.match(r.stack, new RegExp(`public/shared\\.js:${line}:`));
  assert.doesNotMatch(r.stack, /\/dist\//);
  assert.match(r.context.doing, /GET \/api\/no-such-route 404/);
  assert.doesNotMatch(r.context.doing, /token/);
});
