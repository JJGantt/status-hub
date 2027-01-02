'use strict';
const express = require('express');
const { fail, logged } = require('../lib/httpfail');
const { pushRetried } = require('../lib/pushretry');

// HANDOFFS: a session stuck on something only Jared can do hands him the screen (docs/HANDOFFS.md).
//
// data-layer's request_handoff inserts a `handoffs` row; the agent on the machine that owns the screen
// screenshots it and marks it open. From then on this is what the phone and the watch talk to:
//
//   GET  /api/handoffs/:id?after=<seq>&wait=<s>   the handoff, held until its screenshot is newer than
//                                                 `after` or it has ended (a held request answered by
//                                                 the agent's update, not a poll)
//   POST /api/handoffs/:id/act                    a tap (x, y as fractions of the screenshot, or of the
//                                                 whole screen with `full`), text, a
//                                                 key, refresh, view (crop ⇄ whole), done or cancel →
//                                                 a handoff_actions row
//   POST /api/handoffs/show                    he opened the Mac's live view from an ask ({id}) or from a session
//                                                 ({session}): the Mac puts that ask's app or tab back in front.
//                                                 `soft`: he came back to a view already open
//   GET  /handoff/:id                             the tap page, for a browser or a notification tap
//
// An open handoff is also ON ITS SESSION (`openFor`, in the session payload), so the phone's and the
// watch's session views show it for as long as it waits, as a permission prompt is shown.
const COLS = 'id,session,target,note,status,image,seq,width,height,taps,typed,error,created_at,updated_at,region,selector,whole,full_image,focus,driver,typing_into';
const view = (r) => r && {
  id: r.id, session: r.session, target: r.target, note: r.note, status: r.status, seq: r.seq,
  img: r.image ? `/img/${r.image}` : null, width: r.width, height: r.height, error: r.error,
  // Clicks and keys done on the screen so far: one sent and refused (the screen had changed) does not move it.
  taps: r.taps || 0,
  // `img` is cropped to the part that matters (a region or an element), for the watch; `whole` is his
  // toggle there to see it all. The phone shows `full`, the whole screen, framed on `focus` (fractions
  // of it), and pinches out to the rest.
  framed: !!(r.region || r.selector), whole: !!r.whole,
  full: r.full_image ? `/img/${r.full_image}` : null, focus: r.focus || null,
  // Values the session knows he will type (his email, a card number): buttons that fill his text box.
  // The field his typing will go into, in fractions of `full` (the phone outlines it and names it on Type).
  typing_into: r.typing_into || null,
};
const KINDS = ['tap', 'text', 'key', 'refresh', 'view', 'done', 'cancel'];
/** How long after he opens an ask its row may turn `open` because of that. */
const OPENING_MS = 30_000;
const KEYS = ['enter', 'tab', 'backspace', 'escape'];

module.exports = function ({ gated, pushAll, pushSessions, sb, sbInsert }) {
  const open = new Map();      // id -> row, for every handoff not yet ended
  const waiters = new Map();   // id -> Set<fn>
  const opening = new Map();   // id -> when he opened it: its row turning `open` is then his doing, not news to push

  const wake = (id) => {
    const ws = waiters.get(id);
    if (!ws) return;
    waiters.delete(id);
    for (const w of ws) w();
  };

  // The open handoff a session row shows, for the session payload: an ask of his before a screen the session
  // drives, then the newest by creation. Never by updated_at, which every screenshot bumps: a session with a
  // drive and an ask open at once flipped between them, and the phone mounted a live view of each.
  const rank = (r) => [r.driver ? 0 : 1, String(r.created_at || '')];
  function openFor(sessionId) {
    let best = null;
    for (const r of open.values()) {
      if (r.session !== sessionId || r.status !== 'open') continue;
      if (!best) { best = r; continue; }
      const [a, b] = [rank(r), rank(best)];
      if (a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])) best = r;
    }
    return view(best);
  }

  async function sessionName(id) {
    if (!id) return null;
    try {
      const rows = await sb(`desk_sessions?id=eq.${encodeURIComponent(id)}&select=label,repo`);
      return rows[0] ? (rows[0].label || rows[0].repo) : null;
    } catch (e) { console.error(`[handoff] session ${id} name read failed:`, e); return null; }
  }

  // Every change to a handoffs row, from realtime. The first screenshot is when he is asked.
  function changed(row) {
    if (!row || !row.id) return;
    const before = open.get(row.id);
    if (['done', 'cancelled', 'failed'].includes(row.status)) open.delete(row.id);
    else open.set(row.id, row);
    wake(row.id);
    // A screen a session drives itself (driver 'session') is pushed too: he sees it is being worked and can
    // watch, though nothing is asked of him. Its note says what the session is doing there.
    // A drive handed over in place (data-layer requestHandoff) is pushed again: it is now his to act on. So is
    // an ask reopened from the queue (data-layer handoffAgent takeFront/promote). Each is a second delivery
    // of the same handoff, so it carries its own dedupe key; the plain key would hit the ledger's unique index.
    const handedOver = before && before.driver === 'session' && !row.driver;
    const reopened = before && before.status === 'queued';
    const key = handedOver ? `handoff-${row.id}-handover-${row.updated_at}`
      : reopened ? `handoff-${row.id}-reopen-${row.updated_at}` : `handoff-${row.id}`;
    const his = Date.now() - (opening.get(row.id) || 0) < OPENING_MS;
    if (row.status === 'open') opening.delete(row.id);
    if (row.status === 'open' && !his && (!before || before.status !== 'open' || handedOver)) {
      // Retried while the handoff is still open (lib/pushretry.js): the session is stalled until he acts.
      sessionName(row.session).then((name) => pushRetried(pushAll, `[handoff] push for ${row.id}:`, ['handoff', name || 'Handoff', row.note || row.target,
        key, { payload: { handoff_id: row.id, ...(row.session ? { session_id: row.session } : {}) } }],
        { still: async () => (open.get(row.id) || {}).status === 'open' }))
        .catch((e) => console.error(`[handoff] push for ${row.id} failed: ${e.message || e}`));
    }
    if (row.session && (row.status !== before?.status || row.seq !== before?.seq)) pushSessions();
  }

  async function load() {
    try {
      const rows = await sb(`handoffs?status=in.(new,queued,open)&select=${COLS}`);
      for (const r of rows || []) open.set(r.id, r);
    } catch (e) { console.error(`[handoff] could not load open handoffs: ${e.message || e}`); }
  }
  load();

  async function read(id) {
    const rows = await sb(`handoffs?id=eq.${encodeURIComponent(id)}&select=${COLS}`);
    return rows && rows[0];
  }

  const uuidOk = (id) => /^[0-9a-f-]{36}$/i.test(id);

  gated.get('/api/handoffs/:id', async (req, res) => {
    const id = String(req.params.id);
    if (!uuidOk(id)) return res.status(400).json({ error: 'bad id' });
    const after = Number(req.query.after ?? -1);
    const wait = Math.min(Math.max(Number(req.query.wait) || 0, 0), 45) * 1000;
    const answer = async () => {
      const r = await read(id);
      if (!r) return res.status(404).json({ error: 'no such handoff' });
      res.json(view(r));
    };
    try {
      const r = await read(id);
      if (!r) return res.status(404).json({ error: 'no such handoff' });
      if (!wait || r.seq > after || !['new', 'open'].includes(r.status)) return res.json(view(r));
      // Held until the agent's next screenshot or the end; the timer only bounds the request, and the
      // client asks again with the same `after`.
      let settled = false;
      const done = () => { if (settled) return; settled = true; clearTimeout(t); answer().catch((e) => fail(res, e, 502, '')); };
      const t = setTimeout(done, wait);
      if (!waiters.has(id)) waiters.set(id, new Set());
      waiters.get(id).add(done);
      req.on('close', () => { waiters.get(id)?.delete(done); settled = true; clearTimeout(t); });
    } catch (e) {
      console.error(`[handoff] read ${id} failed: ${e.message || e}`);
      logged(res).status(502).json({ error: 'could not read handoff' });
    }
  });

  // The session's waiting ask on the Mac, in front or queued: the newest.
  function macAskOf(session) {
    let best = null;
    for (const r of open.values()) {
      if (r.session !== session || r.driver || !/^mac-/.test(r.target) || !['open', 'queued'].includes(r.status)) continue;
      if (!best || String(r.created_at) > String(best.created_at)) best = r;
    }
    return best;
  }

  gated.post('/api/handoffs/show', express.json({ limit: '4kb' }), async (req, res) => {
    const b = req.body || {};
    if (b.id != null && !uuidOk(String(b.id))) return res.status(400).json({ error: 'bad id' });
    if (b.id == null && typeof b.session !== 'string') return res.status(400).json({ error: 'id or session required' });
    try {
      const h = b.id != null ? await read(String(b.id)) : macAskOf(b.session);
      if (b.id != null && !h) return res.status(404).json({ error: 'no such handoff' });
      if (!h || h.driver || !/^mac-/.test(h.target)) return res.json({ ok: true, showing: null });
      if (h.status !== 'open' && !b.soft) opening.set(h.id, Date.now());
      const row = { handoff: h.id, target: h.target, seq: h.seq, kind: 'show', params: { soft: b.soft === true },
        source: String(req.get('user-agent') || '').slice(0, 200) || null };
      if (!(await sbInsert('handoff_actions', row))) throw new Error('insert into handoff_actions failed');
      res.json({ ok: true, showing: h.id });
    } catch (e) {
      console.error(`[handoff] could not put ${b.id || `session ${b.session}'s ask`} back in front: ${e.message || e}`);
      logged(res).status(502).json({ error: 'could not record it' });
    }
  });

  gated.post('/api/handoffs/:id/act', express.json({ limit: '16kb' }), async (req, res) => {
    const id = String(req.params.id);
    if (!uuidOk(id)) return res.status(400).json({ error: 'bad id' });
    const b = req.body || {};
    const kind = String(b.kind || '');
    if (!KINDS.includes(kind)) return res.status(400).json({ error: 'bad kind' });
    // The device it came from (the phone's web view, the watch app, a browser), kept on the row so an
    // action nobody remembers sending can be traced.
    const row = { handoff: id, kind, seq: Number.isInteger(b.seq) ? b.seq : null,
      source: String(req.get('user-agent') || '').slice(0, 200) || null };
    if (kind === 'tap') {
      const x = Number(b.x), y = Number(b.y);
      if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return res.status(400).json({ error: 'x and y are fractions 0-1' });
      // `full`: measured on the whole-screen picture (the phone), not the cropped one (the watch).
      Object.assign(row, { x, y, full: b.full === true });
    }
    if (kind === 'text') {
      if (typeof b.text !== 'string' || !b.text.length) return res.status(400).json({ error: 'text required' });
      row.text = b.text.slice(0, 2000);
    }
    if (kind === 'key') {
      if (!KEYS.includes(b.key)) return res.status(400).json({ error: 'bad key' });
      row.key = b.key;
    }
    try {
      const h = await read(id);
      if (!h) return res.status(404).json({ error: 'no such handoff' });
      if (h.status !== 'open') return res.status(409).json({ error: `handoff is ${h.status}`, handoff: view(h) });
      if (!(await sbInsert('handoff_actions', { ...row, target: h.target }))) throw new Error('insert into handoff_actions failed');
      res.json({ ok: true, seq: h.seq });
    } catch (e) {
      console.error(`[handoff] action on ${id} not recorded: ${e.message || e}`);
      logged(res).status(502).json({ error: 'could not record the action' });
    }
  });

  gated.get('/handoff/:id', (req, res) => {
    const id = String(req.params.id);
    if (!uuidOk(id)) return res.status(400).type('text').send('bad id');
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(`<!doctype html><html><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Handoff</title><link rel=stylesheet href="/app.css"></head>
<body class=handoff-page><script type=module src="/dist/handoff.js"></script></body></html>`);
  });

  return { changed, openFor };
};
