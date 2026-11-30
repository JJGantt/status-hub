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

test('quiet: seconds since the last word, none before the first word', () => {
  assert.equal(quietFor([w('turn', 0.5, 0.8), w('off', 0.9, 1.2)], 10), 8.8);
  assert.equal(quietFor([], 10), null);
});

test('a trailing "Thank you." is dropped, after a pause or straight after the last word', () => {
  const said = [w('lights', 1, 1.5), w('off', 1.6, 2)];
  assert.deepEqual(withoutFiller([...said, w('Thank', 7, 7.3), w('you.', 7.3, 7.6)]), said);
  assert.deepEqual(withoutFiller([...said, w('Thank', 2.1, 2.3), w('you.', 12, 12.3)]), said);
  // Inside the speech it is the user's.
  const inside = [w('thank', 0.5, 0.7), w('you', 0.7, 0.9), ...said];
  assert.deepEqual(withoutFiller(inside), inside);
  // Only filler, from the start: nothing was said.
  assert.deepEqual(withoutFiller([w('Thank', 5, 5.3), w('you.', 5.3, 5.6)]), []);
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

const step = async (h, t) => { h.check.heard(t, () => Buffer.alloc(0)); for (let i = 0; i < 4; i++) await settle(); };

test('quiet at two checks running ends it, without the model having to say so', async () => {
  const h = harness({ words: [w('dimmer', 0.5, 5)] });
  await step(h, 10);
  assert.equal(h.ended.length, 0);
  await step(h, 15);
  assert.equal(h.ended.length, 1);
  assert.equal(h.ended[0].why, 'quiet');
});

test('quiet once, then words the first transcript dropped at its cut: it carries on', async () => {
  let n = 0;
  const h = harness({ words: () => (n++ === 0 ? [w('so', 0.5, 5)] : [w('so', 0.5, 5), w('in', 8.8, 9), w('areas', 11.6, 14.5)]) });
  await step(h, 10);
  await step(h, 15);
  await step(h, 20);
  assert.equal(h.ended.length, 0);
});

test('nothing said yet is not quiet: a command can start after a long breath', async () => {
  const h = harness({ words: [] });
  await step(h, 10);
  await step(h, 15);
  await step(h, 20);
  assert.equal(h.ended.length, 0);
  assert.equal(h.asked.length, 0);
});

test('a phantom "Thank you." at the cut is not shown to the model', async () => {
  const h = harness({ words: [w('lists', 1, 27), w('Thank', 30, 30.3), w('you.', 30.3, 30.6)] });
  await step(h, 30);
  assert.equal(h.asked.length, 1);
  assert.doesNotMatch(h.asked[0], /Thank/);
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
  const h = harness({ words: () => { if (n++ === 0) throw new Error('groq 500'); return [w('lights', 0.5, 14.5)]; }, answer: 'done' });
  await step(h, 10);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /groq 500/);
  await step(h, 15);
  assert.equal(h.ended.length, 1);
});

test('an answer that is neither is reported, not acted on', async () => {
  const h = harness({ words: [w('so', 0.5, 1), w('and', 8, 9.5)], answer: 'maybe' });
  h.check.heard(10, () => Buffer.alloc(0));
  await settle(); await settle(); await settle();
  assert.equal(h.ended.length, 0);
  assert.equal(h.errors.length, 1);
});
