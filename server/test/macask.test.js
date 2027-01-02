'use strict';
// Going to the Mac's live view from an ask (docs/HANDOFFS.md): the link, the session's Mac button and coming
// back to an open Mac tab each tell the Mac to put that ask back in front, and the view opens without waiting
// on it. The hub's own page in a real headless Chrome; the share itself is left unanswered.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, tap, open, close } = require('./phonepage');

const A = '7fff1d15-8f6b-4040-87b9-1be608eb53cd', Q = '8aaa1d15-8f6b-4040-87b9-1be608eb53cd', P = '9bbb1d15-8f6b-4040-87b9-1be608eb53cd', D = 'abbb1d15-8f6b-4040-87b9-1be608eb53cd';
const HANG = `(() => { const real = window.fetch.bind(window); window.fetch = (u, o) => {
  if (window.__hang && String(u) === '/api/handoffs/show') { window.__hung = (window.__hung || 0) + 1; return new Promise(() => {}); }
  return /^\\/api\\/screen/.test(String(u)) ? new Promise(() => {}) : real(u, o); }; })()`;
let supa, hub;
const shows = () => (supa.tables.handoff_actions || []).map((r) => [r.handoff, r.kind, r.params.soft]);
const post = (b) => fetch(`${hub.base}/api/handoffs/show`, { method: 'POST',
  headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
before(async () => {
  supa = await h.fakeSupabase();
  const at = new Date().toISOString();
  supa.tables.desk_sessions = [{ id: 's1', claude_session_id: 'c1', status: 'resident', worker: 'desk', label: 'A session',
    started: at, active_at: at, reply_at: at, last_reply: 'done', last_prompt: 'do it' }];
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1 }, pins: [], focus: null });
  const ask = (o) => ({ driver: null, target: 'mac-chrome', status: 'open', seq: 1, note: 'Sign in', created_at: at, updated_at: at, ...o });
  supa.tables.handoffs = [ask({ id: A, session: 's1' }), ask({ id: Q, session: 's2', status: 'queued' }),
    ask({ id: P, session: 's3', target: 'pi-browser' }), ask({ id: D, session: 's4', driver: 'session' })];
  hub = await h.startHub(supa);
  if (!CHROME) return;
  await open(hub, HANG);
  await js(`window.__showPane('repos')`);
  await until(`!!document.querySelector('li.sess[data-id="s1"]')`, 'the session list');
  await sleep(700);
});
after(async () => {
  try { if (CHROME) await close(); } finally { if (hub) await hub.stop(); if (supa) supa.close(); }
});
const wait = async (n) => { for (let i = 0; i < 60 && shows().length < n; i++) await sleep(50); };

test('the route asks the Mac for a session\'s ask, open or queued, and for nothing else', async () => {
  assert.equal((await (await post({ session: 's1' })).json()).showing, A);
  assert.equal((await (await post({ session: 's2' })).json()).showing, Q);
  assert.equal((await (await post({ id: Q })).json()).showing, Q);
  assert.deepEqual(shows(), [[A, 'show', false], [Q, 'show', false], [Q, 'show', false]]);
  for (const session of ['s3', 's4', 'nobody']) assert.equal((await (await post({ session })).json()).showing, null);
  assert.equal((await post({ id: 'x&status=eq.open' })).status, 400);
  assert.equal((await post({})).status, 400);
  assert.equal(shows().length, 3);
  supa.tables.handoff_actions = [];
});

test('a click aimed on the watch keeps its own screenshot\'s number, and the ask says how many clicks were made', async () => {
  const url = `${hub.base}/api/handoffs/${P}`, headers = { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' };
  const row = supa.tables.handoffs.find((r) => r.id === P);
  assert.equal((await (await fetch(url, { headers })).json()).taps, 0);
  row.seq = 4; row.taps = 2;
  assert.equal((await fetch(`${url}/act`, { method: 'POST', headers, body: JSON.stringify({ kind: 'tap', x: 0.25, y: 0.5, seq: 3 }) })).status, 200);
  const [a] = supa.tables.handoff_actions;
  assert.deepEqual([a.kind, a.x, a.y, a.seq, a.full], ['tap', 0.25, 0.5, 3, false]);
  assert.equal((await (await fetch(url, { headers })).json()).taps, 2);
  supa.tables.handoff_actions = [];
});

test('the ask\'s link opens the session on the Mac view and has the ask put in front', opts, async () => {
  await js(`(()=>{const a=document.createElement('a');a.href='/handoff/${A}';a.id='lnk';a.textContent='x';document.body.append(a);a.click();a.remove()})()`);
  await until(`!!document.querySelector('.sv-tab.on[data-tab="screen"]')`, 'the Mac view opening');
  await wait(1);
  assert.deepEqual(shows(), [[A, 'show', false]]);
});

test('coming back to the open Mac tab asks softly; tapping the tab already showing asks nothing', opts, async () => {
  supa.tables.handoff_actions = [];
  await tap('.sv-tab[data-tab="screen"]');
  await tap('.sv-tab[data-tab="session"]');
  await tap('.sv-tab[data-tab="screen"]');
  await wait(1); await sleep(300);
  assert.deepEqual(shows(), [[A, 'show', true]]);
});

test('the Mac button shows the view within 100 ms while the hub never answers, every time it is pressed', opts, async () => {
  await js('window.__hang = true');
  for (let i = 0; i < 3; i++) {
    await js(`document.querySelector('.sv-tab[data-tab="session"]').click()`);
    // From the press to the tab showing, and how long the press held the page's thread.
    const [ms, held] = await js(`new Promise((ok)=>{let t=0,ms=0;const o=new MutationObserver(()=>{
        if(!ms&&document.querySelector('.sv-tab.on').dataset.tab==='screen')ms=performance.now()-t});
      o.observe(document.querySelector('.sv'),{childList:true,subtree:true,attributes:true});
      t=performance.now();document.querySelector('.sv-screen').click();const held=performance.now()-t;
      setTimeout(()=>{o.disconnect();ok([ms||9999,held])},200)})`);
    assert.ok(held < 50, `the press held the page for ${held} ms`);
    assert.ok(ms < 100, `${ms} ms`);
  }
  assert.equal(await js('window.__hung'), 3);
});

test('an ask he opened himself is not pushed to him again; one that opens on its own is', async () => {
  const routes = {}, pushed = [];
  const row = { id: Q, session: null, driver: null, target: 'mac-chrome', status: 'queued', seq: 1, note: 'Sign in' };
  const on = (m) => (p, ...f) => { routes[m + p] = f.at(-1); };
  const r = require('../routes/handoffs')({ gated: { get: on('GET '), post: on('POST ') }, pushAll: async (...a) => { pushed.push(a); return { ok: true, sent: 1 }; },
    pushSessions() {}, sb: async (q) => (/^handoffs\?id=/.test(q) ? [row] : []), sbInsert: async () => true });
  r.changed(row);
  await routes['POST /api/handoffs/show']({ body: { id: Q }, get: () => 'phone' }, { json() {}, status() { return this; } });
  r.changed({ ...row, status: 'open', updated_at: 'a' });
  await sleep(50);
  assert.equal(pushed.length, 0);
  r.changed({ ...row, updated_at: 'b' });
  r.changed({ ...row, status: 'open', updated_at: 'c' });
  await sleep(50);
  assert.equal(pushed.length, 1);
});
