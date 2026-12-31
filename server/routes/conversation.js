'use strict';
const crypto = require('crypto');
const express = require('express');
// The most of one prompt, reply or thought a session's thread keeps. An hour of dictation is about 50,000
// characters, so this is a guard against a runaway frame, never a length anyone reaches by talking.
const TEXT_MAX = 200000;
const { fail } = require('../lib/httpfail');
const { echoesLaunch } = require('../lib/outcomes');
const { retrying, delivered } = require('../lib/pushretry');

const { replyAdvanced, threadHasReply, THREAD_REPLY_MS } = require('../lib/outcomes');

module.exports = function (ctx) {
  const {
    cleanSaid, gated, pushAll, pushVoice, patiently, sb, sbUpsert, sbWrite, sessionClients, settingsAll,
  } = ctx;

  // ---- A CONVERSATION IS ONE ORDERED LIST OF EVENTS ---------------------------------------------
  //
  // Everything a surface shows of a session — the watch's session page, the phone's — is this list and
  // nothing else: `prompt`, `tool`, `text` (what it says between tool calls) and `reply`, in the order
  // they happened, each with a position (`seq`, given here on arrival) and an identity (`id`). A prompt
  // queued behind a running turn and later read by the model is ONE event at two moments, same id, the
  // second occurrence marking it `seen`; a client draws it where the model took it. A prompt this
  // machine typed for a hub command carries that command's id (`cmd`, from the sender's own
  // `client_msg_id` when it had one), which is how the device that sent the words recognises them
  // coming back and replaces its own placeholder — by id, never by text.
  //
  // Before this, the same facts reached a client down two roads that were not ordered against each
  // other (the live frames, and the row plus `desk_turns`), with no identity linking them, and every
  // consumer reconstructed "what happened, in what order, have I got this already" from text and timing
  // — three of them, each with its own rules, disagreeing in thirteen places. The rule now is the same
  // three lines on every client: the next seq is appended, a gap is fetched, an old seq is ignored.
  //
  // Kept in memory per conversation, capped, and seeded on first touch from `desk_turns` (the finished
  // turns, each in the order it happened) so a cold open or a hub restart has the history; the turn in
  // flight comes back from the host (`logFrame`). `EPOCH` names this process: a client
  // holding events numbered by an earlier one sees a different epoch on the next frame and fetches the
  // list afresh, since seq starts over.
  const EPOCH = Date.now().toString(36);
  const LOG_MAX = 2000;                        // events kept per conversation
  const LOG_IDLE_MS = 24 * 3600 * 1000;        // a conversation nobody has touched this long is dropped
  const sessionLog = new Map();                // conversation -> { seq, events, touched }
  const rowConv = new Map();                   // row id -> conversation (claude_session_id, else the row id)
  const flatText = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const EVENT_KINDS = ['prompt', 'text', 'tool'];   // what a turn holds before its reply

  async function convOfRow(rowId) {
    if (rowConv.has(rowId)) return rowConv.get(rowId);
    let conv = rowId;
    try {
      const rows = await sb(`desk_sessions?id=eq.${encodeURIComponent(rowId)}&select=id,claude_session_id`);
      if (rows && rows[0]) conv = rows[0].claude_session_id || rows[0].id;
    } catch (e) {
      // Never remembered: the row id kept as the conversation would file everything after it apart from the thread.
      throw new Error(`reading ${rowId}'s conversation failed: ${e.message || e}`, { cause: e });
    }
    rowConv.set(rowId, conv);
    return conv;
  }

  function sweepLogs() {
    if (sessionLog.size < 50) return;
    const cutoff = Date.now() - LOG_IDLE_MS;
    for (const [conv, log] of sessionLog) if (log.touched < cutoff) sessionLog.delete(conv);
  }

  // How many finished turns a log is seeded with, from `desk_turns` (filled by a trigger on
  // `desk_sessions`, data-layer 00105), keyed by conversation so the history survives a resume or transfer.
  const SESSION_TURNS = 10;
  // EVERY CALLER WAITS FOR THE ONE SEED. The log is in the map before its seed query returns, so a second
  // caller would otherwise get it empty and append to it: a turn appended and stored meanwhile is then read
  // back by the seed and appended again, and the thread shows that prompt and reply twice.
  // A SEED THAT CANNOT BE READ IS NOT A LOG. It throws and is forgotten, so the next caller reads again: a log
  // rebuilt without the saved rows numbers its events from 1, over the numbers those rows already have.
  async function ensureLog(conv) {
    let log = sessionLog.get(conv);
    if (log) { log.touched = Date.now(); await log.seeded; return log; }
    log = { seq: 0, events: [], touched: Date.now() };
    sessionLog.set(conv, log);
    log.seeded = seedLog(conv, log);
    try { await log.seeded; }
    catch (e) { if (sessionLog.get(conv) === log) sessionLog.delete(conv); throw e; }
    return log;
  }

  // ONE ID IS ONE MESSAGE. A prompt's id is the host's (the transcript record) and a reply's is derived from
  // its turn's `at`, so the same message reaching a view twice by any road is drawn once (`shown` in
  // cards/repos.js). A random reply id is what let a restart draw a turn twice.
  const replyId = (at) => { const ms = at ? Date.parse(at) : NaN; return Number.isFinite(ms) ? `reply:${ms}` : crypto.randomUUID(); };

  // EVERY EVENT IS SAVED THE MOMENT IT IS TAKEN (`session_events`, data-layer 00204), so the list below is a
  // cache of that table, not the record. A restart reads it back exactly — positions, ids, and how far into
  // the host's current turn it had got (`log.cur`), so the host's replay after a restart appends nothing
  // already held. Writes for one conversation go in order, one at a time; the same id written again
  // updates its row (a prompt queued and then read keeps one row, at the position where it was read).
  const SEED_EVENTS = 600;
  const writing = new Map();   // conversation -> the tail of its write chain
  function persist(conv, ev) {
    const row = { conversation: conv, id: ev.id, seq: ev.seq, kind: ev.kind, text: ev.text, at: ev.at || null,
                  seen: ev.kind === 'prompt' ? ev.seen !== false : null, cmd: ev.cmd || null,
                  turn: ev.turn || null, n: Number.isInteger(ev.n) ? ev.n : null };
    const next = (writing.get(conv) || Promise.resolve())
      .then(() => patiently('session_events', () => sbUpsert('session_events', 'conversation,id', row)))
      .catch((e) => console.error(`[sessions] event ${ev.seq} of ${conv} not saved: ${e.message || e}`));
    writing.set(conv, next);
    next.then(() => { if (writing.get(conv) === next) writing.delete(conv); });
  }

  async function seedSaved(conv, log) {
    const rows = await sb(`session_events?conversation=eq.${encodeURIComponent(conv)}` +
      `&select=id,seq,kind,text,at,seen,cmd,turn,n&order=seq.desc&limit=${SEED_EVENTS}`);
    if (!rows || !rows.length) return false;
    rows.sort((a, b) => a.seq - b.seq);
    for (const r of rows) {
      log.events.push({ seq: r.seq, id: r.id, kind: r.kind, text: r.text, ...(r.at ? { at: r.at } : {}),
                        ...(r.kind === 'prompt' ? { seen: r.seen !== false, ...(r.cmd ? { cmd: r.cmd } : {}) } : {}),
                        ...(r.turn ? { turn: r.turn, n: r.n } : {}) });
    }
    log.seq = rows[rows.length - 1].seq;
    const last = [...rows].reverse().find((r) => r.turn && Number.isInteger(r.n));
    if (last) log.cur = { turn: last.turn, n: last.n };
    return true;
  }

  async function seedLog(conv, log) {
    if (!await seedSaved(conv, log)) {
      const turns = ((await sb(`desk_turns?conversation=eq.${encodeURIComponent(conv)}` +
        `&select=at,prompt,reply,events&order=at.desc&limit=${SESSION_TURNS}`)) || []).reverse();
      for (const t of turns) {
        // The turn in the order it happened, where it was stored that way (`storeTurn`); a turn from
        // before that has only what opened it.
        const stored = Array.isArray(t.events) ? t.events.filter((e) => e && EVENT_KINDS.includes(e.kind) && e.text) : [];
        for (const e of stored) {
          log.events.push({ seq: ++log.seq, id: e.id || crypto.randomUUID(), kind: e.kind, text: e.text, at: t.at,
                            ...(e.kind === 'prompt' ? { seen: e.seen !== false, ...(e.cmd ? { cmd: e.cmd } : {}) } : {}) });
        }
        if (!stored.length && t.prompt) log.events.push({ seq: ++log.seq, id: crypto.randomUUID(), kind: 'prompt', text: cleanSaid(t.prompt), seen: true, at: t.at });
        if (t.reply) log.events.push({ seq: ++log.seq, id: replyId(t.at), kind: 'reply', text: cleanSaid(t.reply), at: t.at });
      }
      for (const ev of log.events) persist(conv, ev);
    }
    sweepLogs();
  }

  // A SESSION'S THREAD HOLDS ITS LAUNCH PROMPT FROM THE MOMENT IT EXISTS. The row is written at
  // dispatch, but the host streams the prompt only once Claude Code has started and written it, and a
  // session opened in between would be a blank page. So an empty thread is given the row's launch
  // prompt, marked `launch`; the host's copy of that prompt, when it arrives, is recognised by the
  // dispatch command's id (or, from a host that sent none, by its text) and not appended a second time.
  function seedLaunch(conv, rowId, log, prompt, cmd) {
    const text = cleanSaid(String(prompt || '')).slice(0, TEXT_MAX);
    if (log.events.length || !text) return;
    appendEvent(conv, rowId, log, { id: crypto.randomUUID(), kind: 'prompt', text, seen: true, launch: true,
                                    ...(cmd ? { cmd: String(cmd).slice(0, 64) } : {}) });
  }

  /** Whether `ev` is the host's copy of a seeded launch prompt; the seed then stops standing in for it. */
  function launchEcho(log, ev) {
    if (ev.kind !== 'prompt') return false;
    const seed = log.events.find((e) => e.launch
      && ((ev.cmd && e.cmd === ev.cmd) || echoesLaunch(e.text, ev.text)));
    if (!seed) return false;
    delete seed.launch;
    return true;
  }

  function appendEvent(conv, rowId, log, ev) {
    ev.seq = ++log.seq;
    log.events.push(ev);
    if (log.events.length > LOG_MAX) log.events.splice(0, log.events.length - LOG_MAX);
    log.touched = Date.now();
    persist(conv, ev);
    if (conv.startsWith('agent:')) return;       // an agent's steps are told by routes/agents.js
    const frame = 'event: ev\ndata: ' + JSON.stringify({ conversation: conv, session: rowId, epoch: EPOCH, ev }) + '\n\n';
    for (const res of sessionClients) { try { res.write(frame); } catch {} }
  }

  /** The events of the turn in flight: everything after the last reply. */
  function sinceLastReply(log) {
    let i = log.events.length;
    while (i > 0 && log.events[i - 1].kind !== 'reply') i--;
    return log.events.slice(i);
  }

  // THE LIST SURVIVES A RESTART BECAUSE THE HOST CAN SAY IT AGAIN.
  //
  // This list is in memory, and every deploy empties it. Seeding from `desk_turns` brings back the
  // FINISHED turns; the one in flight exists only on the machine running it, in the transcript. So a
  // host numbers a turn's events (`turn`, the turn's key, and `n`, the position in it — sessionWatch.js
  // in voice-pipeline), and this tracks how far into the current turn the list is (`log.cur`). An event
  // that is not the next one is not appended: the answer is `{ replay, have }`, and the host sends
  // everything after `have` before anything else. An event already held is ignored. Order is therefore
  // the host's, whatever was lost in between.
  //
  // `done` carries the whole turn, which covers a restart with no event after it, and is what is
  // stored: the turn as the transcript has it, not as much of it as this process happened to hear.

  /** A host's frame as the list's event, or null when it is not one or says nothing. */
  function hostEvent(e, agent = false) {
    // An agent's answer is an event like the rest; a session's comes on `done`.
    const kind = e.state === 'said' || e.state === 'queued' ? 'prompt' : EVENT_KINDS.includes(e.state) || (agent && e.state === 'reply') ? e.state : null;
    if (!kind) return null;
    // A thought or a dictated prompt can run to a paragraph; a tool line never needs more than 400.
    const text = cleanSaid(String(e.text || '')).slice(0, kind === 'tool' ? 400 : TEXT_MAX);
    if (!text) return null;
    // An Agent call's event is known by the call's own id, which the agent it started names (routes/agents.js).
    const own = kind === 'prompt' ? e.id : kind === 'tool' ? e.call : null;
    const ev = { id: typeof own === 'string' && own ? own.slice(0, 64) : crypto.randomUUID(), kind, text };
    if (kind === 'prompt') { ev.seen = e.state === 'said'; if (e.cmd) ev.cmd = String(e.cmd).slice(0, 64); }
    return ev;
  }

  const numbered = (e) => e && typeof e.turn === 'string' && e.turn && Number.isInteger(e.n) && e.n > 0;
  const heldOf = (log, turn) => (log.cur && log.cur.turn === turn ? log.cur.n : 0);

  /** Append a turn's numbered events past what the list holds, in the host's order. */
  function takeEvents(conv, rowId, log, turn, events) {
    let have = heldOf(log, turn);
    for (const e of events.filter((x) => x && Number.isInteger(x.n)).sort((x, y) => x.n - y.n)) {
      if (e.n <= have) continue;
      const ev = hostEvent(e, conv.startsWith('agent:'));
      if (ev) { ev.turn = turn; ev.n = e.n; }
      if (ev && !launchEcho(log, ev)) appendEvent(conv, rowId, log, ev);
      have = e.n;
    }
    log.cur = { turn, n: have };
  }

  /** An agent's events onto its own list, as one turn that never ends; answers how far the list goes. */
  function takeAgentEvents(conv, rowId, log, agent, events) {
    const have = heldOf(log, agent);
    // One that skips a step would hide it for good: the host is told where the list stands and sends from there.
    const first = events.length ? Math.min(...events.map((e) => (e && Number.isInteger(e.n) ? e.n : Infinity))) : 0;
    if (events.length && first <= have + 1) takeEvents(conv, rowId, log, agent, events);
    return heldOf(log, agent);
  }

  /** The turn's one-sentence summary onto its `desk_turns` row (data-layer 00133), where get_sessions reads it. */
  async function storeSummary(rowId, at, reply, summary) {
    try { await sbWrite('rpc/desk_turn_summary', 'POST', { conv: await convOfRow(rowId), turn_at: at, turn_reply: reply, turn_summary: summary }); }
    catch (e) { console.error('[sessions] store summary:', e.message); }
  }

  /** The finished turn, in order, onto its `desk_turns` row (data-layer 00118). One write a turn. */
  function storeTurn(conv, at, reply, events) {
    const stored = events.map(({ id, kind, text, seen, cmd }) => ({
      id, kind, text, ...(kind === 'prompt' ? { seen: seen !== false, ...(cmd ? { cmd } : {}) } : {}) }));
    if (!stored.length) return;
    patiently('desk_turn_events', () => sbWrite('rpc/desk_turn_events', 'POST', { conv, turn_at: at, turn_reply: reply, turn_events: stored }))
      .catch((e) => console.error('[sessions] store turn:', e.message));
  }

  /**
   * One activity frame from a host, appended to its conversation's list as the event it is. Returns
   * what the host is told: `{ replay, have }` when the list is missing part of the turn before this.
   */
  async function logFrame(rowId, b, state, text, at) {
    const conv = await convOfRow(rowId);
    const log = await ensureLog(conv);
    const live = sinceLastReply(log);
    if (state === 'replay') {
      if (typeof b.turn === 'string' && Array.isArray(b.events)) takeEvents(conv, rowId, log, b.turn, b.events);
      return {};
    }
    if (state === 'queued' || state === 'said' || state === 'text' || state === 'tool') {
      if (numbered(b)) {
        const have = heldOf(log, b.turn);
        if (b.n > have + 1) return { replay: true, have };
        takeEvents(conv, rowId, log, b.turn, [b]);
        return {};
      }
      // A host that numbers nothing (older than the above): appended as it arrives.
      if (!text) return {};
      if (state === 'text' || state === 'tool') { appendEvent(conv, rowId, log, { id: crypto.randomUUID(), kind: state, text }); return {}; }
      const ev = { id: typeof b.id === 'string' && b.id ? b.id.slice(0, 64) : crypto.randomUUID(),
                   kind: 'prompt', text, seen: state === 'said', ...(b.cmd ? { cmd: String(b.cmd).slice(0, 64) } : {}) };
      if (!launchEcho(log, ev)) appendEvent(conv, rowId, log, ev);
      return {};
    }
    if (state === 'done') {
      // A turn whose reply is already held is not a new turn: the watcher and the tick can both report one
      // turn end, and after a deploy the list is rebuilt from
      // desk_turns and knows nothing of the host's turn keys, so the host's report of the turn that just
      // ended would otherwise append its prompt and reply a second time. `at` is the turn; compared as a
      // time, since the stored one comes back from Postgres in another format.
      const atMs = at ? Date.parse(at) : NaN;
      if (Number.isFinite(atMs) && log.events.some((e) => e.kind === 'reply' && e.at && Date.parse(e.at) === atMs)) return {};
      const whole = typeof b.turn === 'string' && Array.isArray(b.events);
      if (whole) takeEvents(conv, rowId, log, b.turn, b.events);
      else {
        // The tick's report of a turn end the watcher missed carries no list. A turn whose prompt never
        // came as a frame still has it here, from the host's read of the transcript, with the id of the
        // command whose words it is (`prompt_cmd`): the sender's wait for its answer ends on that id.
        const prompt = typeof b.prompt === 'string' ? cleanSaid(b.prompt).slice(0, TEXT_MAX) : '';
        if (prompt && !live.some((e) => e.kind === 'prompt' && flatText(e.text) === flatText(prompt))) {
          appendEvent(conv, rowId, log, { id: crypto.randomUUID(), kind: 'prompt', text: prompt, seen: true,
                                          ...(b.prompt_cmd ? { cmd: String(b.prompt_cmd).slice(0, 64) } : {}) });
        }
      }
      const reply = typeof b.reply === 'string' && b.reply ? cleanSaid(b.reply).slice(0, TEXT_MAX) : text;
      if (!reply) return {};
      const turn = sinceLastReply(log);
      appendEvent(conv, rowId, log, { id: replyId(at), kind: 'reply', text: reply, ...(at ? { at } : {}) });
      if (at) storeTurn(conv, at, reply, whole ? b.events.map((e) => hostEvent(e)).filter(Boolean) : turn);
    }
    return {};
  }

  gated.post('/api/session-activity', express.json({ limit: '8mb' }), async (req, res) => {   // `done` and `replay` carry a whole turn
    const b = req.body || {};
    const session = String(b.session || '');
    if (!session) return res.status(400).json({ error: 'session required' });
    // `said` is THE USER'S WORDS arriving mid-turn — a prompt typed or dictated into a session while it is
    // still working. It has to survive as its own state: collapsed into 'tool' it would be drawn as a
    // tool call, and dropped it would reach the view only when the turn ended, where it renders above
    // steps that had already happened before the user said it.
    // `said` is the user's words at the moment the model SAW them; `queued` is the user's words sent but not yet seen,
    // which a view holds apart rather than placing among steps it was never read between.
    const state = ['done', 'text', 'said', 'queued', 'summary', 'replay'].includes(b.state) ? b.state : 'tool';
    const done = state === 'done';
    // A thought or a dictated prompt can run to a paragraph; a tool line or a row's reply never needs
    // more than 400.
    const text = cleanSaid(String(b.text || '')).slice(0, ['text', 'said', 'queued'].includes(state) ? TEXT_MAX : 400);
    const at = typeof b.at === 'string' ? b.at : null;
    // THE NOTIFICATION IS A SENTENCE, and the machine that produced the reply writes it — it already
    // runs Claude, so no key lives anywhere for this. That takes seconds, and `done` cannot wait: it is
    // what stops a live view showing the caret. So the host sends `done` at once with `summary_coming`,
    // and this holds the push for the `summary` frame behind it. A host that sends no summary (or one
    // whose summariser failed) omits the flag and is notified from `done` exactly as before.
    if (state === 'summary') {
      const summary = typeof b.summary === 'string' && b.summary.trim() ? b.summary.trim() : null;
      if (text) notifySessionReply(session, text, at, summary);
      if (text && summary && at) storeSummary(session, at, text, summary);
      return res.status(204).end();          // not a step: nothing on a wall should draw it
    }
    let answer = {};
    try { answer = await logFrame(session, b, state, text, at); }
    // Refused rather than answered: the host sends a turn's `done` again until the hub takes it, and any other
    // frame comes back in the replay the next one asks for.
    catch (e) { return fail(res, e); }
    if (done && text && b.summary_coming !== true) notifySessionReply(session, text, at);
    res.json(answer);
  });

  // Every session's finished reply, pushed to the phone (and from there the watch) — the final message
  // of each turn, never the tool calls in between. Sent from here because both machines already report
  // every turn end to this endpoint. Keyed by the turn's reply time: the watcher can notice one turn end
  // more than once, and a restart must not buzz again for a reply already delivered (the text hash covers
  // a host that does not send `at` yet). The payload's session_id is what tapping it opens, on the phone
  // and on the watch; SESSION_REPLY is the watch's category with the Open action. Gated by the
  // Settings → Push switch. Of orchestrator replies only a flagged answer is pushed (`notifyAnswer`).
  const sentSessionReplies = new Set();
  async function notifySessionReply(sessionId, text, at, summary) {
    try {
      if (pushOff(await settingsAll())) return;
      const turn = at || crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
      const key = `session-reply:${sessionId}:${turn}`;
      if (sentSessionReplies.has(key)) return;
      sentSessionReplies.add(key);
      if (sentSessionReplies.size > 500) sentSessionReplies.delete(sentSessionReplies.values().next().value);
      await retrying('[session-push]', async () => {
        const seen = await sb(`notifications?dedupe_key=eq.${encodeURIComponent(key)}&select=id&limit=1`);
        if (seen && seen.length) return;
        const [row] = (await sb(`desk_sessions?id=eq.${encodeURIComponent(sessionId)}&select=label,custom_title,repo`)) || [];
        const title = (row && (row.custom_title || row.label || row.repo)) || 'Session';
        // The sentence if there is one, the reply's opening if not. Tapping it opens that session either
        // way — the payload is what the app reads and it is unchanged.
        const body = (typeof summary === 'string' && summary.trim()) ? summary.trim() : text;
        delivered('[session-push]', await pushAll('session', title, body, key,
          { category: 'SESSION_REPLY', payload: { session_id: sessionId } }, { quiet: true }));
      });
    } catch (e) { console.error('[session-push]', e.message); }
  }

  // A reply push whose Supabase call fails (a 522 while Supabase is briefly unreachable), or that reaches
  // no device, is tried again rather than dropped: nothing else ever sends it (lib/pushretry.js). Safe to
  // repeat because every attempt checks the notification's dedupe key first.

  // The Settings → Push switch, which every reply push obeys.
  function pushOff(s) {
    return s.push_enabled !== undefined
      && ['0', 'false', 'off', 'no', ''].includes(String(s.push_enabled).trim().toLowerCase());
  }

  // An orchestrator answer flagged worth reading (voice_messages.needs_read, docs/WATCH.md "Unread
  // answers") is pushed as it lands; no other orchestrator reply ever is. Titled with the user's own words, the
  // answer as the body. Once per row, by its dedupe key, however many times realtime delivers the insert.
  // VOICE_ANSWER is the category both apps register: tapping or dismissing it marks the answer read, and
  // the watch drops it unshown while home is in front with the wrist up.
  async function notifyAnswer(row) {
    // A relayed session reply is flagged too (it is in the inbox), but notifySessionReply already
    // pushed it; a second push would buzz twice for one reply.
    if (row.role !== 'assistant' || !row.needs_read || row.read_at || row.session_id) return;
    try {
      if (pushOff(await settingsAll())) return;
      const key = `voice-answer:${row.id}`;
      await retrying('[answer-push]', async () => {
        if ((await sb(`notifications?dedupe_key=eq.${encodeURIComponent(key)}&select=id&limit=1`)).length) return;
        const [ask] = row.request_id
          ? (await sb(`voice_messages?role=eq.user&request_id=eq.${encodeURIComponent(row.request_id)}&select=text&limit=1`)) || []
          : [];
        const words = String((ask && ask.text) || '').trim();
        const title = words.length > 80 ? words.slice(0, 79) + '…' : words || 'Hub';
        delivered('[answer-push]', await pushAll('answer', title, String(row.text || '').slice(0, 1500), key,
          { category: 'VOICE_ANSWER', payload: { voice_message_id: row.id } }, { quiet: true }));
      });
    } catch (e) { console.error('[answer-push]', e.message); }
  }

  gated.post('/api/voice-activity', express.json(), (req, res) => {
    const b = req.body || {};
    pushVoice('activity', {
      // A thought (state 'text') can run to a paragraph; everything else is a line.
      text: String(b.text || '').slice(0, b.state === 'text' ? 2000 : 400),
      // Preserve 'working' (the command's transcript, once per command), 'done', 'text' (what the model
      // said between tool calls) and 'error' (a command
      // it could not act on, shown as a failure); everything else is a tool call. 'working' is what the TV
      // keys the heard-you pop off, so it must survive intact.
      state: ['done', 'working', 'text', 'error'].includes(b.state) ? b.state : 'tool',
      focus: String(b.focus || 'hub'),
    });
    res.status(204).end();
  });

  /**
   * The newest thing in a conversation's turn in flight — the tool call, the text between two of them, or
   * the prompt it is working on — for the line under a running session's row. Only from a log already in
   * memory: the list is built often, and seeding a log here would be a query per session per build. After
   * a restart the host's next frame replays the turn, so the line comes back with it.
   */
  function liveLine(conv) {
    const log = sessionLog.get(conv);
    const ev = log && sinceLastReply(log).filter((e) => EVENT_KINDS.includes(e.kind)).pop();
    return ev ? { kind: ev.kind, text: flatText(ev.text).slice(0, 400) } : null;
  }

  // THE ROW AND THE THREAD MUST AGREE (lib/outcomes.js `replyAdvanced`): every new reply on a desk_sessions
  // row, from the realtime feed, has to be in its conversation's thread by THREAD_REPLY_MS, or the session
  // view has gone deaf while the list still shows answers. Reported once per row and reply.
  const replySeen = new Map();          // row id -> newest reply_at seen, ms
  const replyReported = new Set();
  const BOOTED = Date.now();
  function rowReplied(row) {
    if (!row || !row.id) return;
    const r = replyAdvanced(replySeen.get(row.id), row.reply_at, BOOTED);
    if (!r) return;
    replySeen.set(row.id, Math.max(r.at, replySeen.get(row.id) || 0));
    if (!r.judge) return;
    const conv = row.claude_session_id || row.id;
    setTimeout(async () => {
      try {
        const log = await ensureLog(conv);
        const key = `${row.id}@${r.at}`;
        if (threadHasReply(log.events, r.at) || replyReported.has(key)) return;
        replyReported.add(key);
        console.error(`[sessions] ${row.id} has a reply at ${new Date(r.at).toISOString()} that its thread never got: the session view is missing it (conversation ${conv})`);
      } catch (e) { console.error(`[sessions] checking ${row.id}'s thread for its reply failed:`, e); }
    }, THREAD_REPLY_MS).unref?.();
  }

  return { EPOCH, convOfRow, ensureLog, liveLine, notifyAnswer, numbered, rowConv, rowReplied, seedLaunch, takeAgentEvents };
};
