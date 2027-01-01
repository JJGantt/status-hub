'use strict';
// The agents a session started: the hub's list of each (routes/agents.js) and their rows in the session's
// conversation on the phone (public/cards/agents.js), in a real headless Chrome driven by touch.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { opts, sleep, js, until, tap, open, close, CHROME } = require('./phonepage');

let supa, hub;
const at = (min) => new Date(Date.now() - min * 60000).toISOString();
const post = async (p, body) => {
  const r = await hub.req(p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Token': h.DEVICE_TOKEN }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const get = async (p, on = hub) => (await on.req(p, { headers: { 'X-Hub-Token': h.DEVICE_TOKEN } })).json();
const steps = (from, n, text = 'step') => Array.from({ length: n }, (_, i) => ({ n: from + i, state: 'tool', text: `Bash {"command":"${text} ${from + i}"}` }));
const agent = (id, o = {}) => ({ id, call: 'toolu_' + id, parent: null, label: 'Agent ' + id, state: 'running', started: at(41), ended: null, ...o });
const send = (id, events, total, o, session = 's1') => post('/api/session-agent', { session, total, events, agent: agent(id, o) });

before(async () => {
  supa = await h.fakeSupabase();
  supa.tables.session_agents = [];
  supa.tables.session_events = [];
  supa.tables.desk_sessions = [
    { id: 's1', claude_session_id: 'c1', status: 'resident', worker: 'desk', label: 'With agents', started: at(90), active_at: at(5), reply_at: at(5), last_reply: 'Handed over.', bg_agents: ['Agent live', 'Agent unheard'] },
    { id: 's2', claude_session_id: 'c2', status: 'resident', worker: 'desk', label: 'Another', started: at(90), active_at: at(9) },
    { id: 's3', claude_session_id: 'c3', status: 'evicted', worker: 'desk', label: 'Parked', started: at(90), active_at: at(9) }];
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1, s2: 2, s3: 3 }, pins: [], focus: null });
  hub = await h.startHub(supa);
});
after(async () => { await close(); if (hub) await hub.stop(); supa.close(); });

describe("an agent's list on the hub", () => {
  test('takes what it is missing, says how far it goes, and never takes a step twice', async () => {
    assert.deepEqual((await send('h1', [], 3, {}, 's2')).json, { have: 0 });
    assert.deepEqual((await send('h1', steps(1, 3), 3, {}, 's2')).json, { have: 3 });
    assert.deepEqual((await send('h1', steps(2, 3), 4, {}, 's2')).json, { have: 4 });
    const d = await get('/api/agents/h1/events');
    assert.deepEqual(d.events.map((e) => [e.seq, e.text]), steps(1, 4).map((e, i) => [i + 1, e.text]));
    assert.equal(d.more, false);
    assert.deepEqual((await get('/api/agents/h1/events?since=3')).events.map((e) => e.seq), [4]);
  });
  test('refuses steps that skip one, and answers where it stands', async () => {
    assert.deepEqual((await send('h1', steps(9, 2), 10, {}, 's2')).json, { have: 4 });
    assert.equal((await get('/api/agents/h1/events')).events.length, 4);
  });
  test('refuses what is not an agent', async () => {
    assert.equal((await post('/api/session-agent', { session: 's2', agent: { id: '../x', state: 'running' } })).status, 400);
    assert.equal((await post('/api/session-agent', { session: 's2', agent: { id: 'x', state: 'odd' } })).status, 400);
    assert.equal((await hub.req('/api/agents/h1/events')).status, 401);
  });
  test("its steps are not its session's: no event, no reply, nothing unread", async () => {
    const d = await get('/api/sessions/s2');
    assert.ok(!d.events.some((e) => /step/.test(e.text)));
    assert.deepEqual(d.agents.map((a) => [a.id, a.state, a.call, a.last.text]), [['h1', 'running', 'toolu_h1', 'Bash {"command":"step 4"}']]);
    const row = (await get('/api/sessions')).resident.find((r) => r.id === 's2');
    assert.ok(!row.unread && !row.working);
  });
  test('an agent of a session that is no longer running has stopped', async () => {
    await send('h3', steps(1, 1), 1, {}, 's3');
    assert.equal((await get('/api/sessions/s3')).agents[0].state, 'stopped');
  });
  test('a restarted hub has the agents, and goes on from where its list was', async () => {
    await sleep(300);   // the saves
    const two = await h.startHub(supa);
    try {
      assert.deepEqual((await get('/api/sessions/s2', two)).agents.map((a) => [a.id, a.label, a.state]), [['h1', 'Agent h1', 'running']]);
      const r = await two.req('/api/session-agent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Token': h.DEVICE_TOKEN },
        body: JSON.stringify({ session: 's2', total: 4, events: [], agent: agent('h1') }) });
      assert.deepEqual(await r.json(), { have: 4 });
    } finally { await two.stop(); }
  });
  test('the call that started one keeps its own id in the conversation', async () => {
    await post('/api/session-activity', { session: 's2', turn: 't1', n: 1, state: 'said', text: 'Go' });
    await post('/api/session-activity', { session: 's2', turn: 't1', n: 2, state: 'tool', text: 'Agent {}', call: 'toolu_h1' });
    assert.equal((await get('/api/sessions/s2')).events.at(-1).id, 'toolu_h1');
  });
});

const row = (id) => `document.querySelector('[data-agent="${id}"]')`;
const box = (id) => `document.querySelector('[data-agent="${id}"] > .sv-ag-b')`;
const head = (id) => `[data-agent="${id}"] > .sv-ag-h`;
const atEnd = (e) => `(()=>{const b=${e};return b.scrollHeight-b.scrollTop-b.clientHeight<8})()`;

describe('its row in the session on the phone', opts, () => {
  before(async () => {
    if (!CHROME) return;
    let n = 0;
    const turn = (state, text, more = {}) => post('/api/session-activity', { session: 's1', turn: 'x1', n: ++n, state, text, ...more });
    await turn('said', 'Do the work');
    for (let i = 0; i < 12; i++) await turn('text', 'Looking at part ' + i);
    await turn('tool', 'Agent {"description":"Agent done"}', { call: 'toolu_done' });
    await turn('tool', 'Agent {"description":"Agent live"}', { call: 'toolu_live' });
    await turn('text', 'Both are going');
    await post('/api/session-activity', { session: 's1', turn: 'x1', n: ++n, state: 'done', text: 'Handed over.', reply: 'Handed over.', at: at(5) });
    await send('done', [{ n: 1, state: 'said', text: 'The task' }, ...steps(2, 3), { n: 5, state: 'reply', text: 'All **good**' }], 5, { state: 'done', started: at(50), ended: at(2) });
    await send('live', steps(1, 200), 400);
    await send('live', steps(201, 200), 400);
    await sleep(300);
    await open(hub);
    await js(`window.__showPane('repos')`);
    await until(`!!document.querySelector('li.sess[data-id="s1"]')`, 'the list');
    await sleep(700);
    await tap('li.sess[data-id="s1"]');
    await until(`!!${row('live')}`, 'the session with its agents');
  });

  test('a running one is under the reply with its last step; a finished one stands where it was started', async () => {
    const keys = await js(`[...document.querySelector('.sv-body').children].map((n)=>n.dataset.agent||n.className+':'+n.textContent)`);
    const i = keys.indexOf('done');
    assert.match(keys[i - 1], /Looking at part 11/);
    assert.match(keys[i + 1], /Both are going/);
    assert.match(keys[i + 2], /Handed over/);
    assert.equal(keys[i + 3], 'live');
    assert.match(await js(`${row('live')}.textContent`), /Agent live41 min.*step 400/);
    assert.match(await js(`${row('done')}.textContent`), /Agent done48 min$/);
    assert.equal(await js(`${row('live')}.classList.contains('live') && !${row('done')}.classList.contains('live')`), true);
    // One the hub has heard nothing from still has the machine's own line.
    assert.match(keys[i + 4], /sv-bg.*Agent unheard/);
    assert.ok(!/Agent live/.test(keys[i + 4]));
  });

  test('a tap opens it in place on its newest step, wholly on screen, and older steps come as it is scrolled up', async () => {
    await tap(head('live'));
    await until(`${box('live')} && ${box('live')}.querySelectorAll('.sv-tool').length === 150`, 'its newest steps');
    assert.ok(await js(atEnd(box('live'))));
    assert.ok(await js(`(()=>{const r=${row('live')}.getBoundingClientRect(),b=document.querySelector('.sv-body').getBoundingClientRect();return r.top>=b.top-1&&r.bottom<=b.bottom+1})()`));
    await js(`void (${box('live')}.scrollTop = 40)`);
    await until(`${box('live')}.querySelectorAll('.sv-tool').length >= 300`, 'older steps');
    assert.ok(await js(`${box('live')}.scrollTop > 500`), 'what was on screen stays there');
    await js(`void (${box('live')}.scrollTop = 0)`);
    await until(`${box('live')}.querySelectorAll('.sv-tool').length === 400`, 'the first step');
    assert.match(await js(`${box('live')}.querySelector('.sv-tool').textContent`), /step 1"/);
  });

  test('open, it follows new steps at its end and holds still when scrolled up, and neither moves the conversation', async () => {
    const top = () => js(`document.querySelector('.sv-body').scrollTop`);
    const was = await top();
    await js(`void (${box('live')}.scrollTop = 300)`);
    await sleep(100);
    const held = await js(`${box('live')}.scrollTop`);
    await send('live', steps(401, 1), 401);
    await until(`/step 401/.test(${box('live')}.textContent)`, 'the new step');
    assert.equal(await js(`${box('live')}.scrollTop`), held);
    await js(`void (${box('live')}.scrollTop = 1e6)`);
    await sleep(100);
    await send('live', steps(402, 1), 402);
    await until(`/step 402/.test(${box('live')}.textContent)`, 'the next step');
    assert.ok(await js(atEnd(box('live'))));
    assert.equal(await top(), was);
  });

  test("the session's own next turn leaves an open box and its scroll alone", async () => {
    await js(`void (${box('live')}.scrollTop = 700)`);
    await js(`void (window.__box = ${box('live')}, window.__y = window.__box.getBoundingClientRect().y)`);
    await post('/api/session-activity', { session: 's1', turn: 'x2', n: 1, state: 'said', text: 'And another thing' });
    await post('/api/session-activity', { session: 's1', turn: 'x2', n: 2, state: 'tool', text: 'Bash {}' });
    await post('/api/session-activity', { session: 's1', turn: 'x2', n: 3, state: 'done', text: 'Noted.', reply: 'Noted.', at: at(0) });
    await until(`/Noted/.test(document.querySelector('.sv-body').textContent) && !document.querySelector('.sv-body > .sv-working')`, 'the turn');
    assert.equal(await js(`window.__box === ${box('live')} && window.__box.isConnected`), true);
    assert.equal(await js(`window.__box.scrollTop`), 700);
    // The line under it goes while a turn runs, and the page's end with it: one line, and no more.
    const moved = await js(`Math.round(Math.abs(window.__box.getBoundingClientRect().y - window.__y))`);
    assert.ok(moved <= 32, `moved ${moved} px on screen`);
  });

  test("an agent's own agent is a row in its box", async () => {
    // Steps land after he scrolled to the end and before the browser has said so: the view follows them all the same.
    await sleep(100);
    await js(`void (window.__hold = (e) => e.stopImmediatePropagation(), window.addEventListener('scroll', window.__hold, true), ${box('live')}.scrollTop = 1e6)`);
    await send('live', [{ n: 403, state: 'tool', text: 'Agent {}', call: 'toolu_kid' }], 403);
    await send('kid', steps(1, 2, 'inner'), 2, { parent: 'live' });
    await until(`!!${box('live')}.querySelector('[data-agent="kid"]')`, 'the nested row');
    assert.ok(await js(atEnd(box('live'))), 'it is on screen');
    await js(`window.removeEventListener('scroll', window.__hold, true)`);
    await tap(head('kid'));
    await until(`${box('kid')} && /inner 2/.test(${box('kid')}.textContent)`, 'the nested steps');
    await send('kid', [], 2, { parent: 'live', state: 'done', ended: at(0) });
    await until(`!${row('kid')}.classList.contains('live')`, 'the nested one ending');
    await tap(head('kid'));
    await until(`!${box('kid')}`, 'it closing');
  });

  test('ended while open it stays open with its report; closed, it goes to where it was started', async () => {
    await send('live', [{ n: 404, state: 'reply', text: 'The report' }], 404, { state: 'done', ended: at(0) });
    await until(`!${row('live')}.classList.contains('live') && /The report/.test(${box('live')}.textContent)`, 'the end');
    await tap(head('live'));
    await until(`!${box('live')}`, 'it closing');
    assert.equal(await js(`${row('live')}.previousElementSibling.dataset.agent`), 'done');
  });

  test('a tap shows within 100 ms with a network that never answers, and quick taps all count', async () => {
    await js(`void ${row('done')}.scrollIntoView()`);
    await sleep(200);
    await js(`(()=>{ window.__fetch = window.fetch; window.fetch = () => new Promise(() => {});
      window.__took = new Promise((done) => { let t0 = 0; document.addEventListener('pointerdown', () => { t0 = performance.now(); }, { once: true, capture: true });
        new MutationObserver((_, o) => { if (t0 && ${box('done')}) { o.disconnect(); done(performance.now() - t0); } }).observe(${row('done')}, { subtree: true, childList: true }); }); })()`);
    try {
      await tap(head('done'));
      const ms = await js('window.__took');
      assert.ok(ms < 100, `opened in ${ms} ms`);
      assert.ok(await js(`!!${box('done')}.querySelector('.ai-caret')`), 'shows it is being read');
      for (let i = 0; i < 4; i++) await tap(head('done'));
      assert.equal(await js(`!!${box('done')}`), true, 'five taps leave it open');
    } finally { await js('window.fetch = window.__fetch'); }
  });

  test('a read that failed offers Retry, which reads it', async () => {
    await tap('.sv-back');
    await until(`!!document.querySelector('li.sess[data-id="s1"]')`, 'the list');
    await tap('li.sess[data-id="s1"]');
    await until(`!!${row('done')}`, 'the session');
    await js(`void (window.fetch = () => Promise.reject(new Error('down')))`);
    await js(`void ${row('done')}.scrollIntoView()`);
    await sleep(200);
    await tap(head('done'));
    await until(`!!document.querySelector('.sv-ag-retry')`, 'Retry');
    await js('window.fetch = window.__fetch');
    await tap('.sv-ag-retry');
    await until(`/The task/.test(${box('done')}.textContent) && ${box('done')}.querySelector('.sv-reply strong').textContent === 'good'`, 'its transcript');
  });
});
