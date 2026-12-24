'use strict';
// A follow-up spoken into the watch reaches its session once the hub has the clip, whether or not the
// watch gets to make its second request (/api/voice-command?dry=1&session=, routes/sessions.js deliverDictation).
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const h = require('./harness');

const WORDS = 'watch that thread for an answer';
let supa, hub, consumer;
let answer = 'done', answerAfter = 0;

before(async () => {
  supa = await h.fakeSupabase();
  hub = await h.startHub(supa, { GROQ_API_KEY: 'unused', FAKE_WORDS: WORDS, DESK_CONFIRM_MS: '400',
                                 NODE_OPTIONS: `--require ${path.join(__dirname, 'fakegroq.js')}` });
  consumer = setInterval(() => {
    for (const c of supa.tables.desk_commands || []) {
      if (c.answered) continue;
      c.status = c.status || 'pending';
      c.firstSeen = c.firstSeen || Date.now();
      if (Date.now() - c.firstSeen < answerAfter) continue;
      Object.assign(c, { answered: true, status: answer, detail: answer === 'done' ? 'sent' : 'boom' });
    }
  }, 20);
});
after(async () => { clearInterval(consumer); await hub.stop(); supa.close(); });
beforeEach(() => {
  answer = 'done'; answerAfter = 0;
  supa.tables.desk_commands = [];
  supa.tables.desk_dead_letters = [];
  supa.tables.worker_presence = [{ worker: 'desk', last_seen: new Date().toISOString(), info: {} }];
  supa.tables.desk_sessions = [{ id: 'mac-live1', worker: 'desk', status: 'resident', working: false,
                                 claude_session_id: 'c0ffee00-aaaa-bbbb-cccc-000000000001', repo: 'proj', label: 'proj' }];
});

const speak = async (query) => (await hub.req(`/api/voice-command?dry=1&source=watch-cmd&${query}`, { method: 'POST',
  headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'audio/mp4' }, body: 'clip bytes' })).json();
const post = async (msg) => {
  const r = await hub.req('/api/sessions/followup', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Token': h.DEVICE_TOKEN },
    body: JSON.stringify({ id: 'mac-live1', text: WORDS, client_msg_id: msg }) });
  return { status: r.status, json: await r.json() };
};
const prompts = () => supa.tables.desk_commands.map((c) => [c.kind, c.payload.prompt, c.payload.msg]);
// The hub is done with a delivery once a request carrying its id is answered.
const settled = post;
const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

test('the words are typed into the session with no second request from the watch', async () => {
  const r = await speak('client_msg_id=w-1&session=mac-live1');
  assert.equal(r.transcript, WORDS);
  assert.equal(r.delivering, true);
  await until(() => prompts().length);
  assert.deepEqual(prompts(), [['follow_up', WORDS, 'w-1']]);
  await settled('w-1');
});

test('the watch\'s own request during and after that delivery does not type them twice', async () => {
  answerAfter = 100;
  await speak('client_msg_id=w-2&session=mac-live1');
  assert.equal((await post('w-2')).status, 200);
  assert.equal((await post('w-2')).json.duplicate, true);
  assert.equal(prompts().length, 1);
});

test('a delivery that failed is sent again by a retry', async () => {
  answer = 'error';
  await speak('client_msg_id=w-3&session=mac-live1');
  await until(() => supa.tables.desk_dead_letters.length);
  await new Promise((r) => setTimeout(r, 100));
  answer = 'done';
  const sent = prompts().length;
  const r = await post('w-3');
  assert.equal(r.status, 200);
  assert.equal(r.json.duplicate, undefined);
  assert.equal(prompts().length, sent + 1);
});

test('speak mode reaches the session', async () => {
  await speak('client_msg_id=w-4&session=mac-live1&speak=1');
  await until(() => prompts().length);
  assert.match(prompts()[0][1], /<speak-mode>/);
  await settled('w-4');
});

test('a dictation that names no session is only transcribed', async () => {
  const r = await speak('client_msg_id=w-5');
  assert.equal(r.delivering, undefined);
  await new Promise((r2) => setTimeout(r2, 200));
  assert.deepEqual(prompts(), []);
});
