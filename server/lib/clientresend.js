'use strict';
// A device's log batch sent again after the hub already stored it (routes/voice.js /api/clientlog).
//
// The watch (apps/Watch/Hub.swift LogOutbox) and the iPhone app (apps/Shared/ClientLog.swift) keep each
// line until the hub has answered for its batch. When the batch is stored but the answer is lost (the
// watch moving between the phone's relay and its own Wi-Fi drops the 204 in flight), the device sends
// the same lines again with its next batch, and every failure among them would be reported a second
// time as a fresh incident. So a batched line exactly equal to one accepted in an EARLIER request is
// dropped. Lines alike within one batch are kept: each is its own call on the device. Every line
// carries the device's own time to the millisecond, so two real events do not share every field. Builds
// that stamped to the second made a real repeat in the same second, sent in the next batch, look like a
// resend (a watch-link flap can log the same state twice in one second).
//
// A batch counts as accepted only once it is stored (`settle(true)` after the write), because a batch the
// hub failed to store is sent again on purpose and must not be dropped. A resend can arrive while the
// first copy is still being written (the watch's `Hub.resending` retries a request whose connection
// dropped, and the hub may already hold it), so a batch sharing lines with one still in flight waits for
// that one to settle before it is checked; without the wait both copies pass and both are stored. The
// memory is the process's, so a resend that crosses a hub restart still comes through twice.

const crypto = require('crypto');

const KEEP_MS = 24 * 3600e3;
const CAP = 50000;

const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v);
const keyOf = (l) => crypto.createHash('sha1').update(canonical(l)).digest('base64');

function createResendGuard({ keepMs = KEEP_MS, cap = CAP } = {}) {
  const seen = new Map();      // line key -> when it was accepted (insertion order is age order)
  const inFlight = new Map();  // line key -> promise settled when the batch carrying it is stored or not

  function prune(now) {
    for (const [k, at] of seen) {
      if (seen.size <= cap && now - at < keepMs) break;
      seen.delete(k);
    }
  }

  return {
    /**
     * The lines of this batch not already accepted from an earlier one, and how many were dropped, once
     * any earlier batch still in flight with the same lines has settled. `settle(stored)` must be called
     * exactly once afterwards: true marks the kept lines accepted, false lets them come again.
     */
    async take(lines, now = Date.now()) {
      const keys = lines.map(keyOf);
      for (;;) {
        const waits = [...new Set(keys.map((k) => inFlight.get(k)).filter(Boolean))];
        if (!waits.length) break;
        await Promise.all(waits);
      }
      prune(now);
      const keptKeys = [];
      const kept = lines.filter((l, i) => !seen.has(keys[i]) && keptKeys.push(keys[i]));
      let release;
      const done = new Promise((r) => { release = r; });
      for (const k of keptKeys) inFlight.set(k, done);
      let settled = false;
      return {
        kept,
        dropped: lines.length - kept.length,
        settle(stored, at = Date.now()) {
          if (settled) return;
          settled = true;
          for (const k of keptKeys) {
            if (inFlight.get(k) === done) inFlight.delete(k);
            if (stored) { seen.delete(k); seen.set(k, at); }
          }
          prune(at);
          release();
        },
      };
    },
  };
}

module.exports = { createResendGuard };
