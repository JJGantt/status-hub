'use strict';
// An incident session that is his (he answered it, or its agent escalated a decision to him): the hub's
// list says so, and the phone's page puts it under Sessions, drawn as an incident, with the agent's answer.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, js, until, tap, open, close } = require('./phonepage');

const at = (min) => new Date(Date.now() - min * 60000).toISOString();
const row = (id, min, extra = {}) => ({ id, claude_session_id: 'c-' + id, status: 'evicted', worker: 'desk', repo: 'health', label: id,
  started: at(900), active_at: at(min), reply_at: at(min), last_reply: 'answer of ' + id, last_prompt: 'p', ...extra });
const inc = (id, min, extra) => row(id, min, { label: 'Incident: phone: ' + id, summary: 'What broke in ' + id, ...extra });
let supa, hub;

before(async () => {
  supa = await h.fakeSupabase();
  supa.tables.desk_sessions = [
    row('own', 5), inc('run', 4), inc('his', 3, { surfaced_at: at(3) }),
    // Answered, then resumed under a new row that carries no stamp of its own.
    inc('old', 60, { claude_session_id: 'c-resumed', surfaced_at: at(60), status: 'transferred' }), inc('resumed', 2, { summary: null }),
    ...Array.from({ length: 30 }, (_, i) => inc('many' + i, 100 + i)),
    inc('late-his', 200, { surfaced_at: at(200) }),
  ];
  supa.rpc.desk_sessions_state = () => ({ pins: [], focus: null,
    numbers: Object.fromEntries(supa.tables.desk_sessions.filter((r) => r.id !== 'old').map((r, i) => [r.id, i + 1])) });
  hub = await h.startHub(supa);
});
after(async () => { if (CHROME) await close(); if (hub) await hub.stop(); if (supa) supa.close(); });

test('the list marks it his on every row of the conversation, names what broke, and says what the agent answered', async () => {
  const s = await (await hub.req('/api/sessions', { headers: { 'X-Hub-Token': h.DEVICE_TOKEN } })).json();
  const by = Object.fromEntries(s.evicted.map((r) => [r.id, r]));
  assert.deepEqual([by.his.incident, by.his.mine, by.his.sum, by.his.say], [true, true, 'What broke in his', 'answer of his']);
  assert.deepEqual([by.resumed.mine, by.resumed.sum], [true, 'What broke in old'], 'a resume keeps both');
  assert.deepEqual([by.run.incident, by.run.mine, by.run.say], [true, false, 'What broke in run']);
  assert.equal(by.own.mine, false);
  assert.ok(by['late-his'], 'a burst of incidents does not push it out of the list');
});

test('the phone lists it under Sessions on the red ground, and under Incidents only the others', opts, async () => {
  await open(hub);
  await js(`window.__showPane('repos')`);
  await until(`!!document.querySelector('li.sess[data-id="his"]')`, 'the incident he answered under Sessions');
  const ids = () => js(`[...document.querySelectorAll('li.sess[data-id]')].map((x)=>x.dataset.id).sort()`);
  assert.deepEqual(await ids(), ['his', 'late-his', 'own', 'resumed']);
  const ground = (id) => js(`getComputedStyle(document.querySelector('li.sess[data-id="${id}"]')).backgroundColor`);
  assert.equal(await ground('his'), 'rgb(56, 22, 20)');
  assert.notEqual(await ground('own'), 'rgb(56, 22, 20)');
  const text = await js(`document.querySelector('li.sess[data-id="his"]').textContent`);
  assert.match(text, /What broke in his.*answer of his/);
  // The pane has slid into place, so the tap lands on the tab.
  await until(`(()=>{const r=document.querySelector('.sess-tab[data-tab=inc]').getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,e=document.elementFromPoint(x,y);return !!e&&!!e.closest('.sess-tab[data-tab=inc]')})()`, 'the tab under the finger');
  await tap('.sess-tab[data-tab=inc]');
  await until(`!!document.querySelector('li.sess[data-id="run"]')`, 'the Incidents tab');
  assert.ok(!(await ids()).some((id) => ['his', 'late-his', 'resumed', 'own'].includes(id)));
});
