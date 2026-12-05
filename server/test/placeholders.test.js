'use strict';
// public/placeholders.js: the user's words on their way into a session, held per conversation until the
// session's own event for them arrives.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/placeholders.js'), 'utf8')));

const reply = (seq) => ({ seq, kind: 'reply', id: 'reply:' + seq });
const prompt = (seq, cmd, id = 'p' + seq) => ({ seq, kind: 'prompt', id, ...(cmd ? { cmd } : {}) });

test('words stay up until the event carrying their id arrives, across leaving and reopening the session', async () => {
  const { placeholderStore } = await load();
  const s = placeholderStore();
  const history = [prompt(1, 'a'), reply(2)];
  s.add('conv', { cmd: 'm1', text: 'hello', after: 2 });
  // The session is still starting: nothing for these words yet. Reopening reads the same conversation.
  assert.deepEqual(s.settle('conv', history).map((p) => p.cmd), ['m1']);
  assert.deepEqual(s.list('conv').map((p) => p.text), ['hello']);
  // Its process has started and recorded the words.
  assert.deepEqual(s.settle('conv', [...history, prompt(3, 'm1')]), []);
  assert.deepEqual(s.list('conv'), []);
});

test('placeholders belong to their own conversation', async () => {
  const { placeholderStore } = await load();
  const s = placeholderStore();
  s.add('one', { cmd: 'm1', text: 'x', after: 0 });
  assert.deepEqual(s.list('two'), []);
  s.settle('two', [prompt(1, 'm1')]);
  assert.equal(s.list('one').length, 1);
});

test('a send that failed or was ignored takes its placeholder down', async () => {
  const { placeholderStore } = await load();
  const s = placeholderStore();
  s.add('conv', { cmd: 'm1', text: 'x', after: 0 });
  s.add('conv', { cmd: 'm2', text: 'y', after: 0 });
  s.drop('conv', 'm1');
  assert.deepEqual(s.list('conv').map((p) => p.cmd), ['m2']);
});

test('a resend of the same message replaces its placeholder rather than doubling it', async () => {
  const { placeholderStore } = await load();
  const s = placeholderStore();
  s.add('conv', { cmd: 'm1', text: 'x', after: 0 });
  s.add('conv', { cmd: 'm1', text: 'x', after: 0 });
  assert.equal(s.list('conv').length, 1);
});

test('an unstamped prompt after the send began ends the oldest placeholder, and one before it does not', async () => {
  const { placeholderStore } = await load();
  const s = placeholderStore();
  s.add('conv', { cmd: 'm1', text: 'x', after: 5 });
  s.add('conv', { cmd: 'm2', text: 'y', after: 5 });
  assert.equal(s.settle('conv', [prompt(4)]).length, 2);
  assert.deepEqual(s.settle('conv', [prompt(4), prompt(6)]).map((p) => p.cmd), ['m2']);
  // The same unstamped event read again is not counted twice.
  assert.deepEqual(s.settle('conv', [prompt(4), prompt(6)]).map((p) => p.cmd), ['m2']);
});
