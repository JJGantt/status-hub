'use strict';
// The session list every surface draws (/api/sessions): which rows it carries, what each says, and that
// building it reads the long reply and prompt only for the rows it sends — the list is rebuilt on every
// session change, and reading every row's text made each build several megabytes.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

let supa, hub;
const get = async (p) => (await hub.req(p, { headers: { 'X-Hub-Token': h.DEVICE_TOKEN } })).json();

const at = (min) => new Date(Date.UTC(2026, 11, 9, 12, min)).toISOString();
const row = (id, status, min, extra = {}) => ({
  id, status, worker: 'desk', label: id, claude_session_id: `c-${id}`, active_at: at(min), started: at(0),
  last_reply: `reply of ${id} ` + 'x'.repeat(5000), last_prompt: `prompt of ${id}`, prompt: 'p'.repeat(5000), ...extra,
});

before(async () => {
  supa = await h.fakeSupabase();
  const rows = [row('live1', 'resident', 59, { working: false })];
  for (let i = 0; i < 40; i++) rows.push(row(`park${i}`, 'evicted', 58 - i));
  rows.push(row('pinned-old', 'evicted', 1));
  rows.push(row('quiet', 'evicted', 57, { last_reply: null, last_prompt: 'just a prompt' }));
  supa.tables.desk_sessions = rows;
  const numbers = Object.fromEntries(rows.map((r, i) => [r.id, i + 1]));
  supa.rpc.desk_sessions_state = () => ({ numbers, pins: ['pinned-old'], focus: { session_id: 'live1', pinned: false } });
  hub = await h.startHub(supa);
});
after(async () => { await hub.stop(); supa.close(); });

describe('the session list (/api/sessions)', () => {
  test('running sessions, the 25 most recent parked plus any pinned, and the parked total', async () => {
    const s = await get('/api/sessions');
    assert.deepEqual(s.resident.map((r) => r.id), ['live1']);
    assert.equal(s.parked_total, 42);
    const ids = s.evicted.map((r) => r.id);
    assert.equal(ids.length, 26);
    assert.ok(ids.includes('pinned-old'));
    assert.ok(!ids.includes('park39'));
  });

  test('each row says what it last said, falling back to its prompt; running rows carry the whole reply', async () => {
    const s = await get('/api/sessions');
    assert.match(s.resident[0].say, /^reply of live1 x+$/);
    assert.equal(s.resident[0].last_reply.length, 'reply of live1 '.length + 5000);
    assert.equal(s.evicted.find((r) => r.id === 'quiet').say, 'just a prompt');
    assert.match(s.evicted.find((r) => r.id === 'park3').say, /^reply of park3/);
  });

  test('?parked=all carries every parked row, each with its line', async () => {
    const s = await get('/api/sessions?parked=all');
    assert.equal(s.evicted.length, 42);
    assert.ok(s.evicted.every((r) => typeof r.say === 'string' && r.say.length > 0));
  });

  test('the text is read only for the rows sent, and never the dispatched prompt', async () => {
    supa.reads.length = 0;
    await get('/api/sessions');
    const reads = supa.reads.filter((r) => r.startsWith('desk_sessions?'));
    const all = reads.filter((r) => !/[?&]id=in\./.test(r));
    assert.ok(all.length >= 1);
    for (const r of all) assert.doesNotMatch(decodeURIComponent(r), /select=\*|last_reply|last_prompt|[,=]prompt\b/, r);
    const text = reads.filter((r) => /[?&]id=in\./.test(r)).map((r) => decodeURIComponent(r).match(/id=in\.\(([^)]*)\)/)[1].split(',')).flat();
    assert.equal(text.length, 27);
    assert.ok(!text.includes('park39'));
  });
});
