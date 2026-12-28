'use strict';
// Which client log lines are kept in Supabase `client_log` (14 days), and the row each becomes. The hub's
// console alone holds an hour at most, which is not long enough to trace a command lost on the wrist once
// the user mentions it, nor a page request counted days before its watch is crossed.
//
//   - the watch's, the phone's and the TV's lines, except the ones that say nothing a step of a command does
//     not: heartbeats once a minute (the TV's and the phone's alarm) and the watch's per-frame lines.
//   - a page's counted failures (public/shared.js reportPageOccurrence). The responder stores an occurrence's
//     message only, so `detail` (which request it was) is on record here and nowhere else.

const SOURCES = new Set(['watch', 'phone', 'tv']);
const SKIP = new Set(['frame', 'geo', 'alarmclock', 'tvring']);

/** A client log line → its `client_log` row, or null when it stays console-only. */
function keepRow(l, now = Date.now()) {
  if (!l || !l.ev) return null;
  const pageOccurrence = l.src === 'web' && l.ev === 'occurrence';
  if (!pageOccurrence && !(SOURCES.has(l.src) && !SKIP.has(l.ev))) return null;
  // What the device knew at a failure (`diagnostic`, a `stack`) is the responder's, on its error row.
  const { src, ev, t, diagnostic, stack, ...data } = l;
  const at = Date.parse(t);
  // Every row names its time (a batch insert needs the same keys in every row): the device's own clock
  // when it sent one, which is when it happened rather than when it got here.
  return { src, ev: String(ev).slice(0, 40), data, at: new Date(Number.isFinite(at) ? at : now).toISOString() };
}

module.exports = { keepRow };
