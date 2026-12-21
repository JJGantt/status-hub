// THE ORCHESTRATOR'S CONVERSATION AS A SESSION'S. The session view (cards/repos.js) draws a list of
// prompts, tool calls, thoughts and replies; the hub thread reaches a page as rows (voice_messages),
// commands in flight and a run's activity frames. This holds those and answers with that one list.
//
// `placeAt` is threadorder.js's rule for where a live row goes, passed in so this imports nothing.
const TTL = 5 * 60 * 1000;    // a command or a run whose end never reached this page must not stay up for ever
const KEEP_STEPS = 40;        // how many finished runs keep their steps
const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();

export function orchThread({ placeAt, now = Date.now }) {
  let rows = [];                // oldest first
  const flight = new Map();     // request id (or a local key) -> { text, pics, at }: heard or sent, no row yet
  let steps = [], running = false, stepAt = 0, stepN = 0;   // the run in progress
  const done = new Map();       // reply row id -> the steps of the run that wrote it

  const asked = (rid) => rows.some((r) => r.role === 'user' && r.rid === rid);
  const rowOf = (r) => ({ id: r.id, rid: r.request_id || '', at: r.created_at || '', role: r.role,
    text: String(r.text == null ? '' : r.text).trim(), pics: Array.isArray(r.attachments) ? r.attachments : [],
    ctx: !!r.ctx_break, sid: r.session_id || '', session: r.session_id ? (r.session_label || '') : '',
    engine: /^(credits|codex)$/.test(r.engine || '') ? r.engine : '' });
  // `working` carries a transcript cut to a few hundred characters, so a long command never equals its own row.
  const same = (cut, whole) => { const a = norm(cut), b = norm(whole); return !!a && (a === b || (a.length >= 200 && b.startsWith(a))); };

  function put(raw) {
    if (!raw || (raw.role !== 'user' && raw.role !== 'assistant')) return null;
    const row = rowOf(raw);
    if (row.role === 'user') {
      flight.delete(row.rid);
      for (const [k, f] of flight) if (f.text && same(f.text, row.text) && !f.named) { flight.delete(k); break; }
    } else if (row.rid) flight.delete(row.rid);
    const i = rows.findIndex((r) => r.id === row.id);
    if (i >= 0) { rows[i] = { ...row, ctx: rows[i].ctx || row.ctx }; return null; }   // an update, in place
    rows.splice(placeAt(rows, row), 0, row);
    return row;
  }
  function endRun() { steps = []; running = false; }

  return {
    // A live row. A reply of the orchestrator's own takes the steps of the run that wrote it; one relayed
    // from a session belongs to no run here.
    take(raw) {
      const row = put(raw);
      if (!row || row.role !== 'assistant' || row.sid) return;
      flight.delete('heard');
      if (steps.length) {
        done.set(row.id, steps);
        if (done.size > KEEP_STEPS) done.delete(done.keys().next().value);
      }
      endRun();
    },
    // Rows from a fetch, and what the hub says is still in flight (null: not asked, or no answer).
    merge(list, pending = null) {
      for (const r of list || []) put(r);
      if (!pending) return;
      const live = new Set(pending.map((q) => q.id));
      for (const [k, f] of flight) if (f.named && !live.has(k)) flight.delete(k);
      for (const q of pending) if (!q.always_on) this.heard({ state: q.text ? 'prompt' : 'transcribing', id: q.id, text: q.text });
      if (!pending.length) { flight.delete('heard'); endRun(); }
    },
    // A command on its way in: voiceagent.js onPending's frames. One with an id is the hub's own word for it
    // and takes over whatever this page was showing for the same command.
    heard(p) {
      const text = String(p.text || '').trim();
      if (p.state === 'clear') flight.delete('clip');
      else if (p.state === 'drop') flight.delete(p.id);
      else if (p.id) {
        if (asked(p.id)) return;                 // its row is already here: a late frame
        let was = flight.get(p.id);
        if (!was) {
          const twin = [...flight].find(([k, f]) => !f.named && (k === 'clip' || (text && same(f.text, text))));
          if (twin) { was = twin[1]; flight.delete(twin[0]); }
        }
        flight.set(p.id, { pics: [], at: now(), ...was, text: text || (was && was.text) || '', named: true });
      } else if (p.state === 'transcribing') {
        if (![...flight.values()].some((f) => !f.text)) flight.set('clip', { text: '', pics: [], at: now() });
      } else if (text && ![...flight.values()].some((f) => same(text, f.text))) {
        flight.set('heard', { text, pics: [], at: now() });
      }
    },
    // Words typed here: on screen at once, then known by the request id the hub answers with.
    sent(key, text, pics = []) { flight.set(key, { text, pics, at: now() }); },
    named(key, id) {
      const f = flight.get(key);
      if (!f) return;                            // the hub's frame, or the row itself, got here first
      flight.delete(key);
      if (id && !asked(id) && !flight.has(id)) flight.set(id, { ...f, named: true });
    },
    unsent(key) { flight.delete(key); },
    // One frame of a run: `working` starts it, a tool call or a thought is a step, `done`/`error` end it.
    activity(a) {
      if (a.state === 'done') { running = false; return; }
      if (a.state === 'working') steps = [];
      else steps.push({ key: 's' + (++stepN), kind: a.state === 'text' ? 'text' : 'tool', text: String(a.text || '') });
      running = a.state !== 'error';
      stepAt = now();
    },
    get rows() { return rows; },
    get oldest() { return rows.length ? rows[0].at : ''; },
    lastReply() { return [...rows].reverse().find((r) => r.role === 'assistant') || null; },
    // Everything to draw, in order. A command keeps one key from the moment it is heard to its own row.
    view() {
      const t = now();
      for (const [k, f] of flight) if (t - f.at > TTL) flight.delete(k);
      if (running && t - stepAt > TTL) endRun();
      const items = [];
      rows.forEach((r, i) => {
        if (r.ctx && i > 0) items.push({ key: 'c' + r.id, kind: 'rule' });
        for (const s of done.get(r.id) || []) items.push(s);
        if (!r.text && !r.pics.length) return;
        items.push({ ...r, key: r.role === 'user' && r.rid ? 'p' + r.rid : 'm' + r.id, kind: r.role === 'user' ? 'prompt' : 'reply' });
      });
      for (const [k, f] of flight) items.push({ key: 'p' + k, kind: 'prompt', text: f.text, pics: f.pics, queued: true });
      items.push(...steps);
      return { items, working: running || flight.size > 0 };
    },
  };
}
