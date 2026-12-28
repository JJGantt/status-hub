'use strict';
// What the surf app (Gnarcast, the surf-app repo) reports to `POST /api/surf/log` → what goes to the ops
// responder.
//
// THE ROUTE IS PUBLIC: that app has no credential, and an app that ships in a public repo cannot hold one.
// Whatever reaches the responder is read by the agent an incident starts, so nothing a caller WROTE is
// passed on: a line is a place and an event from the lists below plus a few numbers, and every sentence is
// built here. Its `diagnostic` (the app's CrashReport: a crash's threads, the errors, the steps) goes on as it came
// and unmarked, and the responder rebuilds it field by field (health responder/README.md § Crash reports). A failure the app names that is not listed yet is still reported, as `unlisted`.

const PLACES = new Set(['phone', 'watch', 'widget']);
const EVENTS = {
  'feed-failed': 'could not read /api/surf/live',
  'feed-unreadable': 'could not decode /api/surf/live',
  'page-failed': 'could not load the /surf page',
  'page-stopped': 'the /surf page\'s web process was ended',
  'page-error': 'a script error on the /surf page',
  'app-crashed': 'the app crashed',
  'app-hung': 'the app hung',
  'app-ended': 'the app was ended while in front, with nothing said',
  'app-cpu': 'the app was reported for its CPU use',
  'app-disk': 'the app was reported for its disk writes',
};
// A number and what it is: `code` an NSURLError or signal, `status` an HTTP status, `line`/`col` in the
// page's script, `times` how many in a row, `build` the app's.
const NUMBERS = ['code', 'status', 'line', 'col', 'times', 'build'];
const MAX_LINES = 50;
const PER_HOUR = 30;
// The largest diagnostic passed on: a crash with every thread is about 100 KB.
const MAX_DIAGNOSTIC = 600e3;

/** One line → `{ message, context, occurrence }`, or null when it is not to be reported. */
function surfReport(l, now = Date.now()) {
  if (!l || typeof l !== 'object') return null;
  const place = PLACES.has(l.place) ? l.place : 'app';
  const n = {};
  for (const k of NUMBERS) if (Number.isSafeInteger(l[k])) n[k] = l[k];
  // The hub reported its own failure when it answered with one (lib/httpfail.js).
  if (n.status >= 500 && n.status < 600) return null;
  const what = Object.hasOwn(EVENTS, l.ev) ? EVENTS[l.ev] : 'unlisted failure (server lib/surflog.js EVENTS)';
  const why = n.status ? `: HTTP ${n.status}` : n.code ? `: ${n.code}` : '';
  const at = Date.parse(l.t);
  return {
    message: `surf ${place}: ${what}${why}`,
    context: { ...n, at: new Date(Number.isFinite(at) ? Math.min(at, now) : now).toISOString(), look: 'the surf-app repo, CLAUDE.md § Failures' },
    ...(l.diagnostic && typeof l.diagnostic === 'object' && JSON.stringify(l.diagnostic).length <= MAX_DIAGNOSTIC ? { diagnostic: l.diagnostic } : {}),
    // `warn`: a failure the app outlasts by itself (offline, a retry already due). Counted, not raised.
    occurrence: l.level === 'warn',
  };
}

/** Takes the route's body; `report` and `occurrence` are the responder's. At most PER_HOUR reports an hour
 *  leave here, however much a stranger sends; what is over is counted once an hour. */
function createSurfLog({ report, occurrence, places = () => [], perHour = PER_HOUR }) {
  let hour = 0, sent = 0;
  return function take(body, now = Date.now()) {
    const lines = body && Array.isArray(body.lines) ? body.lines.slice(0, MAX_LINES) : [];
    for (const l of lines) {
      const r = surfReport(l, now);
      if (!r) continue;
      const h = Math.floor(now / 3600e3);
      if (h !== hour) { hour = h; sent = 0; }
      sent += 1;
      if (sent > perHour) {
        if (sent === perHour + 1) occurrence(`more than ${perHour} surf app failures in an hour; the rest are dropped`, { machine: 'client', service: 'surf' });
        continue;
      }
      // The page's script is this server's bundle, so its frames are read here: the running build's lines, which are
      // the wrong ones only for a page left open across a deploy.
      const trace = r.diagnostic && Array.isArray(r.diagnostic.trace) ? r.diagnostic.trace.slice(0, 30).filter((t) => Array.isArray(t) && t.every(Number.isInteger)) : [];
      if (trace.length) r.context.script = places(trace.map(([line, col]) => ['surf.js', line, col])).map((x) => x || '?');
      (r.occurrence ? occurrence : report)(r.message, { machine: 'client', service: 'surf', context: r.context, diagnostic: r.diagnostic });
    }
  };
}

module.exports = { createSurfLog, surfReport, EVENTS, MAX_LINES, PER_HOUR };
