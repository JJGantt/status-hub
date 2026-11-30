'use strict';
// Whether a feed the hub asked for happened (routes/logging.js /api/feed). The feed is a feeder_commands
// row the Pi's petlibro-collector (the Mac's as fallback) claims, dispenses and marks `done` once the
// feeder's own last-feed log confirms it, or `failed` with why (data-layer src/feeder.ts, which checks
// its own feeds the same way). The route answers 202 at once; this watches the row's realtime UPDATE
// (lib/realtime.js) and reports a feed that failed, or that reached neither end within TIMEOUT_MS.
//
// At the deadline the row is read once before anything is reported, because realtime can go deaf while
// still subscribed: a feed found done there was done, and the miss is reported as realtime's.
//
// Everything outside is passed in, so the rules are tested without a database:
//   read(id) -> row | null      report(message)      the realtime UPDATE handler calls changed(row)

// The data MCP's own wait (data-layer src/feeder.ts): a dispense cycle is ~25 s before the feeder logs
// it, and the collector confirms after that.
const TIMEOUT_MS = 75_000;

// A claim (claimed_by, data-layer 00178) leaves the status pending; only these end a feed.
const ended = (row) => !!row && (row.status === 'done' || row.status === 'failed');

function createFeedCheck({ read, report, timeoutMs = TIMEOUT_MS }) {
  const waiting = new Map();   // id -> timer

  function settled(row) {
    if (row.status === 'failed') report(`[feeder] feed ${row.id} from the hub failed: ${row.result || 'no reason given'}`);
  }

  function changed(row) {
    if (!row || !waiting.has(row.id) || !ended(row)) return;
    clearTimeout(waiting.get(row.id));
    waiting.delete(row.id);
    settled(row);
  }

  async function deadline(id) {
    waiting.delete(id);
    let row = null;
    try { row = await read(id); } catch (e) {
      report(`[feeder] feed ${id} from the hub: no answer within ${timeoutMs / 1000}s, and reading its row failed: ${e.message || e}`);
      return;
    }
    if (ended(row)) {
      report(`[feeder] feed ${id} reached ${row.status} but realtime never delivered its update to the hub`);
      settled(row);
      return;
    }
    report(`[feeder] feed ${id} from the hub unanswered after ${timeoutMs / 1000}s (status ${row ? row.status : 'missing'}): the collector did not confirm it`);
  }

  /** Starts watching a feed row just written. */
  function watch(id) {
    const t = setTimeout(() => { deadline(id).catch((e) => report(`[feeder] feed ${id} check failed: ${e.message || e}`)); }, timeoutMs);
    t.unref?.();
    waiting.set(id, t);
  }

  return { watch, changed };
}

module.exports = { createFeedCheck, TIMEOUT_MS };
