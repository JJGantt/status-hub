'use strict';
// lib/outcomes.js: a watch recording that started must end. The cost of a wrong answer is an agent
// started for nothing (false positive) or a lost command nobody hears about (false negative).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { vanishedRecordings, unconfirmedThread, echoesLaunch, replyAdvanced, threadHasReply } = require('../lib/outcomes');

const ev = (e, at) => ({ ev: e, at: `2026-11-02T06:${at}Z` });

test('a recording that ends normally is not reported', () => {
  assert.deepEqual(vanishedRecordings([
    ev('record-start', '21:00'), ev('mic-open', '21:01'), ev('record-stop', '21:09'),
    ev('record-start', '22:00'), ev('mic-open', '22:01'), ev('record-cancel', '22:03'),
    ev('record-start', '23:00'), ev('mic-failed', '23:01'),
  ]), []);
});

test('a recording with an open mic and no end before the next start is reported', () => {
  // 2026-11-02: the app process went mid-command and the next press started fresh.
  assert.deepEqual(vanishedRecordings([
    ev('record-start', '21:53'), ev('mic-open', '21:54'),
    ev('record-start', '22:18'), ev('mic-open', '22:19'), ev('record-stop', '22:31'),
  ]), [{ at: '2026-11-02T06:21:53Z', next: '2026-11-02T06:22:18Z' }]);
});

test('a start stopped before its mic opened is not reported', () => {
  assert.deepEqual(vanishedRecordings([ev('record-start', '21:00'), ev('record-start', '21:02')]), []);
});

const end = (reason, at, owner = 'hub') => ({ ...ev('mic-end', at), data: { reason, owner } });

test('a command the watch closed itself for nothing said is ended, unless it paused instead', () => {
  assert.deepEqual(vanishedRecordings([
    ev('record-start', '21:00'), ev('mic-open', '21:01'), end('unspoken', '21:16'),
    ev('record-start', '22:00'), ev('mic-open', '22:01'), end('cap', '22:06'),
    ev('record-start', '23:00'), ev('mic-open', '23:01'), end('unspoken', '23:16'), ev('mic-paused', '23:16'),
    ev('record-start', '24:00'), ev('mic-open', '24:01'), end('silence', '24:05'),
    ev('record-start', '25:00'),
  ]), [{ at: '2026-11-02T06:23:00Z', next: '2026-11-02T06:24:00Z' }, { at: '2026-11-02T06:24:00Z', next: '2026-11-02T06:25:00Z' }]);
});

test('the newest start, still running, is not reported', () => {
  assert.deepEqual(vanishedRecordings([ev('record-start', '21:00'), ev('mic-open', '21:01')]), []);
});

test('a batch delivered twice is one recording, not a vanished one', () => {
  assert.deepEqual(vanishedRecordings([
    ev('record-start', '21:00'), ev('mic-open', '21:01'),
    ev('record-start', '21:00'), ev('mic-open', '21:01'), ev('record-stop', '21:05'),
  ]), []);
});

// unconfirmedThread: an opened session whose thread holds nothing from the host although it was told something.
const NOW = Date.parse('2026-11-07T18:40:00Z');
const OLD = { started: '2026-11-07T18:28:48Z' };
const SEED = { kind: 'prompt', text: 'How often have the cats...', launch: true };

test('a session whose thread holds nothing from the host is reported', () => {
  // 2026-11-07: a repo with an underscore pointed the host at a transcript that did not exist.
  assert.equal(unconfirmedThread({ ...OLD, launch_prompt: SEED.text }, [SEED], NOW), true);
  assert.equal(unconfirmedThread({ ...OLD, launch_prompt: SEED.text }, [], NOW), true);
  assert.equal(unconfirmedThread({ ...OLD, last_reply: 'Short answer' }, [], NOW), true);
  assert.equal(unconfirmedThread({ ...OLD, working: true }, [], NOW), true);
});

test('a session with anything from the host is not reported', () => {
  assert.equal(unconfirmedThread({ ...OLD, launch_prompt: 'x' }, [{ kind: 'prompt', text: 'x' }], NOW), false);
  assert.equal(unconfirmedThread({ ...OLD, launch_prompt: 'x' }, [SEED, { kind: 'tool', text: 'Bash' }], NOW), false);
});

test('a session never told anything, or still launching, is not reported', () => {
  assert.equal(unconfirmedThread({ ...OLD }, [], NOW), false);   // a terminal opened by hand, idle
  assert.equal(unconfirmedThread({ started: '2026-11-07T18:39:50Z', launch_prompt: 'x' }, [SEED], NOW), false);
});

test('a session launched before the hub process started is not judged', () => {
  // 2026-11-12: a deploy mid-turn left only the stand-in until the host's next frame, minutes later.
  const row = { ...OLD, working: true, launch_prompt: 'x' };
  assert.equal(unconfirmedThread(row, [SEED], NOW, NOW - 12 * 1000), false);
  assert.equal(unconfirmedThread(row, [SEED], NOW, NOW - 10 * 60 * 1000), false);
  assert.equal(unconfirmedThread(row, [SEED], NOW, Date.parse(OLD.started) - 1000), true);
});

test('the host copy of a launch prompt is matched even when the stand-in is cut down', () => {
  assert.equal(echoesLaunch('Do we have  a mechanism', 'Do we have a mechanism\nin place to change it?'), true);
  assert.equal(echoesLaunch('Do we have a mechanism', 'Do we have a mechanism'), true);
  assert.equal(echoesLaunch('Do we have a mechanism', 'Something else entirely'), false);
  assert.equal(echoesLaunch('', 'anything'), false);
});

// A row's reply must reach its thread. Wrong one way, the session view silently stops showing replies the
// list shows (the failure this exists for); wrong the other way, an agent for a thread that was fine.
const T = (s) => `2026-12-18T04:${s}Z`;
const ms = (s) => Date.parse(T(s));

test('a reply newer than the last one seen on the row is judged', () => {
  assert.deepEqual(replyAdvanced(ms('01:25.323'), T('14:34.166')), { at: ms('14:34.166'), judge: true });
});

test('the first sight of a row is remembered, not judged', () => {
  assert.deepEqual(replyAdvanced(undefined, T('14:34.166')), { at: ms('14:34.166'), judge: false });
});

test('a row rewritten with the same or an older reply is not judged', () => {
  assert.equal(replyAdvanced(ms('14:34.166'), '2026-12-18T04:14:34.166+00:00').judge, false);
  assert.equal(replyAdvanced(ms('14:34.166'), T('01:25.323')).judge, false);
});

test('a reply from before this process started is not judged', () => {
  assert.equal(replyAdvanced(ms('01:00'), T('14:34.166'), ms('20:00')).judge, false);
});

test('a row with no reply time says nothing', () => {
  assert.equal(replyAdvanced(1, null), null);
  assert.equal(replyAdvanced(1, 'not a time'), null);
});

test('the thread holds the reply when a reply event has the same instant, however Postgres spells it', () => {
  const events = [{ kind: 'prompt', text: 'x' }, { kind: 'reply', at: '2026-12-18T04:14:34.166+00:00' }];
  assert.equal(threadHasReply(events, ms('14:34.166')), true);
});

test('a thread that stopped at an earlier turn is missing the reply', () => {
  const events = [{ kind: 'reply', at: '2026-12-18T03:52:39.182Z' }, { kind: 'tool', text: 'Bash' }];
  assert.equal(threadHasReply(events, ms('14:34.166')), false);
  assert.equal(threadHasReply([], ms('14:34.166')), false);
});
