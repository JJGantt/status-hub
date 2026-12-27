'use strict';
// Date helpers in the display timezone, shared by the server's modules.
//
// The zone is MUTABLE and follows the user, because "4pm" means 4pm wherever the user actually is — a
// reminder set for 4pm should not fire at 1pm after a flight west. The phone reports its IANA zone
// when it registers for push; the hub persists it in app_settings.display_tz and calls setTZ().
// Everything time-shaped reads through here, so one value moves reminder firing, the overdue badge,
// the weight-reminder time and the 4am day boundary together.
//
// Note this deliberately does NOT re-interpret stored timestamps. occurred_at values are naive local
// wall-clock strings written by whichever device did the logging (data-layer's now()), so a meal
// logged at 8pm in California is stored "20:00" and reads back as 8pm. Moving the zone changes which
// day boundary those strings are compared against — which is the point — not what they mean.
let TZ = process.env.TZ_DISPLAY || 'America/New_York';
const getTZ = () => TZ;
function setTZ(name) {
  const tz = String(name || '').trim();
  if (!tz || tz === TZ) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch (_) { return false; }  // reject junk
  TZ = tz;
  return true;
}

// A nutrition "day" runs DAY_START_HOUR→DAY_START_HOUR local time, so a late-night
// snack (before 4am) counts toward the day that just ended. This is a display-only
// window over the real occurred_at timestamps — storage is never touched, so changing
// this one number instantly re-groups all history with no migration.
const DAY_START_HOUR = 4;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// One formatter per zone and shape, kept: making one costs a hundred times what using it does, and the surf,
// weather and message lists format a moment per row.
const formatters = new Map();
function formatter(locale, options) {
  const key = locale + JSON.stringify(options);
  let f = formatters.get(key);
  if (!f) formatters.set(key, f = new Intl.DateTimeFormat(locale, options));
  return f;
}

function localDate(d = new Date()) {
  return formatter('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); // YYYY-MM-DD (TZ is read live, not captured)
}
// Today, by the 4am boundary. Read off the wall clock, never by taking four hours from the instant: on the
// two days a year the clocks change, 4am is three or five hours after midnight.
const today4am = () => dayBucketOf(etNowString());
// [start, end) occurred_at bounds for the nutrition day currently in progress.
function nutritionWindow() {
  const hh = String(DAY_START_HOUR).padStart(2, '0');
  const dayStart = today4am(); // pre-4am → prior day
  const dayEnd = localDate(new Date(Date.parse(dayStart + 'T12:00:00Z') + 86400000));
  return { day: dayStart, start: `${dayStart}T${hh}:00:00`, end: `${dayEnd}T${hh}:00:00` };
}
// The trailing n "training days", anchored on the DAY_START_HOUR boundary (NOT calendar midnight)
// so the workout day rolls over at the same 4am line as the nutrition day. A late set (e.g. 1am)
// still counts toward the day that just ended, and "today"/"tomorrow" stay intuitive after midnight
// (the day after a 1am moment is still "today", not "tomorrow"). YYYY-MM-DD, oldest first.
function lastNTrainingDays(n) {
  const today = today4am();
  const anchor = new Date(today + 'T12:00:00Z'); // noon-UTC anchor avoids day flips
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(anchor.getTime() - i * 86400000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
// Which 4am-day a naive-local occurred_at timestamp belongs to (matches nutritionWindow()).
function dayBucketOf(ts) {
  const m = String(ts).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return String(ts).slice(0, 10);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - DAY_START_HOUR, +m[5], +(m[6] || 0))).toISOString().slice(0, 10);
}

// "now" as a naive-local wall-clock timestamp in the display TZ → "YYYY-MM-DDTHH:MM:SS"
// (the format nutrition_entries.occurred_at and sets.occurred_at are stored in).
function nowNaiveLocal() {
  return etStringAt(new Date());
}

// A moment as local wall-clock in the display timezone, 'YYYY-MM-DDTHH:MM:SS'. Reminder due times
// are stored as local-naive ISO strings, so rendering into the same shape lets them be compared (and
// written) as plain strings with no UTC offset math anywhere.
function etStringAt(d) {
  const p = formatter('en-CA', { timeZone: getTZ(), hour12: false, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d);
  const g = (t) => p.find((x) => x.type === t).value;
  const hh = g('hour') === '24' ? '00' : g('hour'); // Intl can emit 24 for midnight
  return `${g('year')}-${g('month')}-${g('day')}T${hh}:${g('minute')}:${g('second')}`;
}
const etNowString = () => etStringAt(new Date());

module.exports = { formatter, today4am, getTZ, setTZ, DAY_START_HOUR, MON, localDate, nutritionWindow, lastNTrainingDays, dayBucketOf, nowNaiveLocal,
                   etStringAt, etNowString };
