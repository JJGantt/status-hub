'use strict';
// The Menu app's failures (repo Menu, MenuApp/AppLogger.swift; routes/public.js /api/cg/failures): what each
// one the owner's phone or watch sends becomes at the ops responder.
//
// The app sends every failed step it logs, and each is reported unless it is reported already: the hub
// reports its own 5xx when it answers one (lib/httpfail.js), and an unreadable clip when it refuses it (422).
// Anthropic's 5xx looks like the hub's in the app's log, except that its body is `{"type":"error",…}`.
//
// A failure of the network itself is counted rather than raised: the restaurant's signal is weak, and the
// app runs on its saved copy and sends an order again by itself.

const HUB_REPORTED = /\bhttp\((422|5\d\d)\)/;
// The app writes one either way: `HTTP 502: {…}`, or Swift's own `httpError(502, "{\"error\":…}")`, quotes escaped.
const HTTP_5XX = /^HTTP 5\d\d\b|^(?:\w+\.)*httpError\(5\d\d,/;
const ANTHROPIC_BODY = /\\?"type\\?":\s*\\?"error\\?"/;
const NETWORK = /NSURLErrorDomain|timed out|connection was lost|appears to be offline|could not connect to the server|hostname could not be found|secure connection to the server cannot be made/i;

const clip = (v, n) => String(v == null ? '' : v).slice(0, n);

/** One failure the app sent → `{ message, context, occurrence }`, or null when it is reported elsewhere. */
function menuFailure(f) {
  if (!f || typeof f !== 'object' || typeof f.kind !== 'string' || !f.kind) return null;
  const error = clip(f.error, 1000);
  if (HUB_REPORTED.test(error) || (HTTP_5XX.test(error) && !ANTHROPIC_BODY.test(error))) return null;
  const device = f.device === 'watch' ? 'watch' : 'phone';
  return {
    message: `menu ${device} ${clip(f.kind, 60)}${f.tool ? ` (${clip(f.tool, 60)})` : ''}: ${error.slice(0, 300)}`,
    context: { at: clip(f.at, 40), build: clip(f.build, 20), interaction: clip(f.interaction_id, 36),
      look: 'app_logs where interaction_id is that one (Menu CLAUDE.md, app_logs)' },
    occurrence: NETWORK.test(error),
    // What the app knew (its CrashReport), as it came: the responder rebuilds it. Trusted, behind the owner's token.
    ...(f.diagnostic && typeof f.diagnostic === 'object' ? { diagnostic: f.diagnostic, trusted: true } : {}),
  };
}

module.exports = { menuFailure };
