// **Spoken commands** (docs/HUB-INTERNALS.md § Spoken commands). A command sent through the navbar's
// speaker button has its replies read aloud HERE, on the device that sent it: the orchestrator's own
// reply (`request_id`), and the reply of a session that command dispatched, relayed into the thread
// later (`reply_to`, voice-pipeline orchestrator/src/relay.js). Nothing else is spoken.
//
// The device remembers which commands it sent that way, in localStorage, because a session's answer
// can land many minutes later, after the page has been suspended or reloaded. A reply missed while the
// page was asleep is read when the thread resyncs (`onThread` hands this `null`), not lost.
import { speak, speaking } from './speak.js';
import { reportPageOccurrence } from './shared.js';

const REQS = 'hub-speak-reqs';       // { requestId: sentAtMs }
const SAID = 'hub-speak-said';       // message ids already read aloud, newest last
// How long a spoken command's replies are still worth reading out. A dispatched session can run for a
// long while; past this, a reply arriving is read in the thread like any other.
const KEEP_MS = 3 * 60 * 60 * 1000;

function load(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key) || ''); return v && typeof v === 'object' ? v : fallback; }
  catch (_) { return fallback; }
}
function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (_) {} }

function live() {
  const reqs = load(REQS, {});
  const now = Date.now();
  let pruned = false;
  for (const [id, at] of Object.entries(reqs)) if (now - at > KEEP_MS) { delete reqs[id]; pruned = true; }
  if (pruned) save(REQS, reqs);
  return reqs;
}

/** A command this device sent through the speaker button, by its voice_requests id. */
export function rememberSpoken(requestId) {
  if (!requestId) return;
  const reqs = live();
  reqs[requestId] = Date.now();
  save(REQS, reqs);
}

const queue = [];
function next() {
  if (speaking() || !queue.length) return;
  const row = queue.shift();
  log({ ev: 'speak-auto', id: row.id, request: row.request_id || row.reply_to, session: row.session_id || null });
  speak(row.text, next);
}

function log(obj) {
  try { navigator.sendBeacon('/api/clientlog', new Blob([JSON.stringify({ src: 'phone', ...obj })], { type: 'application/json' })); }
  catch (_) {}
}

/** One thread row: read aloud if it answers a spoken command from this device and has not been already. */
export function considerRow(row) {
  if (!row || row.role !== 'assistant' || row.done === false || row.ignored || !row.text) return;
  const owner = row.request_id || row.reply_to;
  if (!owner || !live()[owner]) return;
  const said = load(SAID, []);
  if (!Array.isArray(said) || said.includes(row.id) || queue.some((q) => q.id === row.id)) return;
  save(SAID, [...(Array.isArray(said) ? said : []), row.id].slice(-50));
  queue.push(row);
  next();
}

/** The thread resynced (a reconnect, the page coming back): read whatever landed while it was away. */
export async function resync() {
  if (!Object.keys(live()).length) return;
  try {
    const r = await fetch('/api/voice-messages?focus=hub&limit=30&history=1');
    if (!r.ok) throw new Error('voice-messages ' + r.status);
    for (const row of await r.json()) considerRow(row);
  } catch (e) {
    reportPageOccurrence('spoken replies: resync failed', String(e.message || e));
  }
}
