'use strict';
// Which pushes are tried again when they reach no device, and how (routes/notify.js pushAll).
//
// pushAll answers `{ ok: false }` rather than throwing when a push reaches no device, and reports that
// itself unless asked to stay quiet. These are retried, because nothing else ever sends them again and
// each still matters minutes later:
//   - a session's finished reply and a flagged orchestrator answer (routes/conversation.js), keyed by
//     their notification dedupe key, which every attempt checks first;
//   - a permission prompt (routes/prompts.js) and a handoff (routes/handoffs.js): a session is stalled
//     until he acts, so both are retried only while still unanswered / open;
//   - a written report's announcement (lib/jobs.js), which is flagged notified at once so the next tick
//     does not send it again; the retry carries it instead.
// Not retried: a reminder (dueTick already tries again on its next tick, until it is delivered), and a
// door-pin answer (routes/doorpin.js), which is about a door that has already moved on by the retry.
//
// A permanent answer (APNs not configured, no device registered) is not retried: an attempt in two
// minutes would answer the same. Every other failure (APNs refusing or unreachable, the device token read
// failing) is. A retry is an occurrence; only the last failure, or a permanent one, is an error. The
// retry lives in the process, so a hub restart in the two and a half minutes it spans ends it, and the
// push is not sent.
const PERMANENT = new Set(['apns not configured', 'no device tokens']);
const RETRY_MS = [30_000, 120_000];

/** Runs `fn` until it returns, waiting `delays[i]` after its i-th throw; the last throw is rethrown. */
async function retrying(tag, fn, delays = RETRY_MS) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i >= delays.length) throw e;
      console.warn(tag, `${e.message} (will retry)`);
      await new Promise((r) => setTimeout(r, delays[i]));
    }
  }
}

/** For a pushAll answer given `{ quiet: true }`: returns when it was delivered, or when it cannot be (logged
 * as an error), and throws for `retrying` to try again otherwise. */
function delivered(tag, r) {
  if (r && r.ok) return r;
  const detail = (r && r.detail) || 'no answer';
  if (PERMANENT.has(detail)) { console.error(tag, `push not sent: ${detail}`); return r; }
  throw new Error(`push reached no device: ${detail}`);
}

/** pushAll with the retry above: `still()` (optional) is asked before each retry whether the push is
 * still wanted. Resolves once delivered or given up; a last failure is logged as an error, never thrown. */
async function pushRetried(pushAll, tag, args, { still, delays = RETRY_MS } = {}) {
  const [kind, title, body, key, extra] = args;
  let first = true;
  try {
    await retrying(tag, async () => {
      if (!first && still && !(await still())) { console.log(tag, 'retry dropped: no longer wanted'); return; }
      first = false;
      delivered(tag, await pushAll(kind, title, body, key, extra, { quiet: true }));
    }, delays);
  } catch (e) { console.error(tag, e.message); }
}

module.exports = { retrying, delivered, pushRetried, PERMANENT, RETRY_MS };
