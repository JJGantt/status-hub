'use strict';
// What reads as unread in the session list. Read and hidden belong to the CONVERSATION: a resume or a move
// writes a new desk_sessions row for the same conversation with the old reply's time and no read stamp,
// and the reply must stay read. And the orchestrator's own conversation heads the list as a row of its own.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

let supa, hub;
const at = (min) => new Date(Date.UTC(2026, 11, 9, 12, min)).toISOString();
const row = (id, conv, extra) => ({ id, claude_session_id: conv, status: 'evicted', worker: 'desk', label: id,
  started: at(0), active_at: at(10), reply_at: at(10), last_reply: 'r', last_prompt: 'p', ...extra });
const list = async () => (await hub.req('/api/sessions', { headers: { 'X-Hub-Token': h.DEVICE_TOKEN } })).json();

before(async () => {
  supa = await h.fakeSupabase();
  supa.tables.desk_sessions = [
    // read on its first row, then resumed: the new row carries the same reply and no seen_at
    row('a-old', 'conv-a', { seen_at: at(20) }),
    row('a-new', 'conv-a', { status: 'resident', started: at(30), active_at: at(30) }),
    // resumed and answered again since it was read: unread
    row('b-old', 'conv-b', { seen_at: at(20) }),
    row('b-new', 'conv-b', { status: 'resident', started: at(30), active_at: at(40), reply_at: at(40) }),
    // hidden on its first row, resumed with nothing new: still hidden
    row('c-old', 'conv-c', { hidden_at: at(20) }),
    row('c-new', 'conv-c', { started: at(15), active_at: at(10) }),
  ];
  supa.tables.voice_messages = [
    { id: 'm1', focus: 'hub', role: 'user', text: 'a question', created_at: at(50) },
    { id: 'm2', focus: 'hub', role: 'assistant', text: 'the   answer', created_at: at(51) },
    { id: 'm3', focus: 'mac', role: 'assistant', text: 'not the hub', created_at: at(55) },
  ];
  supa.tables.app_settings = [{ key: 'orch_seen_at', value: at(45) }];
  const numbers = { 'a-new': 1, 'b-new': 2, 'c-new': 3 };
  supa.rpc.desk_sessions_state = () => ({ numbers, pins: [], focus: null });
  hub = await h.startHub(supa);
});
after(async () => { await hub.stop(); supa.close(); });

test('read and hidden stamps carry across every row of a conversation', async () => {
  const s = await list();
  const by = Object.fromEntries([...s.resident, ...s.evicted].map((r) => [r.id, r]));
  assert.equal(by['a-new'].unread, false);
  assert.equal(by['b-new'].unread, true);
  assert.ok(!by['c-new']);
});

test('the orchestrator row: its newest line, unread until the chat is opened', async () => {
  const o = (await list()).orchestrator;
  assert.equal(o.id, 'orchestrator');
  assert.equal(o.say, 'the answer');
  assert.equal(o.unread, true);
  const r = await hub.req('/api/sessions/seen', { method: 'POST', headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'orchestrator' }) });
  assert.equal(r.status, 200);
  assert.equal((await list()).orchestrator.unread, false);
});
