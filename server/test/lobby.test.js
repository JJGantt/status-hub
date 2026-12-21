'use strict';
// The lobby-door race (lib/lobby.js): a report counts once per path, only for a known code, only while
// the code is fresh; the winner is the first arrival.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { judgeArrival, summarize, message, leadSeconds, approachLead, PIN_TO_DOOR_S, leavingHome, wentDown, VALID_MS, DEFAULT_LEAD_S, LEFT_HOME_MS } = require('../lib/lobby');

const t0 = Date.parse('2026-11-28T03:00:00Z');
const race = { id: 'r1', created_at: new Date(t0).toISOString(), reason: 'test' };

test('a fresh report of a path counts', () => {
  assert.equal(judgeArrival(race, 'email', [], t0 + 4000).status, 200);
});
test('each path counts once', () => {
  assert.equal(judgeArrival(race, 'email', ['email'], t0 + 5000).status, 409);
  assert.equal(judgeArrival(race, 'imessage', ['email'], t0 + 5000).status, 200);
});
test('an unknown code or path does not count', () => {
  assert.equal(judgeArrival(null, 'email', [], t0).status, 404);
  assert.equal(judgeArrival(race, 'carrier-pigeon', [], t0).status, 404);
});
test('a code older than its window does not count', () => {
  assert.equal(judgeArrival(race, 'email', [], t0 + VALID_MS + 1).status, 410);
  assert.equal(judgeArrival(race, 'email', [], t0 + VALID_MS - 1).status, 200);
});
test('the winner is the first arrival, with each path latency and send result', () => {
  const s = summarize(race, [
    { kind: 'send', path: 'email', ok: true }, { kind: 'send', path: 'imessage', ok: false, error: 'Mac asleep' },
    { kind: 'arrive', path: 'email', at: new Date(t0 + 4200).toISOString() },
  ]);
  assert.equal(s.winner, 'email');
  assert.equal(s.paths.email.arrived_s, 4.2);
  assert.equal(s.paths.imessage.error, 'Mac asleep');
  assert.equal(summarize(race, []).winner, null);
});
test('the message carries the codeword, the code and the path', () => {
  assert.equal(message('north', 'abc123XYZ', 'imessage'), 'open-lobby-7731 north abc123XYZ imessage');
  assert.equal(message(undefined, 'abc123XYZ', 'email'), 'open-lobby-7731 main abc123XYZ email');
});
test('the approach lead time is the median first report, ignoring races nobody reported', () => {
  const s = (...arrived) => ({ paths: Object.fromEntries(arrived.map((a, i) => [`p${i}`, { arrived_s: a }])) });
  assert.equal(leadSeconds([s(22.6, 30), s(null), s(18), s(40)]), 22.6);
  assert.equal(leadSeconds([s(20), s(30)]), 25);
  assert.equal(leadSeconds([s(null), s()]), DEFAULT_LEAD_S);
});

test('an approach right after he left home is him leaving, from the front door or Bluetooth', () => {
  // 2026-12-05: front door opened 21:02:07, phone and watch left 21:02:43, approach 21:03:08.
  const at = Date.parse('2026-12-05T21:03:08Z');
  const opens = [Date.parse('2026-12-05T21:02:07Z')], leaves = [Date.parse('2026-12-05T21:02:43Z')];
  const both = leavingHome(at, { opens, leaves });
  assert.equal(both.leaving, true);
  assert.match(both.why, /Bluetooth 25 s before/);
  assert.match(leavingHome(at, { opens }).why, /front door opened 61 s before/);
  assert.equal(leavingHome(at, { leaves }).leaving, true);
});

test('an approach with no recent leaving, or only leaving after it, is an arrival', () => {
  const at = Date.parse('2026-12-05T21:03:08Z');
  assert.equal(leavingHome(at, {}).leaving, false);
  assert.equal(leavingHome(at, { opens: [at - LEFT_HOME_MS - 1000], leaves: [at - LEFT_HOME_MS - 1] }).leaving, false);
  assert.equal(leavingHome(at, { opens: [at + 5000] }).leaving, false);
});

test('an approach counts only after a ride down, with no ride up since', () => {
  const at = Date.parse('2026-12-08T00:12:02Z');
  const ride = (iso, outcome) => ({ at: iso, outcome });
  // 2026-12-08: he had not left since riding up on the 6th; GPS drift indoors fired the north door.
  const upstairs = wentDown(at, [ride('2026-12-06T05:44:58Z', 'unlocked'), ride('2026-12-06T05:42:46Z', 'down')]);
  assert.equal(upstairs.out, false);
  assert.match(upstairs.why, /went up/);
  assert.equal(wentDown(at, [ride('2026-12-07T23:00:00Z', 'down'), ride('2026-12-06T05:44:58Z', 'unlocked')]).out, true);
  for (const up of ['no_exit', 'disabled', 'unlock_failed']) {
    assert.equal(wentDown(at, [ride('2026-12-07T23:10:00Z', up), ride('2026-12-07T23:00:00Z', 'down')]).out, false);
  }
});

test('a not_ride, a ride after the approach, or no ride at all does not count as going down', () => {
  const at = Date.parse('2026-12-08T00:12:02Z');
  assert.equal(wentDown(at, [{ at: '2026-12-07T23:10:00Z', outcome: 'not_ride' }, { at: '2026-12-07T23:00:00Z', outcome: 'down' }]).out, true);
  assert.equal(wentDown(at, [{ at: '2026-12-08T00:13:00Z', outcome: 'down' }]).out, false);
  const none = wentDown(at, []);
  assert.equal(none.out, false);
  assert.match(none.why, /no elevator ride down/);
});

test('the approach aims at the door, not the pin: the lead time less the walk up the steps, never below zero', () => {
  const s = (arrived) => ({ paths: { imessage: { arrived_s: arrived }, email: { arrived_s: null } } });
  assert.equal(approachLead([s(22.6)]), 22.6 - PIN_TO_DOOR_S);
  assert.equal(approachLead([s(4)]), 0);
  assert.equal(approachLead([]), DEFAULT_LEAD_S - PIN_TO_DOOR_S);
});
