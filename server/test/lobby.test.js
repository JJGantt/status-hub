'use strict';
// The lobby-door race (lib/lobby.js): a report counts once per path, only for a known code, only while
// the code is fresh; the winner is the first arrival.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { judgeArrival, summarize, message, approachLeads, OPEN_S, SHARED_LEAD_S, RACE_BUSY_MS, leavingHome, wentDown, raceUnderWay, earlierRace, phoneDuring, missedApproach, VALID_MS, LEFT_HOME_MS } = require('../lib/lobby');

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

test('each door has a lead time of its own: main is earlier by the climb from its pin, whatever races reported', () => {
  const l = approachLeads();
  assert.deepEqual(Object.keys(l).sort(), ['main', 'north', 'south']);
  assert.equal(l.north, OPEN_S);
  assert.equal(l.south, OPEN_S);
  assert.ok(l.main > 0 && l.main < l.north);
  assert.ok(SHARED_LEAD_S >= l.main && SHARED_LEAD_S <= l.north);
});

test('a quick trip out and back: the ride down counts from when it happened, not when it was stored', () => {
  // 2026-12-26: down at 20:52:35, stored 20:53:36, at the main door 20:53:32.
  const at = Date.parse('2026-12-26T20:53:32Z');
  const up = { started_at: '2026-12-26T20:08:15Z', at: '2026-12-26T20:09:20Z', outcome: 'unlocked' };
  assert.equal(wentDown(at, [up, { started_at: '2026-12-26T20:52:35Z', at: '2026-12-26T20:53:36Z', outcome: 'down' }]).out, true);
  // Not stored yet: the ride the phone sends with the approach stands in for it.
  assert.equal(wentDown(at, [up]).out, false);
  assert.equal(wentDown(at, [up, { at: '2026-12-26T20:52:35Z', outcome: 'down' }]).out, true);
});

test('climbing the main steps is him coming back, however recently he left; the other doors have no steps', () => {
  const at = Date.parse('2026-12-26T20:53:45Z'), opens = [at - 140e3];
  assert.equal(leavingHome(at, { opens, door: 'main', trigger: 'steps' }).leaving, false);
  assert.equal(leavingHome(at, { opens, door: 'main', trigger: 'gps' }).leaving, true);
  assert.equal(leavingHome(at, { opens, door: 'north', trigger: 'steps' }).leaving, true);
  assert.equal(leavingHome(at, { opens, door: 'north', trigger: 'gps', returning: true }).leaving, false);
});

test('a second race for a door waits until the first is over, and another door never waits', () => {
  const now = Date.parse('2026-12-27T04:06:33Z');
  const races = [{ door: 'main', created_at: new Date(now - 10e3).toISOString() }];
  assert.equal(raceUnderWay(now, 'main', races).busy, true);
  assert.equal(raceUnderWay(now, 'north', races).busy, false);
  assert.equal(raceUnderWay(now + RACE_BUSY_MS, 'main', races).busy, false);
  assert.equal(raceUnderWay(now, 'main', []).busy, false);
});

test('coming home from a trip with no approach noticed is a miss; the mailboxes, a raced or a refused one are not', () => {
  const ride = { started_at: '2026-12-27T04:07:34Z', outcome: 'unlocked' };
  const down = { started_at: '2026-12-26T21:38:00Z', outcome: 'down' };
  assert.equal(missedApproach(ride, [down], [{ at: '2026-12-26T21:38:48Z' }]), true);   // only the one from leaving
  assert.equal(missedApproach(ride, [down], [{ at: '2026-12-27T04:06:14Z' }]), false);
  assert.equal(missedApproach(ride, [{ ...down, started_at: '2026-12-27T04:03:00Z' }], []), false);
  assert.equal(missedApproach(ride, [{ ...down, outcome: 'unlocked' }], []), false);
  assert.equal(missedApproach({ ...ride, outcome: 'down' }, [down], []), false);
});

test('a race with no report says whether one for the same door just before it was reported opened', () => {
  const at = (s) => new Date(t0 + s * 1e3).toISOString();
  const second = { id: 'b', created_at: at(27), door: 'main', reason: 'steps' };
  const races = [{ id: 'a', created_at: at(0), door: 'main', reason: 'approach' }, { id: 'n', created_at: at(20), door: 'north' }, second];
  assert.deepEqual(earlierRace(second, races, [{ race_id: 'a', at: at(19.6) }]),
    { id: 'a', reason: 'approach', started_s_before: 27, opened_s_before: 7.4 });
  assert.equal(earlierRace(second, races, [{ race_id: 'n', at: at(22) }]).opened_s_before, null);
  assert.equal(earlierRace({ ...second, created_at: at(90) }, races), null);
  assert.equal(earlierRace(second, [second]), null);
});

test('an unreported race says whether the phone was online, how near the door he came, and whether he was already in', () => {
  const pin = { lat: 30.3260, lng: -81.5758 };
  const iso = (s) => new Date(t0 + s * 1e3).toISOString();
  const fix = (t, north) => [t, pin.lat + north / 110540, pin.lng, 4];
  const chunks = [{ started_at: iso(-10), received_at: iso(21), fixes: [fix(0, 1), fix(15, 30), fix(29, 9)] },
    { started_at: iso(20), received_at: iso(51), fixes: [fix(1, 3), fix(20, 40)] }];
  assert.deepEqual(phoneDuring(race, { chunks, pin, rides: [{ started_at: iso(40), outcome: 'down' }, { started_at: iso(60), outcome: 'unlocked' }],
    reports: [{ at: iso(-30) }] }),
  { uploads: 2, last_upload_s: 51, nearest: { m: 3, at_s: 21, accuracy_m: 4 }, ride_up_s: 60, last_report_s_before: 30 });
  assert.deepEqual(phoneDuring(race, {}), { uploads: 0, last_upload_s: null, nearest: null, ride_up_s: null, last_report_s_before: null });
});
