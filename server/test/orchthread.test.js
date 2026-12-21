'use strict';
// public/orchthread.js: the orchestrator's conversation as the session view draws it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mod = (f) => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public', f), 'utf8')));
let clock;
async function thread() {
  clock = 1e6;
  const { orchThread } = await mod('orchthread.js');
  const { placeAt } = await mod('threadorder.js');
  return orchThread({ placeAt, now: () => clock });
}
const at = (s) => new Date(Date.UTC(2026, 11, 21, 12, 0, s)).toISOString();
const ask = (rid, s, text = 'ask ' + rid, extra) => ({ id: 'u' + rid, request_id: rid, role: 'user', text, created_at: at(s), ...extra });
const say = (rid, s, text = 'reply ' + rid, extra) => ({ id: 'a' + rid, request_id: rid, role: 'assistant', text, created_at: at(s), ...extra });
const drawn = (t) => t.view().items.map((i) => (i.kind === 'rule' ? '--' : `${i.kind}:${i.text}`));

test('a run reads as a session turn: words, steps, reply, with the steps kept above their reply', async () => {
  const t = await thread();
  t.merge([ask('1', 1), say('1', 2)], []);
  t.heard({ state: 'transcribing' });
  assert.deepEqual(drawn(t).slice(2), ['prompt:']);
  t.heard({ state: 'transcribing', id: '2' });
  t.heard({ state: 'prompt', id: '2', text: 'ask 2' });
  t.activity({ state: 'working', text: 'ask 2' });
  t.heard({ state: 'prompt', text: 'ask 2' });
  t.activity({ state: 'tool', text: 'get_lists' });
  t.activity({ state: 'text', text: 'looking' });
  const turn = ['prompt:ask 2', 'tool:get_lists', 'text:looking'];
  assert.deepEqual(drawn(t).slice(2), turn);
  assert.equal(t.view().working, true);
  const key = t.view().items[2].key;
  t.take(say('2', 11));            // the reply can arrive before its command
  t.take(ask('2', 10));
  t.activity({ state: 'done' });
  assert.deepEqual(drawn(t).slice(2), [...turn, 'reply:reply 2']);
  assert.equal(t.view().items[2].key, key, 'the words keep their place on screen when their row lands');
  assert.equal(t.view().working, false);
});

test('typed words show once whichever of the answer, the frame and the row comes first', async () => {
  for (const order of [['named', 'frame', 'row'], ['frame', 'named', 'row'], ['frame', 'row', 'named'], ['row', 'named', 'frame']]) {
    const t = await thread();
    t.sent('local', 'hello', ['p.jpg']);
    for (const step of order) {
      if (step === 'named') t.named('local', '7');
      if (step === 'frame') t.heard({ state: 'prompt', id: '7', text: 'hello' });
      if (step === 'row') t.take(ask('7', 5, 'hello', { attachments: ['p.jpg'] }));
      const got = t.view().items;
      assert.equal(got.length, 1, order.join() + ' at ' + step);
      assert.deepEqual(got[0].pics, ['p.jpg']);
    }
    assert.equal(!!t.view().items[0].queued, false);
  }
});

test('a dropped command, a failed send and a run with no end all come down', async () => {
  const t = await thread();
  t.heard({ state: 'transcribing', id: '1' });
  t.heard({ state: 'drop', id: '1' });
  t.sent('x', 'typed'); t.unsent('x');
  t.heard({ state: 'transcribing' }); t.heard({ state: 'clear' });
  assert.deepEqual(t.view(), { items: [], working: false });
  t.activity({ state: 'working', text: 'w' });
  assert.equal(t.view().working, true);
  clock += 6 * 60 * 1000;
  assert.equal(t.view().working, false);
});

test('a resync takes down what the hub no longer has in flight, and keeps what it has', async () => {
  const t = await thread();
  t.heard({ state: 'prompt', id: '1', text: 'one' });
  t.activity({ state: 'tool', text: 'step' });
  t.merge([], [{ id: '2', text: 'two' }, { id: '3', text: 'noise', always_on: true }]);
  assert.deepEqual(drawn(t), ['prompt:two', 'tool:step']);
  t.merge([ask('2', 1, 'two'), say('2', 2)], []);
  assert.deepEqual(drawn(t), ['prompt:two', 'reply:reply 2']);
  assert.equal(t.view().working, false);
});

test('a reply relayed from a session names it and does not end the run in progress', async () => {
  const t = await thread();
  t.activity({ state: 'working', text: 'w' });
  t.activity({ state: 'tool', text: 'step' });
  t.take(say('9', 1, 'from a session', { session_id: 's9', session_label: 'Job' }));
  const v = t.view();
  assert.equal(v.working, true);
  assert.deepEqual([v.items[0].sid, v.items[0].session, v.items[1].text], ['s9', 'Job', 'step']);
});

test('earlier rows load above, with a rule where a context begins and an update changing in place', async () => {
  const t = await thread();
  t.merge([ask('3', 30, 'new', { ctx_break: true })], []);
  t.merge([ask('1', 1, 'old'), say('1', 2)]);
  assert.deepEqual(drawn(t), ['prompt:old', 'reply:reply 1', '--', 'prompt:new']);
  assert.equal(t.oldest, at(1));
  t.take(say('1', 2, 'edited'));
  assert.deepEqual(drawn(t), ['prompt:old', 'reply:edited', '--', 'prompt:new']);
});
