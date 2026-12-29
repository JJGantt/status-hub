// The sessions pane's list, once it holds EVERY parked session (scrolled to its end, `?parked=all`),
// brought up to date by a payload that holds only the recent ones: a pushed `sessions` frame, which
// carries the PARKED most recently active parked sessions plus any pin (routes/sessions.js).
//
// The incoming payload decides everything it covers: every running session, and every parked one at
// least as recent as its oldest capped row OF THE SAME KIND — the hub caps his sessions (incidents he
// answered among them, `mine`) and incident runs apart, so the two kinds' windows end at different times. Of the held list, only the rows OLDER than that are kept,
// because those are the ones the payload could not have carried. A held row missing from the payload
// for any other reason is gone for real (hidden, ended, resumed as a new row) and stays gone; keeping
// it, as a plain "keep whatever the frame lacks" merge does, put it back until the next fetch.
// A held row whose conversation the payload carries under another row id (a resume) is dropped too.
//
// The kept rows go after the payload's, in their own order and renumbered past its last `n`: their own
// `n` is from an older numbering, and a session started since shifts every number in the payload, so
// sorting the two together would move old rows up among the recent ones.
const key = (r) => r.claude_session_id || r.id;
const isRun = (r) => !!r.incident && !r.mine;

export function mergeList(held, incoming) {
  if (!incoming) return held;
  if (!held) return incoming;
  const ev = incoming.evicted || [];
  if (!(incoming.parked_total > ev.length)) return incoming;   // it already lists every parked session
  const res = incoming.resident || [];
  const ids = new Set(), keys = new Set();
  for (const r of [...res, ...ev]) { ids.add(r.id); keys.add(key(r)); }
  const cutoff = {};
  for (const kind of [true, false]) {
    const capped = ev.filter((r) => !r.pinned && isRun(r) === kind).map((r) => Date.parse(r.at)).filter(Number.isFinite);
    cutoff[kind] = capped.length ? Math.min(...capped) : -Infinity;
  }
  const older = (held.evicted || [])
    .filter((r) => !ids.has(r.id) && !keys.has(key(r)) && Date.parse(r.at) <= cutoff[isRun(r)])
    .sort((a, b) => (a.n || 1e9) - (b.n || 1e9));
  if (!older.length) return incoming;
  let n = Math.max(0, ...[...res, ...ev].map((r) => r.n || 0));
  return { ...incoming, evicted: [...ev, ...older.map((r) => ({ ...r, n: ++n }))] };
}

// Opening the chat reads the orchestrator's answers, on every device's list (`/api/sessions/seen`).
let orchMarking = false;
export function markOrchRead() {
  if (orchMarking) return;
  orchMarking = true;
  fetch('/api/sessions/seen', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'orchestrator' }) })
    .then((r) => { if (!r.ok) console.error('orchestrator row: marking the orchestrator read answered ' + r.status); })
    .catch((e) => console.error('orchestrator row: marking the orchestrator read failed', e))
    .finally(() => { orchMarking = false; });
}
