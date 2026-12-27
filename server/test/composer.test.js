'use strict';
// The session view's composer in a real headless Chrome: words and pictures never vanish. Skipped where no
// Chrome is installed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, tap, open, close } = require('./phonepage');

let supa, hub;
const OPEN = `document.querySelector('.sv-title') && document.querySelector('.sv-title').textContent`;
const LIST = `!!document.querySelector('#repospane .sessions li.sess') && !document.querySelector('.sv')`;
const sent = `window.__sent.map((b) => [b.text, b.attachments || []])`;
const enter = async (id, name) => { await tap(`li.sess[data-id="${id}"]`); await until(`${OPEN} === '${name}'`, name + ' opening'); };
const leave = async () => { await tap('.sv-back'); await until(LIST, 'the list'); };
const type = (t) => js(`document.querySelector('.sv-text').value = ${JSON.stringify(t)}`);
// Picks `n` pictures, as the file sheet would.
const pick = (n) => js(`(async()=>{ const dt = new DataTransfer();
  for (let i = 0; i < ${n}; i++) { const c = document.createElement('canvas'); c.width = c.height = 4;
    const b = await new Promise((r) => c.toBlob(r)); dt.items.add(new File([b], i + '.png', { type: 'image/png' })); }
  const f = document.querySelector('.sv-file'); f.files = dt.files; f.dispatchEvent(new Event('change')); })()`);

before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  const at = (min) => new Date(Date.now() - min * 60000).toISOString();
  supa.tables.desk_sessions = ['1', '2'].map((n) => ({ id: 's' + n, claude_session_id: 'c' + n, status: 'resident', worker: 'desk',
    label: 'Session ' + n, started: at(30), active_at: at(5), reply_at: at(5), last_reply: 'done', last_prompt: 'do it' }));
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1, s2: 2 }, pins: [], focus: null });
  hub = await h.startHub(supa);
  await open(hub);
  // The follow-up and the upload answer only when the test says so.
  await js(`(()=>{ const real = window.fetch; window.__sent = []; window.__up = []; let n = 0;
    const answer = (ok, body) => new Response(JSON.stringify(body), { status: ok ? 200 : 500 });
    window.fetch = (u, o) => {
      if (/sessions\\/followup/.test(u)) { window.__sent.push(JSON.parse(o.body)); return new Promise((r) => { window.__reply = (ok) => r(answer(ok, ok ? { ok: true } : { error: 'no' })); }); }
      if (/api\\/attach$/.test(u)) return new Promise((r) => window.__up.push((ok) => r(answer(ok, ok ? { path: 'p' + (++n) + '.jpg' } : {}))));
      return real(u, o); }; })()`);
  await js(`window.__showPane('repos')`);
  await until(LIST, 'the session list');
  await sleep(700);
});
after(async () => {
  await close();
  if (hub) await hub.stop();
  if (supa) supa.close();
});

test('a send that fails after the view was left puts the words back when it is next opened', opts, async () => {
  await enter('s1', 'Session 1');
  await type('do not lose me');
  await tap('.sv-send');
  await until('window.__sent.length === 1', 'the send');
  await leave();
  await js('window.__reply(false)');
  await enter('s2', 'Session 2');
  assert.equal(await js(`document.querySelector('.sv-text').value`), '', 'not into another session');
  await leave();
  await enter('s1', 'Session 1');
  assert.equal(await js(`document.querySelector('.sv-text').value`), 'do not lose me');
  await tap('.sv-send');
  await until('window.__sent.length === 2', 'the resend');
  const ids = await js('window.__sent.map((b) => b.client_msg_id)');
  assert.equal(ids[0], ids[1], 'one message, so a lost answer cannot type it twice');
  await js('window.__reply(true)');
  await until(`document.querySelector('.sv-text').value === ''`, 'the box clearing');
});

test('a message waits for its pictures, and one picked meanwhile stays in the tray', opts, async () => {
  await js('window.__sent = []');
  await pick(2);
  await until(`document.querySelectorAll('.sv-shot').length === 2 && window.__up.length === 1`, 'both in the tray');
  await type('look');
  await tap('.sv-send');
  await sleep(100);
  assert.equal(await js('window.__sent.length'), 0, 'nothing goes without its pictures');
  await js('window.__up[0](true)');
  await until('window.__up.length === 2', 'the second upload');
  await js('window.__up[1](true)');
  await until('window.__sent.length === 1', 'the send');
  assert.deepEqual(await js(sent), [['look', ['p1.jpg', 'p2.jpg']]]);
  await pick(1);
  await js('window.__reply(true)');
  await until(`document.querySelectorAll('.sv-shot').length === 1`, 'only the later picture left');
  await until('window.__up.length === 3', 'its upload');
  await js('window.__up[2](true)');
});

test('leaving while a picture goes up still sends the message', opts, async () => {
  await js(`window.__sent = []; window.__up = []; document.querySelector('.sv-shot-x').click()`);
  await pick(1);
  await until('window.__up.length === 1', 'the upload');
  await type('with a picture');
  await tap('.sv-send');
  await leave();
  await js('window.__up[0](true)');
  await until('window.__sent.length === 1', 'the send');
  assert.equal(await js('window.__sent[0].attachments.length'), 1);
  await js('window.__reply(true)');
});

test('a picture that fails to upload stops the send and keeps the words', opts, async () => {
  await js('window.__sent = []; window.__up = []');
  await enter('s1', 'Session 1');
  await pick(1);
  await until('window.__up.length === 1', 'the upload');
  await type('see this');
  await tap('.sv-send');
  await js('window.__up[0](false)');
  await until(`document.querySelector('.sv-status').textContent !== ''`, 'the failure showing');
  assert.equal(await js('window.__sent.length'), 0);
  assert.equal(await js(`document.querySelector('.sv-text').value`), 'see this');
});
