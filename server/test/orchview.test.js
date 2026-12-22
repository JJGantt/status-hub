'use strict';
// The orchestrator's row on the phone opens the SAME view a session's row does: same parts in the same
// places, the same ways out. The real hub's page in a real headless Chrome at phone size, driven by touch
// over CDP. Skipped where no Chrome is installed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, touch, tap, open, close } = require('./phonepage');

let supa, hub;
async function swipeRight() {
  await touch('touchStart', 60, 300);
  for (let x = 80; x <= 320; x += 40) await touch('touchMove', x, 302);
  await touch('touchEnd');
}
const LIST = `!!document.querySelector('#repospane .sessions li.orch') && !document.querySelector('.sv')`;
const OPEN = `document.querySelector('.sv-title') && document.querySelector('.sv-title').textContent`;
// Every fixed part of the view, and where it is.
const LAYOUT = `Object.fromEntries(['.sv','.sv-bar','.sv-back','.sv-title','.sv-speak','.sv-body','.sv-input','.sv-mic','.sv-clip','.sv-text','.sv-send'].map((s)=>{
  const r=document.querySelector(s).getBoundingClientRect();return [s,[r.x,r.y,r.height].map(Math.round)]}))`;

before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  const now = Date.now(), at = (min) => new Date(now - min * 60000).toISOString();
  supa.tables.desk_sessions = [{ id: 's1', claude_session_id: 'c1', status: 'resident', worker: 'desk', label: 'A session',
    started: at(30), active_at: at(5), reply_at: at(5), last_reply: 'done', last_prompt: 'do it' }];
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1 }, pins: [], focus: null });
  // Newest first: the fake does not sort. As many rows as the view ever asks for at once.
  supa.tables.voice_messages = Array.from({ length: 100 }, (_, i) => ({ id: 'm' + i, request_id: 'r' + (i >> 1), focus: 'hub',
    role: i % 2 ? 'user' : 'assistant', text: (i % 2 ? 'question ' : 'answer ') + (i >> 1), created_at: at(i + 1) }));
  hub = await h.startHub(supa);
  await open(hub);
  await js(`window.__showPane('repos')`);
  await until(LIST, 'the session list');
  await sleep(700);   // the pane's smooth scroll
});
after(async () => {
  await close();
  if (hub) await hub.stop();
  if (supa) supa.close();
});

test('it opens the session view: every part where a session has it, on the newest message', opts, async () => {
  await tap('li.sess[data-id="s1"]');
  await until(`${OPEN} === 'A session'`, 'the session opening');
  const session = await js(LAYOUT);
  await swipeRight();
  await until(LIST, 'a swipe closing the session');
  await tap('li.sess.orch');
  await until(`${OPEN} === 'Orchestrator' && document.querySelector('.sv-body').textContent.includes('answer 0')`, 'the orchestrator opening');
  assert.deepEqual(await js(LAYOUT), session);
  assert.equal(await js(`document.getElementById('ph-chat').classList.contains('open')`), false);
  assert.ok(await js(`(()=>{const b=document.querySelector('.sv-body');return b.scrollHeight-b.scrollTop-b.clientHeight<8})()`), 'rests on the newest');
  assert.ok(supa.tables.app_settings.some((r) => r.key === 'orch_seen_at'), 'opening it reads it');
});

test('a swipe and the back button both return to the list', opts, async () => {
  await swipeRight();
  await until(LIST, 'a swipe closing the orchestrator');
  await tap('li.sess.orch');
  await until(`${OPEN} === 'Orchestrator'`, 'opening again');
  await tap('.sv-back');
  await until(LIST, 'the back button');
});

test('opening and sending show within 100 ms with a network that never answers', opts, async () => {
  await js(`(()=>{ window.__fetch = window.fetch; window.__posts = [];
    window.fetch = (u, o) => { if (o && o.body) window.__posts.push([String(u), o.body]); return new Promise(() => {}); };
    window.__took = (sel, ok) => new Promise((done) => { let t0 = 0;
      document.addEventListener('pointerdown', () => { t0 = performance.now(); }, { once: true, capture: true });
      const o = new MutationObserver(() => { if (t0 && ok()) { o.disconnect(); done(performance.now() - t0); } });
      o.observe(document.getElementById('repospane'), { childList: true, subtree: true }); }); })()`);
  await js(`void (window.__t = window.__took('', () => !!document.querySelector('.sv-reply')))`);
  await tap('li.sess.orch');
  const opened = await js('window.__t');
  assert.ok(opened < 100, `opened in ${opened} ms`);
  await js(`document.querySelector('.sv-text').value = 'typed here'`);
  await js(`void (window.__t = window.__took('', () => /typed here/.test(document.querySelector('.sv-body').textContent)))`);
  await tap('.sv-send');
  await tap('.sv-send');
  const sent = await js('window.__t');
  assert.ok(sent < 100, `sent in ${sent} ms`);
  await until(`window.__posts.some((p) => p[0] === '/api/voice-text')`, 'the words going to the hub');
  assert.deepEqual(await js(`window.__posts.filter((p) => /voice-text|followup/.test(p[0])).map((p) => [p[0], JSON.parse(p[1]).text])`),
    [['/api/voice-text', 'typed here']], 'one command to the hub, never a session follow-up');
  await js('window.fetch = window.__fetch');
});
