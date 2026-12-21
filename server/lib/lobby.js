'use strict';
// The lobby-door race's rules (docs/DOOR.md § Lobby door): which arrival reports count, and what a race
// came to. Pure, so the route stays thin and the rules are tested (test/lobby.test.js).

const PATHS = ['imessage', 'email'];
// The building's ButterflyMX doors; his phone's automation runs the matching "Unlock … Entrance" shortcut.
const DOORS = ['main', 'north', 'south'];
const CODEWORD = 'open-lobby-7731';
// A nonce works this long after its race started: long enough for the slowest path, short enough that
// a forwarded or leaked message cannot open the door later.
const VALID_MS = 10 * 60e3;

/** The text every path sends for a race: codeword, door, nonce, path (the phone splits it on spaces). */
const message = (door, nonce, path) => `${CODEWORD} ${door || 'main'} ${nonce} ${path}`;

/**
 * Whether the phone's report of `path` for `race` counts, at `now` (ms). `arrivals` are the paths
 * already reported for it. Answers { ok, status, why }: status is the HTTP answer the route gives.
 */
function judgeArrival(race, path, arrivals, now) {
  if (!PATHS.includes(path)) return { ok: false, status: 404, why: 'unknown path' };
  if (!race) return { ok: false, status: 404, why: 'unknown code' };
  if (now - Date.parse(race.created_at) > VALID_MS) return { ok: false, status: 410, why: 'expired' };
  if (arrivals.includes(path)) return { ok: false, status: 409, why: 'already reported' };
  return { ok: true, status: 200, why: 'recorded' };
}

/**
 * What a race came to, from its row and its events: each path's send result and arrival latency
 * (seconds after the race started), and the winner, the first arrival.
 */
function summarize(race, events) {
  const t0 = Date.parse(race.created_at);
  const paths = {};
  for (const p of PATHS) paths[p] = { sent: null, error: null, skipped: false, started_s: null, arrived_s: null };
  for (const e of events) {
    const p = paths[e.path];
    if (!p) continue;
    if (e.kind === 'send') { p.sent = e.ok && !e.skipped; p.skipped = !!e.skipped; p.error = e.error || null; }
    else if (e.kind === 'arrive') p.arrived_s = Math.round((Date.parse(e.at) - t0) / 100) / 10;
    else if (e.kind === 'start') p.started_s = Math.round((Date.parse(e.at) - t0) / 100) / 10;
  }
  const arrived = PATHS.filter((p) => paths[p].arrived_s != null).sort((a, b) => paths[a].arrived_s - paths[b].arrived_s);
  return { id: race.id, at: race.created_at, door: race.door || 'main', reason: race.reason || null, winner: arrived[0] || null, paths };
}

// The approach unlock's lead time when no race has reported yet: one measured race took 22.6 s.
const DEFAULT_LEAD_S = 25;

/**
 * How many seconds before he reaches a door the approach unlock starts a race (docs/DOOR.md § Lobby
 * approach): the median time from a race's start to its first "opened" report, over the races given
 * (summaries, newest first). Races nobody reported are left out; none reported gives DEFAULT_LEAD_S.
 */
function leadSeconds(summaries) {
  const t = summaries.map((s) => Math.min(...Object.values(s.paths).map((p) => (p.arrived_s == null ? Infinity : p.arrived_s))))
    .filter(Number.isFinite).sort((a, b) => a - b);
  if (!t.length) return DEFAULT_LEAD_S;
  const m = t.length >> 1;
  return t.length % 2 ? t[m] : (t[m - 1] + t[m]) / 2;
}

// The main door's pin is at the foot of the entrance steps; climbing them and reaching the door takes
// about this long after the pin (home_trace, Dec 2026: 10-11 s on every arrival). The door holds open only a
// few seconds, so the race aims at the door, not the pin (docs/DOOR.md § Lobby approach).
const PIN_TO_DOOR_S = 10;

/** The approach's lead time: a race's measured time to open, less the walk from the pin to the door. */
function approachLead(summaries) {
  return Math.max(0, leadSeconds(summaries) - PIN_TO_DOOR_S);
}

// An approach this soon after he left the apartment is him walking OUT past the lobby doors to the car,
// not up to them, so it starts no race (docs/DOOR.md § Lobby approach).
const LEFT_HOME_MS = 10 * 60e3;

/**
 * Whether an approach at `at` comes right after he left home: the front door opened (`opens`, door_events
 * 'opened') or one of his devices went unheard over Bluetooth (`leaves`, presence_events 'leave') within
 * LEFT_HOME_MS before it. Times are ms. Answers { leaving, why }.
 */
function leavingHome(at, { opens = [], leaves = [] }) {
  const recent = (xs) => xs.filter((t) => t <= at && at - t <= LEFT_HOME_MS);
  const o = recent(opens), l = recent(leaves);
  if (!o.length && !l.length) return { leaving: false, why: null };
  const latest = Math.max(...o, ...l);
  const what = o.includes(latest) ? 'the front door opened' : 'his phone or watch left over Bluetooth';
  return { leaving: true, why: `not raced: ${what} ${Math.round((at - latest) / 1000)} s before, so he was leaving` };
}

// Whether he is out of the building at `at`: an approach can only be him coming back if the last
// elevator ride the phone saw before it went DOWN. Any ride up (unlocked, no_exit, disabled,
// unlock_failed) means he is upstairs again; `not_ride` is not a ride. No ride at all is not out.
function wentDown(at, rides = []) {
  const last = rides.filter((r) => r.outcome !== 'not_ride' && Date.parse(r.at) <= at)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  if (last && last.outcome === 'down') return { out: true, why: null };
  return { out: false, why: last ? `not raced: the last elevator ride (${last.at}) went up, so he is upstairs`
    : 'not raced: no elevator ride down on record, so he is upstairs' };
}

module.exports = { PATHS, DOORS, CODEWORD, VALID_MS, DEFAULT_LEAD_S, LEFT_HOME_MS, message, judgeArrival, summarize, leadSeconds, approachLead, PIN_TO_DOOR_S, leavingHome, wentDown };
