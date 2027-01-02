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

// Seconds from a race's start to the door standing open, plus a little of the time it stays open (about 8 s).
// Dec 26 2026: the north door was open 17 s after the race started (docs/DOOR.md § Lead time). A constant,
// not a median of the phone's reports: only a few races ever reported, so a median jumps when one of them
// leaves the window, and a short lead stops the approach firing at all.
const OPEN_S = 18;
// The main door's pin is at the foot of the entrance steps, and the climb to the door comes after it. The
// other pins are at their doors.
const PIN_TO_DOOR_S = { main: 8 };

/** How many seconds before he reaches each door's PIN the approach unlock starts a race: { door: s }. */
const approachLeads = () => Object.fromEntries(DOORS.map((d) => [d, OPEN_S - (PIN_TO_DOOR_S[d] || 0)]));
// For an app build that reads one lead time for every door (before `leads`): between the two.
const SHARED_LEAD_S = 14;

// An approach this soon after he left the apartment is him walking OUT past the lobby doors to the car,
// not up to them, so it starts no race (docs/DOOR.md § Lobby approach).
const LEFT_HOME_MS = 10 * 60e3;

/**
 * Whether an approach at `at` comes right after he left home: the front door opened (`opens`, door_events
 * 'opened') or one of his devices went unheard over Bluetooth (`leaves`, presence_events 'leave') within
 * LEFT_HOME_MS before it. Times are ms. Climbing the main entrance's steps (`trigger` steps at `door` main)
 * is him coming back however recently he left: leaving goes down them. So is an approach the phone calls
 * `returning`: he was outside, away from every door, and turned back on foot (a run to the car). Answers { leaving, why }.
 */
function leavingHome(at, { opens = [], leaves = [], door = null, trigger = null, returning = false }) {
  if (returning) return { leaving: false, why: null };
  if (trigger === 'steps' && door === 'main') return { leaving: false, why: null };
  const recent = (xs) => xs.filter((t) => t <= at && at - t <= LEFT_HOME_MS);
  const o = recent(opens), l = recent(leaves);
  if (!o.length && !l.length) return { leaving: false, why: null };
  const latest = Math.max(...o, ...l);
  const what = o.includes(latest) ? 'the front door opened' : 'his phone or watch left over Bluetooth';
  return { leaving: true, why: `not raced: ${what} ${Math.round((at - latest) / 1000)} s before, so he was leaving` };
}

// When a ride happened. `at` is when its row was stored, about a minute later.
const rideAt = (r) => r.started_at || r.at;

// Whether he is out of the building at `at`: an approach can only be him coming back if the last
// elevator ride the phone saw before it went DOWN. Any ride up (unlocked, no_exit, disabled,
// unlock_failed) means he is upstairs again; `not_ride` is not a ride. No ride at all is not out.
function wentDown(at, rides = []) {
  const last = rides.filter((r) => r.outcome !== 'not_ride' && Date.parse(rideAt(r)) <= at)
    .sort((a, b) => Date.parse(rideAt(b)) - Date.parse(rideAt(a)))[0];
  if (last && last.outcome === 'down') return { out: true, why: null };
  return { out: false, why: last ? `not raced: the last elevator ride (${rideAt(last)}) went up, so he is upstairs`
    : 'not raced: no elevator ride down on record, so he is upstairs' };
}

// Two unlock shortcuts running at once on his phone are what a race must avoid (docs/DOOR.md § One message
// at a time), so an approach to a door whose race is still under way starts no second one.
const RACE_BUSY_MS = 20e3;
/** Whether a race for `door` started within RACE_BUSY_MS before `now` (ms). Answers { busy, why }. */
function raceUnderWay(now, door, races = []) {
  const r = races.find((x) => (x.door || 'main') === door && now - Date.parse(x.created_at) < RACE_BUSY_MS);
  return r ? { busy: true, why: `not raced: a race for ${door} started ${Math.round((now - Date.parse(r.created_at)) / 1000)} s before` }
    : { busy: false, why: null };
}

// A climb up the steps often starts a second race for a door the first one has just opened.
const NEAR_MS = 60e3;
/**
 * The last race for the same door in the NEAR_MS before `race`, from `races`, and how many seconds before
 * `race` the phone reported it opened (`arrivals`, lobby_events of kind `arrive`; negative is after, null is
 * never). Null when there was none. It goes with a no-report error: an opened door seconds before says the
 * phone's automation works, and that he was most likely let in.
 */
function earlierRace(race, races = [], arrivals = []) {
  const t = Date.parse(race.created_at);
  const door = (r) => r.door || 'main';
  const prev = races.filter((r) => r.id !== race.id && door(r) === door(race) && Date.parse(r.created_at) <= t && t - Date.parse(r.created_at) < NEAR_MS)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  if (!prev) return null;
  const seconds = (ms) => Math.round((t - ms) / 100) / 10;
  const opened = arrivals.filter((e) => e.race_id === prev.id).map((e) => Date.parse(e.at));
  return { id: prev.id, reason: prev.reason || null, started_s_before: seconds(Date.parse(prev.created_at)),
    opened_s_before: opened.length ? seconds(Math.min(...opened)) : null };
}

// How far apart two positions are, in metres (a flat approximation, good at this size).
const metres = (a, b) => Math.hypot((a.lat - b.lat) * 110540, (a.lng - b.lng) * 111320 * Math.cos(a.lat * Math.PI / 180));
/**
 * What the phone was doing while `race` went unreported, for the error's context. `chunks` are home_trace rows
 * from the race on (`fixes` are [t, lat, lng, accuracy, ...], t in seconds from started_at), `rides` the elevator
 * rides since, `pin` the door's { lat, lng }, `reports` the lobby_events `arrive` rows before it, newest first.
 * Seconds count from the race's start. `uploads` above 0 means the phone had a network; `nearest` is how close he
 * came to the door and when; `ride_up_s` set means he was already in, where the phone may have no signal;
 * `last_report_s_before` says when the automation last worked.
 */
function phoneDuring(race, { chunks = [], rides = [], pin = null, reports = [] }) {
  const t0 = Date.parse(race.created_at);
  const after = (iso) => Math.round((Date.parse(iso) - t0) / 1000);
  let nearest = null;
  for (const c of chunks) for (const [t, lat, lng, accuracy] of c.fixes || []) {
    const s = Math.round((Date.parse(c.started_at) + t * 1000 - t0) / 1000);
    if (!pin || s < 0) continue;
    const m = Math.round(metres({ lat, lng }, pin));
    if (!nearest || m < nearest.m) nearest = { m, at_s: s, accuracy_m: accuracy };
  }
  const uploads = chunks.map((c) => after(c.received_at)).filter((s) => s >= 0);
  const up = rides.filter((r) => !['down', 'not_ride'].includes(r.outcome) && after(rideAt(r)) >= 0).map((r) => after(rideAt(r)));
  return { uploads: uploads.length, last_upload_s: uploads.length ? Math.max(...uploads) : null, nearest,
    ride_up_s: up.length ? Math.min(...up) : null, last_report_s_before: reports.length ? -after(reports[0].at) : null };
}

// A trip out at least this long is one he came back into the building from; a shorter one may have been to
// the mailboxes, passing no lobby door from outside.
const TRIP_MS = 10 * 60e3;
/**
 * Whether he came home without the phone ever noticing him at a lobby door: a ride up (`ride`) whose last
 * ride before it (`rides`) went down at least TRIP_MS earlier, with no approach (`approaches`, any, raced or
 * not) since that ride. The door then stayed shut and nothing else would say so.
 */
function missedApproach(ride, rides = [], approaches = []) {
  if (ride.outcome !== 'unlocked') return false;
  const up = Date.parse(rideAt(ride));
  const prev = rides.filter((r) => r.outcome !== 'not_ride' && Date.parse(rideAt(r)) < up)
    .sort((a, b) => Date.parse(rideAt(b)) - Date.parse(rideAt(a)))[0];
  if (!prev || prev.outcome !== 'down' || up - Date.parse(rideAt(prev)) < TRIP_MS) return false;
  // Within TRIP_MS of the ride: one from when he was leaving says nothing about the way back.
  return !approaches.some((a) => Date.parse(a.at) <= up && up - Date.parse(a.at) < TRIP_MS);
}

module.exports = { PATHS, DOORS, CODEWORD, VALID_MS, OPEN_S, SHARED_LEAD_S, LEFT_HOME_MS, RACE_BUSY_MS, message, judgeArrival, summarize, approachLeads, leavingHome, wentDown, raceUnderWay, NEAR_MS, earlierRace, phoneDuring, missedApproach };
