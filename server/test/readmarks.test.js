'use strict';
// When a session in the phone's list reads as unread. The rule (public/readmarks.js), and the real page in a
// real headless Chrome: a reply shown in the open view is read, including one that lands while it is open,
// and only a newer one makes the session unread again.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, tap, open, close } = require('./phonepage');

const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/readmarks.js'), 'utf8')));
const T = (s) => new Date(Date.UTC(2026, 11, 9, 12, 0, s)).toISOString();
const list = (at) => ({ resident: [{ id: 'r', claude_session_id: 'c', unread: true, reply_at: at }], evicted: [] });

test('a read reply stays read in a stale payload, a newer one is unread, a refused mark comes back', async () => {
  const { readMarks, newestReply } = await load();
  const m = readMarks(), at = newestReply([{ kind: 'reply', at: T(5) }, { kind: 'tool', at: T(9) }], T(1));
  assert.equal(at, Date.parse(T(5)));
  assert.equal(m.note('c', at), true);
  assert.equal(m.note('c', at), false, 'told once');
  assert.equal(m.filter(list(T(5))).resident[0].unread, false);
  assert.equal(m.filter(list(T(6))).resident[0].unread, true);
  m.undo('c', at);
  assert.equal(m.filter(list(T(5))).resident[0].unread, true);
});

let supa, hub;
const now = Date.now(), ago = (s) => new Date(now - s * 1000).toISOString();
const auth = { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' };
const sess = () => supa.tables.desk_sessions[0];
const LIST = `!!document.querySelector('#repospane li.sess[data-id="s1"]') && !document.querySelector('.sv')`;
const UNREAD = `document.querySelector('#repospane li.sess[data-id="s1"]').classList.contains('unread')`;
const settled = async (ok, what) => { for (let i = 0; i < 100; i++) { if (ok()) return; await sleep(50); } assert.fail(what); };
// A reply finishing: its row written by the host, and the frame that tells every page.
async function reply(at) {
  Object.assign(sess(), { reply_at: at, active_at: at, last_reply: 'reply ' + at });
  await hub.req('/api/sessions/seen', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'none' }) });   // a push, marking nothing
}

before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  supa.tables.desk_sessions = [{ id: 's1', claude_session_id: 'c1', status: 'resident', worker: 'desk', label: 'A session',
    started: ago(900), active_at: ago(600), reply_at: ago(600), last_reply: 'done', last_prompt: 'do it' }];
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1 }, pins: [], focus: null });
  hub = await h.startHub(supa);
  await open(hub);
  await js(`window.__showPane('repos')`);
  await until(LIST, 'the session list');
  await sleep(700);   // the pane's smooth scroll
});
after(async () => { await close(); if (hub) await hub.stop(); if (supa) supa.close(); });

test('a reply that lands while the session is open is read, and stays read on backing out', opts, async () => {
  assert.equal(await js(UNREAD), true);
  await tap('li.sess[data-id="s1"]');
  await until(`!!document.querySelector('.sv')`, 'the session opening');
  await settled(() => sess().seen_at === ago(600), 'opening it reads it');
  // Ahead of the hub's clock, as a host's can be.
  const landed = ago(-60);
  await reply(landed);
  await settled(() => sess().seen_at === landed, 'the reply read as it lands');
  await tap('.sv-back');
  await until(LIST, 'the list');
  assert.equal(await js(UNREAD), false, 'the first paint of the list');
  await sleep(500);
  assert.equal(await js(UNREAD), false, 'and once the hub has answered');
});

test('a newer reply after leaving makes it unread again', opts, async () => {
  await reply(ago(-120));
  await until(UNREAD, 'the new reply marked unread');
});

test('a session left open behind another pane is read only when its pane is back in view', opts, async () => {
  await tap('li.sess[data-id="s1"]');
  await settled(() => sess().seen_at === ago(-120), 'opening it reads it');
  await js(`document.getElementById('repospane').closest('.pane').parentElement.scrollTo({ left: innerWidth, behavior: 'instant' })`);
  await sleep(500);
  await reply(ago(-180));
  await sleep(700);
  assert.equal(sess().seen_at, ago(-120));
  await js(`window.__showPane('repos')`);
  await settled(() => sess().seen_at === ago(-180), 'read once in view');
});
