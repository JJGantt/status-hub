'use strict';
// Which of the watch's, the phone's and the bedroom TV app's log lines are FAILURES, reported to the ops responder (routes/voice.js
// /api/clientlog), and what each report says.
//
// A failure is reported by default. A line is one when the device marks it (`level: 'error'`, which the
// watch's `Hub.fail`, Watchset's `WatchsetHost.fail`, the watch widgets' door reporter and the iPhone
// app's `ClientLog.fail` all set), when it
// is the watch's `error` line, or when its name says so (`…-failed`, `…-broken`), so a new failure path
// on the watch is reported without anything here naming it. Three kinds are dropped because they are
// already reported elsewhere, never because they look harmless:
//   - `also`: the watch's transport already sent a `request-failed` line for the same error, and this is
//     the call site's line saying what the request was for (apps/Watch/Hub.swift `line`).
//   - a 5xx from the hub: the hub reported its own failure when it answered it (lib/httpfail.js). The
//     watch spells it `status(502)` (Hub.call), `status 502` (LiveStream's dropped stream) or `HTTP 502`.
//   - the hub's own answer that the bedroom TV is not connected (routes/tv.js): giving it sends the Pi a
//     `link` probe, which reports the TV being on with its app dead (data-layer src/tvHome.ts). A TV
//     that is off is not a failure, and the hub alone cannot tell the two apart.

// A line the device marks `level: 'warn'` is a failure it expects to outlast by itself (the watch's no-route
// request while the app is in the background, Hub.swift `requestFailed`): it comes back with `occurrence`
// set, and is counted at the responder rather than raised.

const FAILURE_NAME = /-(failed|broken)$/;
// The listener for the hub's word to stop (Capture.swift watchForHubEnd) lost its connection. The recording
// still ends by the watch's own silence or a press, and a network that broke the recording's stream too is
// raised as `live-broken`, so it is counted. Any other failure of it (an HTTP status) is raised.
const endListenerDropped = (l) => l.ev === 'live-end-failed' && /NSURLErrorDomain/.test(String(l.error));
const HUB_5XX = /status(\(| )5\d\d\b|HTTP 5\d\d/;
const TV_NOT_CONNECTED = 'the TV is off, or its app is not connected to the hub';

const clip = (v, n = 160) => String(v == null ? '' : v).slice(0, n);

// The watch, the iPhone app, and the bedroom TV's companion app (google-tv app/ Report.java).
const SOURCES = new Set(['watch', 'phone', 'tv']);

/** A watch, phone or TV line that is a failure → `{ service, message, context }` to report (with `occurrence`
 * true when it is to be counted instead); else null. */
function clientFailure(l) {
  if (!l || !SOURCES.has(l.src) || typeof l.ev !== 'string') return null;
  const who = l.src;
  const ev = l.ev;
  const occurrence = l.level === 'warn' || endListenerDropped(l);
  if (!(occurrence || l.level === 'error' || ev === 'error' || FAILURE_NAME.test(ev))) return null;
  if (l.also) return null;
  const why = l.error ?? l.why ?? l.msg ?? '';
  if (HUB_5XX.test(String(why))) return null;
  if (String(why) === TV_NOT_CONNECTED) return null;
  const look = `client_log where src=${who} around that time${who === 'watch' ? ' (docs/WATCH.md)' : who === 'tv' ? ' (google-tv docs/VOICE.md § Failures)' : ''}`;
  const context = { at: l.t, build: l.build, look };
  let message;
  if (ev === 'error') {
    message = `${who}: ${clip(l.msg || 'error', 300)}`;
  } else if (ev === 'request-failed') {
    // The path without its query, so one failing route is one incident; the whole path is in context.
    message = `${who} request failed: ${l.method || 'GET'} ${String(l.path || '').split('?')[0]}: ${clip(l.error)}`;
    context.path = l.path;
  } else if (ev === 'send-failed' || ev === 'command-failed' || ev === 'live-broken') {
    message = `${who} ${l.view === 'session' ? 'follow-up' : 'command'} ${ev}: ${clip(l.error)}`;
    Object.assign(context, { id: l.id, view: l.view });
  } else if (ev === 'door-read-failed' || ev === 'door-set-failed') {
    message = `${who} ${l.via === 'control' ? 'door control' : 'door sheet'} ${ev === 'door-set-failed' ? 'could not set' : 'could not read'} the lock: ${clip(l.error)}`;
  } else {
    // Every other field the line carried goes with it: they are what the watch knew at that moment.
    const { src, ev: _e, t, build, level, error, why: _w, msg, page, diagnostic: _d, stack: _s, ...rest } = l;
    message = `${who} ${ev}${page ? ` (${page})` : ''}${why ? `: ${clip(why)}` : ''}`;
    if (Object.keys(rest).length) context.fields = rest;
  }
  if (occurrence) return { service: who, message, context, occurrence };
  // The errors under it, where it was reported and the steps before it; for a crash, its threads (health
  // responder/README.md § Crash reports). Trusted: only the owner's devices hold a login to this route.
  // The TV app sends its stack as text (`stack`).
  return { service: who, message, context, ...(typeof l.stack === 'string' ? { stack: l.stack.slice(0, 30000) } : {}),
    ...(l.diagnostic && typeof l.diagnostic === 'object' ? { diagnostic: l.diagnostic, trusted: true } : {}) };
}

module.exports = { clientFailure, SOURCES };
