'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EndCheck, settingsFrom, nextCheckpoint, quietFor, withoutFiller, linesFor, verdictOf } = require('../lib/liveend');

const w = (word, start, end) => ({ word, start, end });

test('settings: defaults, overrides, and off', () => {
  assert.deepEqual(settingsFrom({}), { on: true, first: 10, every: 5, quiet: 4 });
  assert.deepEqual(settingsFrom({ watch_end_first_s: '20', watch_end_every_s: '3', watch_end_quiet_s: '6' }),
    { on: true, first: 20, every: 3, quiet: 6 });
  assert.equal(settingsFrom({ watch_end_check: '0' }).on, false);
  assert.equal(settingsFrom({ watch_end_quiet_s: 'x' }).quiet, 4);
  assert.equal(settingsFrom({ watch_end_quiet_s: '-1' }).quiet, 4);
});

test('checkpoints: first, then every, thinning out on a long recording', () => {
  const s = settingsFrom({});
  const seq = [nextCheckpoint(null, s)];
  while (seq[seq.length - 1] < 200) seq.push(nextCheckpoint(seq[seq.length - 1], s));
  assert.deepEqual(seq, [10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 110, 120, 150, 180, 210]);
});

test('quiet: seconds since the last word, all of it when nothing was said', () => {
  assert.equal(quietFor([w('turn', 0.5, 0.8), w('off', 0.9, 1.2)], 10), 8.8);
  assert.equal(quietFor([], 10), 10);
});

test('a lone trailing "Thank you." after a pause is not a word; one said in the flow of speech is', () => {
  const said = [w('lights', 1, 1.5), w('off', 1.6, 2)];
  assert.deepEqual(withoutFiller([...said, w('Thank', 7, 7.3), w('you.', 7.3, 7.6)]), said);
  assert.equal(quietFor([...said, w('Thank', 7, 7.3), w('you.', 7.3, 7.6)], 10), 8);
  const flowing = [...said, w('thank', 2.2, 2.4), w('you', 2.4, 2.6)];
  assert.deepEqual(withoutFiller(flowing), flowing);
  // Only filler, from the start: nothing was said.
  assert.equal(quietFor([w('Thank', 5, 5.3), w('you.', 5.3, 5.6)], 10), 10);
});

test('lines break at a pause and at a jump in loudness, and carry loudness against the opening', () => {
  const words = [w('Turn', 0.9, 1.1), w('off', 1.1, 1.3), w('the', 1.3, 1.4), w('lights.', 1.4, 1.9),
    w('But', 2.0, 2.2), w('lawsuits', 2.2, 2.8), w('later', 9, 9.5)];
  const dbOf = (t0) => (t0 < 1.95 ? -30 : -50);
  const lines = linesFor(words, dbOf).split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /\[ {2}0\.9s, \+0 dB\] Turn off the lights\./);
  assert.match(lines[1], /\[ {2}2\.0s, -20 dB\] But lawsuits/);
  assert.match(lines[2], /9\.0s, -20 dB\] later/);
});

test('verdict: done or continue, nothing else', () => {
  assert.equal(verdictOf('done'), 'done');
  assert.equal(verdictOf('Continue.'), 'continue');
  assert.equal(verdictOf('I think he is finished'), null);
});

function harness({ words, answer = 'continue', settings = {} }) {
  const ended = [], errors = [], asked = [];
  const check = new EndCheck({
    id: 'x', settings: settingsFrom(settings), log: () => {}, error: (m) => errors.push(m),
    deps: { now: () => 0, words: async () => (typeof words === 'function' ? words() : words),
            levels: async () => () => -30, ask: async (sys, user) => { asked.push(user); return answer; } },
    onEnd: (e) => ended.push(e),
  });
  return { check, ended, errors, asked };
}
const settle = () => new Promise((r) => setImmediate(r));

test('no check before the first checkpoint', async () => {
  const h = harness({ words: [] });
  h.check.heard(9.9, () => Buffer.alloc(0));
  await settle();
  assert.equal(h.ended.length, 0);
});

test('quiet ends it without asking the model', async () => {
  const h = harness({ words: [w('dimmer', 0.5, 5)] });
  h.check.heard(10, () => Buffer.alloc(0));
  await settle(); await settle();
  assert.equal(h.ended.length, 1);
  assert.equal(h.ended[0].why, 'quiet');
  assert.equal(h.asked.length, 0);
});

test('still talking: the model is asked, and its done ends it', async () => {
  const h = harness({ words: [w('lights', 0.5, 1), w('turn', 8, 8.2), w('card', 8.2, 9.5)], answer: 'done' });
  h.check.heard(10, () => Buffer.alloc(0));
  await settle(); await settle(); await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.ended.length, 1);
  assert.equal(h.ended[0].why, 'model');
});

test('continue leaves it running, and the next checkpoint checks again', async () => {
  const h = harness({ words: [w('so', 0.5, 1), w('basically', 8, 9.5), w('anyway', 13, 14.5)], answer: 'continue' });
  h.check.heard(10, () => Buffer.alloc(0));
  await settle(); await settle(); await settle();
  h.check.heard(12, () => Buffer.alloc(0));
  await settle(); await settle(); await settle();
  assert.equal(h.asked.length, 1);
  h.check.heard(15, () => Buffer.alloc(0));
  await settle(); await settle(); await settle();
  assert.equal(h.asked.length, 2);
  assert.equal(h.ended.length, 0);
});

test('a stopped check (locked, or the recording ended) never ends anything', async () => {
  const h = harness({ words: [] });
  h.check.stop('locked');
  h.check.heard(30, () => Buffer.alloc(0));
  await settle(); await settle();
  assert.equal(h.ended.length, 0);
});

test('a check failing is reported and the next checkpoint still runs', async () => {
  let n = 0;
  const h = harness({ words: () => { if (n++ === 0) throw new Error('groq 500'); return []; } });
  h.check.heard(10, () => Buffer.alloc(0));
  await settle(); await settle(); await settle();
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /groq 500/);
  h.check.heard(15, () => Buffer.alloc(0));
  await settle(); await settle();
  assert.equal(h.ended.length, 1);
});

test('an answer that is neither is reported, not acted on', async () => {
  const h = harness({ words: [w('so', 0.5, 1), w('and', 8, 9.5)], answer: 'maybe' });
  h.check.heard(10, () => Buffer.alloc(0));
  await settle(); await settle(); await settle();
  assert.equal(h.ended.length, 0);
  assert.equal(h.errors.length, 1);
});
