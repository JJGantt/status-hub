'use strict';
const { NOTHING_SAID } = require('../lib/transcribe');
const { unconfirmedThread } = require('../lib/outcomes');
const crypto = require('crypto');
const express = require('express');
const { NAME: MACHINE_NAME, STAYS, createDesk, failoverOrder, machineOf, routeCommand, settle } = require('../lib/failover');
const { atMost, shareRuns } = require('../lib/atmost');
const { fail } = require('../lib/httpfail');
const { signDeskCommand } = require('../lib/rowsign');

module.exports = function (ctx) {
  const {
    rowSigner, DESK_STALE_S, EPOCH, SUPABASE_KEY, SUPABASE_URL, TV_SIDEBAR_FONT, TV_SIDEBAR_WIDTH, agentLine, agentsOf, cleanSaid, convOfRow, ensureLog, gated, liveLine,
    markSeen, numbered, putSetting, rowConv, sb, sbInsert, sbRange, sbWrite, seedLaunch, seenMsgIds, sessionClients, settingsAll, pendingPrompt, openHandoff, sessionTabs,
  } = ctx;

  // ---- desk control: repo picker -> a fresh Claude session on a machine ----
  // This server can't touch the machines (it's on Fly), so it only reads what their consumers publish and
  // writes work for them: `repos` is scanned + written there, `desk_commands` is drained there (pi-desk on
  // the Pi and on Fly, the orchestrator on the Mac). Where a command goes when its machine cannot take it
  // is lib/failover.js — the same rules as data-layer's desk.ts.
  const MACHINE_COLOR = { mac: '#7d848f', pi: '#4fae72', fly: '#9a7fe0', rented: '#c98b3c' };
  const desk = createDesk({ SUPABASE_URL, SUPABASE_KEY, sb, rowSigner, DESK_STALE_S });
  const { machineAwake } = desk;

  /**
   * Keep a command that could not run — only ever when no machine, Fly included, would take it.
   *
   * A dispatched prompt is often minutes of dictated speech that cannot be repeated, so it is parked with
   * the reason rather than dropped. Deliberately not a retry queue — see migration 00067.
   */
  async function deadLetter(kind, payload, machine, reason) {
    const id = crypto.randomUUID();
    const ok = await sbInsert('desk_dead_letters',
      { id, kind, payload, machine, reason, source: 'hub' });
    if (!ok) console.error(`[sessions] could not save the ${kind} that no machine took: ${reason}`);
    return ok ? id : null;
  }

  /**
   * An open_session through the failover order from `asked`; dead-lettered only when nothing took it, and
   * not at all with `save: false` (a retry of one already saved).
   */
  async function openSession(payload, asked, agent = 'claude', routeDeps = desk.deps(agent), { save = true } = {}) {
    const r = await routeCommand('open_session', payload, failoverOrder(asked), routeDeps);
    if (r.ok) return r;
    console.error(`[sessions] open_session "${payload.label || payload.name}": no machine took it: ${r.why}`);
    return { ok: false, why: r.why, saved: save ? await deadLetter('open_session', { ...payload, target: asked }, asked, r.why) : null };
  }

  /**
   * Move a session whose machine is not answering to the next one that resumes it from the mirror — the
   * other home machine, then Fly (data-layer moveElsewhere). `unmovable` is a session nothing can resume
   * (Codex rollouts are not mirrored; a session with no upload has nothing to resume from); `failed` is one
   * no machine took, and the row is back as it was.
   */
  async function moveElsewhere(row, extra = {}, routeDeps) {
    if (row.agent === 'codex') return { kind: 'unmovable', why: 'it is a Codex session, which is not mirrored' };
    if (machineOf(row.worker) === 'rented') return { kind: 'unmovable', why: STAYS };
    if (!row.claude_session_id) return { kind: 'unmovable', why: 'it has no transcript recorded' };
    if (!(await desk.mirrored(row.claude_session_id))) return { kind: 'unmovable', why: 'nothing of its conversation has been mirrored' };
    const source = machineOf(row.worker);
    const r = await desk.resumeMirrored(row, source, failoverOrder(source).slice(1), extra, routeDeps);
    return r.ok ? { kind: 'moved', ...r } : { kind: 'failed', why: r.error };
  }

  /**
   * Words for a session that cannot move start a NEW session in its repo, without the earlier conversation
   * — the work still gets done (data-layer followUpElsewhere). Started from the other home machine.
   */
  async function startInstead(row, prompt, extra, routeDeps) {
    const repos = row.repo ? await sb(`repos?name=eq.${encodeURIComponent(row.repo)}&select=path,name&limit=1`).catch((e) => { console.error(`[sessions] repo ${row.repo} read failed, starting in ~:`, e); return []; }) : [];
    const where = (repos && repos[0]) || { path: '~', name: 'root' };
    const source = machineOf(row.worker);
    const agent = row.agent === 'codex' ? 'codex' : 'claude';
    return openSession({ path: where.path, name: where.name, ...(prompt ? { prompt } : {}),
                         ...(extra.attachments ? { attachments: extra.attachments } : {}),
                         ...(row.label ? { label: String(row.label).slice(0, 60) } : {}),
                         ...(agent === 'codex' ? { agent } : {}) },
                       source === 'mac' ? 'pi' : 'mac', agent, routeDeps || desk.deps(agent));
  }

  // Live and parked Claude sessions on the Pi. This is the ambient indicator: what is being worked on,
  // and on which repo — answered by selecting rows rather than by any separate bookkeeping.
  // When a session last did something: its last turn boundary (`active_at` — a prompt sent or a turn
  // finished), falling back for rows written before that column existed. Sessions are ordered, numbered
  // and focused by it everywhere. Not `last_seen`, which every reconcile tick touches (the list would
  // reshuffle every 30s), and not `started`, which kept a session in use below newer idle ones.
  const sessionActivity = (s) => new Date(s.active_at || s.reply_at || s.started).getTime();
  const byActivity = (a, b) => sessionActivity(b) - sessionActivity(a);

  // The session payload every surface renders — built in one place so the endpoint and the push cannot
  // drift into disagreeing about what a session list is.
  //
  // THE SURFACES DO NOT POLL THIS. `desk_sessions` and `desk_pins` are in the realtime
  // publication (data-layer migration 00104), so a change to any of them pushes a fresh payload the
  // moment it happens; a client's own fetch is only the net under a dropped frame or a deaf socket.
  // An ops-responder incident run, drawn as an alert rather than as ordinary work on every surface that
  // shows a session — the lists AND the open session. The responder labels every session it dispatches
  // `Incident: <title>` (health/responder/server.js `dispatch`), and every launcher carries the label
  // across resumes and moves, so the label is the mark.
  const isIncident = (s) => /^Incident: /.test((s && s.label) || '');
  // An incident session that is HIS: he answered it, or its agent escalated a decision to him
  // (desk_sessions.surfaced_at, data-layer 00424). It is listed among his own sessions, still drawn as an
  // incident. `surfaced` is the conversation's newest stamp, since a resume writes a new row.
  const isMine = (s, surfaced) => isIncident(s) && surfaced > 0;
  // A session running on Codex rather than Claude (desk_sessions.agent, data-layer 00148), drawn blue on
  // every surface that marks an incident red, so it is plain at a glance that Claude is not doing the work.
  // An incident outranks it: one row carries one alert, and the red one is the louder fact.
  const isCodex = (s) => !!s && s.agent === 'codex' && !isIncident(s);
  // What a RUNNING session still has going in the background once its turn is over — the descriptions of
  // its background agents, and whether a background shell is running — as its host read them from Claude
  // Code's own records (voice-pipeline discover.js `backgroundOf`). Null when nothing is. Every surface
  // draws it as work in progress, so a reply that handed the work to an agent is not read as the end of it.
  const backgroundOf = (s) => {
    if (!s || s.status !== 'resident') return null;
    const agents = Array.isArray(s.bg_agents) ? s.bg_agents.filter(Boolean) : [];
    // Each shell by the description its Bash call gave it; `shell` alone when one runs that could not be named.
    const shells = Array.isArray(s.bg_shells) ? s.bg_shells.filter(Boolean) : [];
    // `line` is the last thing one of the agents did: what a list row says once the session's own turn is over.
    return agents.length || s.bg_shell ? { agents, shells, shell: !!s.bg_shell, line: agents.length ? agentLine(s.id) : null } : null;
  };

  // PARKED ROWS ARE CAPPED. Every session ever parked stays resumable, and there are hundreds; every
  // surface drew all of them, and every change to any session pushed the whole list to each one — the
  // watch decoding ~130KB per frame. A list shows the most recent PARKED of each KIND — ordinary sessions
  // (his answered incidents among them) and incident runs counted apart — plus any pinned; `parked_total` says how many there are, and
  // `?parked=all` (the phone's pane, scrolled to its end) asks for the rest. One cap across both kinds
  // lets a burst of incidents fill it, and the phone's Sessions tab, which lists none but his, is then
  // left with a handful of rows and too short to scroll to the end that asks for more.
  const PARKED = 25;

  // Every desk_sessions column the list reads, less the reply and the prompt (`withText`).
  const LIST_COLUMNS = ['id', 'claude_session_id', 'label', 'custom_title', 'repo', 'worker', 'status', 'working',
    'bg_agents', 'bg_shells', 'bg_shell', 'active_at', 'reply_at', 'started', 'seen_at', 'hidden_at', 'surfaced_at', 'summary', 'agent'].join(',');
  // The ids go in the URL, so a long list (`?parked=all`) is read in batches.
  const TEXT_BATCH = 100;
  async function withText(rows) {
    const batches = [];
    for (let i = 0; i < rows.length; i += TEXT_BATCH) batches.push(rows.slice(i, i + TEXT_BATCH));
    const got = await Promise.all(batches.map((b) =>
      sb(`desk_sessions?select=id,last_reply,last_prompt&id=in.(${b.map((s) => encodeURIComponent(s.id)).join(',')})`)));
    const byId = new Map(got.flat().filter(Boolean).map((t) => [t.id, t]));
    for (const s of rows) {
      const t = byId.get(s.id);
      s.last_reply = t ? t.last_reply : null;
      s.last_prompt = t ? t.last_prompt : null;
    }
  }

  // THE ORCHESTRATOR'S OWN CONVERSATION, as a row heading the phone's session list: the hub thread
  // (voice_messages, focus hub) is not a desk session, but it is read the same way — its newest line,
  // and whether an answer has landed since it was last opened. Held in memory and kept current by the
  // realtime voice_messages handler (`orchMessage`), so a build costs no read; seeded once from the
  // database. Read is `app_settings.orch_seen_at`, stamped by opening the chat (`/api/sessions/seen`
  // with id `orchestrator`) on any device, like a session's `seen_at`.
  const ORCH = 'orchestrator';
  const orch = { ready: null, last: null, reply: null, seen: 0 };
  const orchRow = (r) => !!r && (r.focus || 'hub') === 'hub' && (!r.mode || r.mode === 'hub') &&
    (r.role === 'user' || r.role === 'assistant');
  function orchMessage(r) {
    // An UPDATE of a long row arrives without its text (lib/realtime.js); the INSERT already carried it.
    if (!orchRow(r) || !r.created_at || r.text == null) return;
    const t = Date.parse(r.created_at);
    const line = { at: t, text: String(r.text || ''), role: r.role };
    if (!orch.last || t >= orch.last.at) orch.last = line;
    if (r.role === 'assistant' && (!orch.reply || t >= orch.reply.at)) orch.reply = line;
    pushSessions();
  }
  function orchSeed() {
    if (!orch.ready) {
      orch.ready = Promise.all([
        sb('voice_messages?focus=eq.hub&or=(mode.is.null,mode.eq.hub)&role=in.(user,assistant)&order=created_at.desc&limit=1&select=role,text,created_at,focus,mode'),
        sb('voice_messages?focus=eq.hub&or=(mode.is.null,mode.eq.hub)&role=eq.assistant&order=created_at.desc&limit=1&select=role,text,created_at,focus,mode'),
        sb(`app_settings?select=value&key=eq.orch_seen_at`),
      ]).then(([last, reply, seen]) => {
        for (const r of [...(last || []), ...(reply || [])]) {
          const t = Date.parse(r.created_at), line = { at: t, text: String(r.text || ''), role: r.role };
          if (!orch.last || t >= orch.last.at) orch.last = line;
          if (r.role === 'assistant' && (!orch.reply || t >= orch.reply.at)) orch.reply = line;
        }
        const v = seen && seen[0] && Date.parse(seen[0].value);
        if (v > orch.seen) orch.seen = v;
      }).catch((e) => { orch.ready = null; throw e; });
    }
    return orch.ready;
  }
  // What the row says, decided here like every session row's `unread`.
  async function orchView() {
    try { await orchSeed(); } catch (e) { console.error('[sessions] orchestrator row: seeding failed:', e.message); return null; }
    const say = orch.last ? orch.last.text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    return { id: ORCH, at: orch.last ? new Date(orch.last.at).toISOString() : null, say,
             unread: !!orch.reply && orch.reply.at > orch.seen };
  }

  async function buildSessions({ brief: allBrief = false, parked = PARKED } = {}) {
    // The NUMBER the user says out loud, the PINS and the SHOWN session (`focus`: the most recently pinned,
    // else the most recently active running one — what a wall's reply column shows) are
    // desk_sessions_state() in Postgres (data-layer 00164), the one definition the voice tools read too.
    // Pins are a set and head the list; each row says whether it is one. `pinned` says the shown session
    // is a pin rather than automatic.
    // ONLY THE COLUMNS SOMETHING RENDERS, and never the long text for every row. `select=*` over every
    // session ever started was 6 MB a build (last_prompt alone 3.7 MB: pasted messages), and a build runs
    // on every desk_sessions change and every client fetch — on the hub's one core, which is the
    // reply-time of every other route. The reply and prompt are fetched below for the rows being sent.
    // Paged, because a single read stops at Supabase's 1000-row cap and the rows past it would vanish.
    const [sessions, state] = await Promise.all([
      sbRange(`desk_sessions?select=${LIST_COLUMNS}&order=id`),
      sb('rpc/desk_sessions_state'),
    ]);
    for (const s of sessions || []) rowConv.set(s.id, s.claude_session_id || s.id);
    // READ AND HIDDEN ARE PER CONVERSATION, NOT PER ROW. Every resume and every move between machines
    // writes a NEW row for the same conversation, carrying the old reply's `reply_at` and no `seen_at`,
    // so a reply already read would come back unread (and a hidden one back into the list) the moment
    // the session was resumed. The newest stamp on any of the conversation's rows is the one that counts.
    const convStamp = (col) => {
      const m = new Map();
      for (const s of sessions || []) {
        const t = s[col] ? Date.parse(s[col]) : 0;
        const k = s.claude_session_id || s.id;
        if (t > (m.get(k) || 0)) m.set(k, t);
      }
      return (s) => m.get(s.claude_session_id || s.id) || 0;
    };
    const seenOf = convStamp('seen_at');
    const hiddenOf = convStamp('hidden_at');
    const surfacedOf = convStamp('surfaced_at');
    const mine = (s) => isMine(s, surfacedOf(s));
    // What broke, too, is the conversation's: the row a resume writes has no summary of its own.
    const summaries = new Map();
    for (const s of [...(sessions || [])].sort(byActivity)) {
      const k = s.claude_session_id || s.id;
      if (s.summary && !summaries.has(k)) summaries.set(k, s.summary);
    }
    const focus = (state && state.focus && state.focus.session_id) || null;
    const pinned = !!(state && state.focus && state.focus.pinned);
    const pins = new Set((state && state.pins) || []);
    const numbers = (state && state.numbers) || {};
    const numbered = new Map(Object.entries(numbers));
    // One row per conversation, in number order: the rows that have a number.
    // Less the ones the user dismissed (`hide`, below) — but only while nothing newer has happened in
    // them, so a new prompt or reply brings one back without anyone un-hiding it. The voice tools read
    // desk_sessions themselves and never see this filter: hiding is for the surfaces, not the orchestrator.
    const hidden = (s) => !!hiddenOf(s) && hiddenOf(s) >= sessionActivity(s);
    const listed = (sessions || []).filter((s) => numbered.has(s.id) && !hidden(s)).sort((a, b) => numbered.get(a.id) - numbered.get(b.id));
    // Only the fields something renders. A desk_sessions row carries transcript paths, command ids and
    // five timestamps that no surface here reads — 97 rows of them was most of what was left of this
    // response after the replies came out of it. Adding a field to a session view means adding it here.
    const withN = (s) => ({
      id: s.id, n: numbered.get(s.id) || null,
      label: s.label, custom_title: s.custom_title, repo: s.repo,
      // Only a running session can be mid-turn. A parked row can still say `working` if whatever parked
      // it forgot to clear it, and then the sweep runs on a session that has nothing to show.
      worker: s.worker, status: s.status, working: s.status === 'resident' && !!s.working,
      background: backgroundOf(s),
      // What a turn in flight is on right now — its newest tool call, the text between two, or the prompt
      // it started from — so a list opened mid-turn says that rather than the reply to the turn before.
      live: s.status === 'resident' && s.working ? liveLine(s.claude_session_id || s.id) : null,
      claude_session_id: s.claude_session_id,      // presence of a transcript = the transfer button
      // The last prompt or reply — the same instant the list is ordered by, so the times read down in order.
      at: new Date(sessionActivity(s)).toISOString(),
      // UNREAD: a final reply has landed and nobody has opened it since. Tool calls and thoughts do not
      // set `reply_at`, so this marks a finished answer and nothing else — which is the only thing on a
      // session that is actually owed attention. Decided here rather than in the cards because three
      // surfaces draw these rows, and a rule they each re-derive is one they will disagree about.
      unread: !!s.reply_at && Date.parse(s.reply_at) > seenOf(s),
      reply_at: s.reply_at,      // which reply that is, so a page that has shown it knows it has (public/readmarks.js)
      incident: isIncident(s),
      mine: mine(s),
      codex: isCodex(s),
      // Which machine holds it, as the colour of the thin bar on the right of every row. Decided here so
      // the phone, the walls and the watch paint one colour: gray for the Mac (the common case, so it
      // reads as the default), green for the Pi, violet for Fly — none of them amber, red, blue or white,
      // which the unread edge, incidents, Codex and the focus already mean.
      pinned: pins.has(s.id),
      // A permission dialog it is stopped on, `{ id, line }` (routes/prompts.js): every session view
      // offers Approve / Deny while it is here, and every row marks it.
      prompt: pendingPrompt(s.id),
      // A screen it handed over and is waiting on (routes/handoffs.js): every session view shows it.
      handoff: openHandoff(s.id),
      // What it shows beside its conversation (routes/tabs.js): content it put up, live Chrome tabs.
      tabs: sessionTabs(s.claude_session_id || s.id),
      machine: machineOf(s.worker),
      machine_color: MACHINE_COLOR[machineOf(s.worker)],
    });
    // One line of what the session last said, for the rows that only ever show one line. The repos
    // pane cuts `last_reply` to 90 characters for every row it lists; sending the whole reply so it
    // can be thrown away cost 155KB of a 242KB response over 95 parked sessions, which is most of
    // what a phone downloads on a cold load.
    const SAY = 120;
    const say = (s) => cleanSaid(s.last_reply || s.last_prompt || '').replace(/\s+/g, ' ').slice(0, SAY);
    // An INCIDENT row says what is broken, never what the agent last said: the summary its agent recorded
    // (health responder `ops summary`, `desk_sessions.summary`), else the incident's own title. Its replies
    // all open "I fixed incident #N", which in one line says nothing about which incident it was.
    const incidentSay = (s) => (summaries.get(s.claude_session_id || s.id) || String(s.label || '').replace(/^Incident: /, '')).replace(/\s+/g, ' ').slice(0, 300);
    // One that is HIS says both: what broke (`sum`) as its name, and under it what the agent last said,
    // which is the answer he is waiting for.
    // A turn in flight says what it is on now (`live`), the same line the phone's rows draw.
    const brief = (s) => {
      const w = withN(s);
      return { ...w, ...(w.mine ? { sum: incidentSay(s) } : {}), say: w.incident && !w.mine ? incidentSay(s) : w.live ? w.live.text.slice(0, SAY) : say(s) };
    };
    // The whole reply goes only to rows something can render in full: everything resident, plus the
    // most recently active parked one, which is what the home wall falls back to when nothing runs.
    // Cleaned the same way `say` is: the two are the same field, and a reply is not where the two
    // patterns above are expected, but a client showing the whole reply should never be the one place
    // that regresses if one ever does match a reply.
    // `?brief=1` (the watch) gets every row as `brief`: it draws one line per row and opens a session
    // through `/api/sessions/:id`, so a whole reply here is bytes it decodes past.
    const full = allBrief ? brief : (s) => ({ ...brief(s), last_reply: cleanSaid(s.last_reply) });
    const parkedAll = listed.filter((s) => s.status === 'evicted').sort(byActivity);
    const kept = { true: 0, false: 0 };
    const evicted = parkedAll.filter((s) => kept[isIncident(s) && !mine(s)]++ < parked || pins.has(s.id));
    const resident = listed.filter((s) => s.status === 'resident').sort(byActivity);
    const [, orchestrator] = await Promise.all([withText([...resident, ...evicted]), orchView()]);
    return {
      // The orchestrator's conversation, a row of its own at the head of the phone's list (orchView).
      orchestrator,
      // Resident = running now, reachable over Remote Control. Evicted = closed to free the machine
      // but resumable with full context, which is the distinction the panel has to make obvious.
      resident: resident.map(full),
      evicted: evicted.map((s, i) => (i === 0 ? full(s) : brief(s))),
      parked_total: parkedAll.length,
      focus,
      pinned,
      // What the bedroom TV's sidebar shows (§ The TV sidebar): the focused session, or the voice
      // orchestrator's conversation. Here so the sidebar learns a change from the frame it already holds.
      sidebar_view: ['orchestrator', 'content'].includes((await settingsAll()).tv_sidebar_view) ? (await settingsAll()).tv_sidebar_view : 'session',
      // What the agent put on the panel, shown when sidebar_view is `content`.
      sidebar_content: String((await settingsAll()).tv_sidebar_content || ''),
      sidebar_font: Number((await settingsAll()).tv_sidebar_font) || TV_SIDEBAR_FONT,
      sidebar_width: Number((await settingsAll()).tv_sidebar_width) || TV_SIDEBAR_WIDTH,
      // The build, so a page that holds only this stream (the TV sidebar) reloads on a deploy, as every
      // page holding the status frame already does.
      commit: process.env.COMMIT || 'dev',
    };
  }

  // A reply shown in a session's conversation has been read. Stamped from whichever surface showed it,
  // because the list is one list — reading an answer on the phone means it has been read, and the wall
  // should stop flagging it. `at` is the reply that was shown, and the stamp is exactly that: a newer reply
  // the surface had not drawn stays unread, and a host's clock running ahead of the hub's cannot leave a
  // read one unread. It only moves forward. Without `at` (the watch) everything up to now is read.
  gated.post('/api/sessions/seen', express.json(), async (req, res) => {
    try {
      const id = String((req.body && req.body.id) || '');
      if (!id) return res.status(400).json({ error: 'id required' });
      if (id === ORCH) {
        const now = Date.now();
        orch.seen = Math.max(orch.seen, now);
        await putSetting('orch_seen_at', new Date(now).toISOString());
        res.json({ ok: true });
        return pushSessions();
      }
      const shown = Date.parse(req.body.at);
      const stamp = new Date(Number.isFinite(shown) ? shown : Date.now()).toISOString();
      await sbWrite(`desk_sessions?id=eq.${encodeURIComponent(id)}&or=${encodeURIComponent(`(seen_at.is.null,seen_at.lt."${stamp}")`)}`, 'PATCH', { seen_at: stamp });
      res.json({ ok: true });
      pushSessions();   // the mark clears on every open list, not just the one that read it
    } catch (e) { fail(res, e); }
  });

  // Each shape of the list is built once at a time, however many pages ask at once (every one of them does
  // after a deploy, when their streams reconnect together).
  const listBuilds = new Map();   // 'brief|all' -> its shared build
  function sharedList(brief, all) {
    const key = `${brief}|${all}`;
    if (!listBuilds.has(key)) listBuilds.set(key, shareRuns(() => buildSessions({ brief, parked: all ? Infinity : PARKED })));
    return listBuilds.get(key)();
  }
  gated.get('/api/sessions', async (req, res) => {
    try { res.json(await sharedList(req.query.brief === '1', req.query.parked === 'all')); }
    catch (e) { fail(res, e); }
  });

  // One `event: sessions` frame carrying the whole payload, to the wall pool.
  //
  // COALESCED on purpose: opening a session writes `desk_sessions` several times within a few
  // milliseconds, and a frame per change would build and ship the same payload each time. Skipped entirely when nobody is watching, so a dark TV costs nothing.
  let sessionsPushTimer = null;
  // ONE BUILD AT A TIME: each reads every session row there is (900 of them, half a megabyte), and a write
  // every few seconds from each machine would otherwise start a second build before a slow first one ended,
  // piling up on the hub's one core. What changes during a build is in the one that follows it.
  const buildAndPush = atMost(1, async () => {
    if (!sessionClients.size) return;
    let payload;
    try { payload = await buildSessions(); }
    catch (e) { console.error('[sessions] push build failed:', e.message); return; }
    // `sent` lets a client measure how late the frame reached it (the watch reports a late one).
    const frame = 'event: sessions\ndata: ' + JSON.stringify({ ...payload, sent: Date.now() }) + '\n\n';
    for (const res of sessionClients) { try { res.write(frame); } catch {} }
  });
  function pushSessions() {
    if (!sessionClients.size || sessionsPushTimer) return;
    sessionsPushTimer = setTimeout(() => { sessionsPushTimer = null; buildAndPush(); }, 150);
  }

  // Where words for a session's CONVERSATION should go right now. A resume makes a new row and leaves the
  // parked one parked, and `claude --resume` keeps the conversation's id — so it is the conversation,
  // not the row, that has to be asked about. Resuming one that is already running again would start a
  // second process on one transcript, which forks it (SESSIONS.md, one writer). Both machines stamp a
  // resumed row with the resume command's id, and the Pi publishes its conversation id at launch, so
  // every case below is an exact lookup rather than a guess.
  //   { live }    running now — this row, or the one a resume made: type into it
  //   { opening } a resume is still starting: nothing to type into yet
  //   { parked }  nothing running: resume it
  async function conversationNow(row) {
    if (row.status === 'resident') return { live: row };
    const cid = row.claude_session_id;
    if (cid) {
      const live = await sb(`desk_sessions?claude_session_id=eq.${encodeURIComponent(cid)}&status=eq.resident&select=id,worker,status,ended,working&limit=1`);
      if (live && live.length) return { live: live[0] };
    }
    const cmds = await sb(`desk_commands?kind=eq.resume_session&payload->>session=eq.${encodeURIComponent(row.id)}` +
      '&select=id,status&order=created.desc&limit=1');
    const last = cmds && cmds[0];
    if (last && (last.status === 'pending' || last.status === 'running')) return { opening: true };
    if (last && last.status === 'done') {
      const made = await sb(`desk_sessions?command_id=eq.${encodeURIComponent(last.id)}&status=eq.resident&select=id,worker,status,ended,working&limit=1`);
      if (made && made.length) return { live: made[0] };
    }
    return { parked: row };
  }

  // Conversations already reported for opening with nothing from the host (lib/outcomes unconfirmedThread), so one stays one incident.
  const reportedEmpty = new Set();
  const BOOT = Date.now();

  // One session in full, for a surface that shows a single session rather than the list — the watch's
  // session page and the phone's (openSession in cards/repos.js). `/api/sessions` sends most parked
  // sessions' replies only as the one-line `say`. The conversation itself is `events` (see above).
  gated.get('/api/sessions/:id', async (req, res) => {
    try {
      const rows = await sb(`desk_sessions?id=eq.${encodeURIComponent(String(req.params.id))}` +
        '&select=id,label,custom_title,repo,worker,status,working,bg_agents,bg_shell,bg_shells,claude_session_id,last_prompt,last_reply,reply_at,agent,started,prompt,command_id');
      if (!rows || !rows.length) return res.status(404).json({ error: 'no such session' });
      // `prompt` is the launch prompt; the payload's `prompt` is the waiting permission dialog.
      const { started, prompt: launch_prompt, command_id, bg_agents, bg_shell, bg_shells, ...row } = rows[0];
      if (row.last_prompt) row.last_prompt = cleanSaid(row.last_prompt);
      const conv = row.claude_session_id || row.id;
      rowConv.set(row.id, conv);
      const log = await ensureLog(conv);
      seedLaunch(conv, row.id, log, launch_prompt, command_id);
      if (!reportedEmpty.has(conv) && unconfirmedThread({ ...row, started, launch_prompt }, log.events, Date.now(), BOOT)) {
        reportedEmpty.add(conv);
        console.error(`[sessions] ${row.id} opened with nothing from its host in the thread (conversation ${conv})`);
      }
      res.json({ ...row, incident: isIncident(row), codex: isCodex(row), background: backgroundOf({ ...row, bg_agents, bg_shell, bg_shells }),
                 agents: await agentsOf(conv, row.status === 'resident').catch((e) => { console.error(`[agents] reading ${conv}'s agents failed:`, e); return []; }), prompt: pendingPrompt(row.id), handoff: openHandoff(row.id), tabs: sessionTabs(row.claude_session_id || row.id), epoch: EPOCH, events: log.events });
    } catch (e) { fail(res, e); }
  });

  // The list, or the part of it after `since` — what a client fetches when a frame's seq shows a gap.
  gated.get('/api/sessions/:id/events', async (req, res) => {
    try {
      const conv = await convOfRow(String(req.params.id));
      const log = await ensureLog(conv);
      const since = Number(req.query.since);
      const events = Number.isFinite(since) && since > 0 ? log.events.filter((e) => e.seq > since) : log.events;
      res.json({ epoch: EPOCH, conversation: conv, events });
    } catch (e) { fail(res, e); }
  });

  // Appended to a follow-up sent in speak mode. Written for the model, not shown to anyone: the tag is
  // stripped from the prompt everywhere it is displayed.
  const SPEAK_NOTE = '<speak-mode>This reply will be read aloud on his watch. Keep it complete, but as succinct as the content allows, and written for the ear: no tables, code blocks, file paths or URLs unless they are the answer. Do not summarise away anything he needs.</speak-mode>';

  // Words for a session, given any row of its conversation: typed into it while it runs, resumed with
  // them while it is parked, and when its machine is not answering — asleep, or silent for CONFIRM_MS —
  // moved with them to the next machine that will resume it from the mirror (the other home machine, then
  // Fly). The words are for the SESSION, not the machine: the same as data-layer's followUp, and the two
  // have to agree. The phone's follow-up route and CI failures (routes/ci.js) both send through this.
  async function followUpSession(row, opts = {}, depth = 0) {
    const { text = '', attachments = [], spoken = false, msgId = '', seenKey = '', via = null } = opts;
    const reply = (status, body) => ({ status, body });
    const now = await conversationNow(row);
    if (now.opening) return reply(409, { error: 'that session is still opening' });
    const target = now.live || now.parked;
    if (!now.live && !target.claude_session_id) {
      return reply(409, { error: 'that session has no conversation to resume' });
    }
    const machine = machineOf(target.worker);
    const kind = now.live ? 'follow_up' : 'resume_session';
    // Speak mode on the watch (docs/WATCH.md § Speak mode): the reply will be read aloud, so the
    // session is asked to answer for the ear. One line, since it is typed into a terminal, and in a
    // tag that resolvePrompt (voice-pipeline transcripts.js) strips, so every surface shows the user's words.
    const prompt = spoken && text ? `${text} ${SPEAK_NOTE}` : text;
    // The sender's own message id, which the host stamps on the prompt these words become
    // (sessionWatch.js `expectPrompt`), so the sender can replace its placeholder for them by id when they
    // come back as an event. It rides along wherever the words go.
    // How the words were captured (data-layer desk.ts `Via`), kept on the command so nobody later has to guess.
    const extra = { ...(prompt ? { prompt } : {}), ...(attachments.length ? { attachments } : {}), ...(msgId ? { msg: msgId } : {}),
                    ...(via ? { via } : {}) };
    const payload = { session: target.id, prompt, ...extra };
    // Every command written for these words is the one a resend with the same client_msg_id gets back, so
    // a resend while routing is still waiting on a machine does not send them twice.
    const routeDeps = desk.deps('claude', { onSend: (id) => markSeen(seenKey, id) });
    // `now.live` carries only the fields the claim needs; the conversation's own fields are on the full row.
    const conv = { ...row, ...target };
    let why = `the ${MACHINE_NAME[machine]} is not responding`;
    if (await machineAwake(machine)) {
      const id0 = routeDeps.newId();
      // A session handed on a moment before the words arrive forwards them there and answers in the handoff
      // form; `settle` follows it, so the receiving machine's verdict is the one reported.
      const r = await settle(id0, machine, await routeDeps.send(id0, kind, { ...payload, target: machine }), routeDeps);
      if (r.ok) return reply(200, { id: r.id, session: target.id, resumed: !now.live, machine: r.machine, confirmed: r.state === 'done' });
      if (r.failed === 'refused') {
        // Refused by a machine that is up. A session that stopped running since it was looked up gets the
        // words through its conversation's current row; a running one that could not be typed into is not
        // moved, because its own process still holds the transcript.
        const fresh = now.live ? await sb(`desk_sessions?id=eq.${encodeURIComponent(target.id)}&select=*`).catch((e) => { console.error(`[sessions] re-reading ${target.id} failed:`, e); return []; }) : [];
        if (fresh && fresh[0] && fresh[0].status !== 'resident' && depth < 2) return followUpSession(fresh[0], opts, depth + 1);
        console.error(`[sessions] ${kind} for ${target.id}: ${r.why}`);
        const saved = await deadLetter(kind, { ...payload, target: machine }, machine, r.why);
        return reply(409, { error: `the session did not get it (${r.why})`, saved });
      }
      why = r.why;   // silent: taken back, and handled as for a machine that is down
    }
    const m = await moveElsewhere(conv, extra, routeDeps);
    if (m.kind === 'moved') {
      return reply(200, { id: m.id, session: target.id, resumed: true, moved: m.machine, confirmed: m.confirmed });
    }
    if (m.kind === 'unmovable') {
      const st = await startInstead(conv, prompt, extra, routeDeps);
      if (st.ok) return reply(200, { id: st.id, session: null, resumed: false, started: true, moved: st.machine,
                                     confirmed: st.state === 'done', why: `${why}, and ${m.why}` });
      return reply(409, { error: `${why}, and that session cannot move (${m.why}); ${st.why}`, saved: st.saved });
    }
    console.error(`[sessions] ${kind} for ${target.id}: ${why}, and it could not be moved: ${m.why}`);
    const saved = await deadLetter(kind, { ...payload, target: machine }, machine, `${why}, and ${m.why}`);
    return reply(409, { error: `${why}, and the session could not be moved (${m.why})`, saved });
  }

  // How words spoken into the watch were captured (data-layer desk.ts `Via`).
  const WATCH_VIA = { how: 'dictated', device: 'watch' };

  // One message id is one delivery, however many requests carry it: a second one while the first is still
  // being handed over (the watch's own post behind the hub's `deliverDictation`) waits for that outcome, and
  // one after it gets the command already written. A delivery that failed is forgotten, so a retry sends again.
  const delivering = new Map();   // message id -> the followUpSession in flight
  async function deliverOnce(row, opts) {
    // Only "thank you" asks the session for nothing, and from a microphone it is Whisper hearing
    // silence (lib/transcribe.js). Never typed into a session.
    if (!(opts.attachments || []).length && NOTHING_SAID.test(opts.text)) return { status: 200, body: { ignored: true } };
    const { msgId } = opts;
    if (!msgId) return followUpSession(row, opts);
    if (delivering.has(msgId)) return delivering.get(msgId);
    const seenKey = 'followup:' + msgId;
    if (seenMsgIds.has(seenKey)) return { status: 200, body: { id: seenMsgIds.get(seenKey), duplicate: true } };
    const p = followUpSession(row, { ...opts, seenKey })
      .then((r) => { if (r.status !== 200) seenMsgIds.delete(seenKey); return r; })
      .finally(() => delivering.delete(msgId));
    delivering.set(msgId, p);
    return p;
  }

  // A follow-up spoken into the watch, delivered by the hub as soon as it is transcribed (routes/voice.js,
  // `?dry=1&session=`): the watch loses its network the moment the wrist drops, so words that needed a
  // second request from it could stay on the watch.
  async function deliverDictation(id, opts) {
    try {
      const [row] = await sb(`desk_sessions?id=eq.${encodeURIComponent(id)}&select=*`);
      if (!row) throw new Error('no such session');
      const r = await deliverOnce(row, { via: WATCH_VIA, ...opts });
      if (r.status !== 200) throw new Error(r.body.error);
    } catch (e) { console.error(`[sessions] a follow-up spoken to ${id} (msg ${opts.msgId}) was not delivered: ${e.message || e}`); }
  }

  /**
   * Resume a parked session, or end one, on the machine that owns it (data-layer sessionCommand). A
   * machine that is down cannot be told: an end closes the row here (parked when it has a transcript, so it
   * can still be resumed), and a resume moves the conversation to the next machine that will take it.
   */
  async function sessionVerb(row, kind) {
    const machine = machineOf(row.worker);
    const payload = { session: row.id };
    const unpin = () => sbWrite(`desk_pins?conv=eq.${encodeURIComponent(row.claude_session_id || row.id)}`, 'DELETE')
      .catch((e) => console.error(`[sessions] unpin ${row.id}: ${e.message}`));
    let why = `the ${MACHINE_NAME[machine]} is not responding`;
    if (await machineAwake(machine)) {
      const routeDeps = desk.deps('claude');
      const id0 = routeDeps.newId();
      const f = await settle(id0, machine, await routeDeps.send(id0, kind, { ...payload, target: machine }), routeDeps);
      if (f.ok) {
        // Closing a session BY HAND releases its pin, as unpinning does.
        if (kind === 'end_session') await unpin();
        return { status: 200, body: { id: f.id, machine: f.machine, confirmed: f.state === 'done' } };
      }
      if (f.failed === 'refused') return { status: 409, body: { error: f.why } };
      why = f.why;
    }
    if (kind === 'end_session') {
      const status = row.claude_session_id ? 'evicted' : 'ended';
      const won = await desk.patchRows(`desk_sessions?id=eq.${encodeURIComponent(row.id)}&status=eq.${encodeURIComponent(row.status)}`,
        { status, ended: new Date().toISOString(), working: false });
      if (!won || !won.length) return { status: 409, body: { error: 'that session changed while it was being closed' } };
      await unpin();
      return { status: 200, body: { id: row.id, machine, closed_here: true, why } };
    }
    const m = await moveElsewhere(row);
    if (m.kind === 'moved') return { status: 200, body: { id: m.id, machine: m.machine, moved: m.machine, confirmed: m.confirmed } };
    console.error(`[sessions] ${kind} ${row.id}: ${why}, and it could not be moved: ${m.why}`);
    const saved = await deadLetter(kind, { ...payload, target: machine }, machine, `${why}, and ${m.why}`);
    return { status: 409, body: { error: `${why}, and the session could not be moved (${m.why})`, saved } };
  }

  /**
   * Hand a session to another machine, carrying the conversation (data-layer transferSession). The other
   * home machine is asked for, then Fly — never back to where it already is. When the source is up it
   * closes and flushes first; when it is not, the destination resumes from what was already mirrored.
   */
  async function transferSession(row) {
    const source = machineOf(row.worker);
    const to = source === 'pi' ? 'mac' : 'pi';
    if (source === 'rented') return { status: 400, body: { error: STAYS } };
    if (!row.claude_session_id) return { status: 400, body: { error: 'no transcript recorded for that session' } };
    if (row.agent === 'codex') return { status: 400, body: { error: 'Codex sessions stay on the machine that started them' } };
    const order = failoverOrder(to).filter((m) => m !== source);
    const routeDeps = desk.deps('claude');
    const fail = (why) => {
      console.error(`[sessions] transfer_session ${row.id}: ${why}`);
      return deadLetter('transfer_session', { session: row.id, target: source, to }, to, why)
        .then((saved) => ({ status: 409, body: { error: why, saved } }));
    };
    if (await machineAwake(source)) {
      // The destination has to be there to resume it before the source is told to close it.
      const passed = [];
      let dest = null;
      for (const m of order) {
        const r = await routeDeps.ready(m);
        if (r.ok) { dest = m; break; }
        passed.push(r.why);
      }
      if (!dest) return fail(`no machine to move it to: ${passed.join(', and ')}`);
      const id0 = routeDeps.newId();
      const r = await settle(id0, source, await routeDeps.send(id0, 'transfer_session', { session: row.id, target: source, to: dest }), routeDeps);
      if (r.ok) return { status: 200, body: { id: r.id, to: dest, live: true, confirmed: r.state === 'done' } };
      // Refused by a source that is up: it still holds the transcript, so resuming the mirror elsewhere
      // would fork the conversation.
      if (r.failed === 'refused') return { status: 409, body: { error: r.why } };
      // Silent: the command is taken back, and the source is treated as gone.
    }
    const r = await desk.resumeMirrored(row, source, order, {}, routeDeps);
    if (!r.ok) return fail(r.error);
    return { status: 200, body: { id: r.id, to: r.machine, live: false, confirmed: r.confirmed } };
  }

  /**
   * Stop the turn a running session is in, as Esc at the keyboard does: the machine that owns it presses
   * the key (voice-pipeline orchestrator/src/interrupt.js), and what was queued behind the turn runs next.
   * Never routed to another machine: a stop is for the process on screen, and a machine that does not
   * answer is told so. Taken back unrun when it is not answered in time, so it cannot land minutes later
   * on whatever turn is running then.
   */
  async function stopSession(row) {
    if (row.status !== 'resident') return { status: 409, body: { error: 'that session is not running' } };
    const machine = machineOf(row.worker);
    if (!(await machineAwake(machine))) return { status: 409, body: { error: `the ${MACHINE_NAME[machine]} is not responding` } };
    const routeDeps = desk.deps(row.agent === 'codex' ? 'codex' : 'claude');
    const id = routeDeps.newId();
    let v = await routeDeps.send(id, 'interrupt_session', { session: row.id, target: machine });
    if (v.state !== 'done' && v.state !== 'error') {
      const c = await routeDeps.cancel(id, `no answer from the ${MACHINE_NAME[machine]}`);
      if (c.cancelled || c.status === 'missing') {
        console.error(`[sessions] interrupt_session ${row.id}: the ${MACHINE_NAME[machine]} did not take it`);
        return { status: 409, body: { error: `the ${MACHINE_NAME[machine]} did not answer` } };
      }
      if (c.status === 'done' || c.status === 'error') v = { state: c.status, detail: c.detail };
      else return { status: 200, body: { id, confirmed: false } };
    }
    if (v.state === 'error') return { status: 409, body: { error: v.detail } };
    return { status: 200, body: { id, confirmed: true, detail: v.detail } };
  }

  // Act on one: 'hide' takes it off the surfaces' lists, 'stop' interrupts its turn, 'end' closes it for good, 'resume' brings an evicted one back, 'forget' drops the row
  // without touching the machine (the transcript stays on disk; it just stops being offered), and
  // 'followup' types words into a running one (see below).
  gated.post('/api/sessions/:action', express.json(), async (req, res) => {
    try {
      const action = String(req.params.action || '');
      const id = String((req.body || {}).id || '');
      if (!id) return res.status(400).json({ error: 'id required' });
      // Dismiss it from every surface's list (buildSessions) without touching the session: it keeps
      // running or stays parked, and the orchestrator still lists it.
      if (action === 'hide') {
        await sbWrite(`desk_sessions?id=eq.${encodeURIComponent(id)}`, 'PATCH', { hidden_at: new Date().toISOString() });
        res.json({ ok: true });
        pushSessions();
        return;
      }
      if (action === 'forget') {
        await sbWrite(`desk_sessions?id=eq.${encodeURIComponent(id)}`, 'DELETE');
        return res.json({ ok: true });
      }
      const rowsFull = await sb(`desk_sessions?id=eq.${encodeURIComponent(id)}&select=*`);
      if (!rowsFull.length) return res.status(404).json({ error: 'no such session' });

      // Words for a session. Running, they are typed in — data-layer's followUp, addressed by id instead
      // of by focus, so the watch and the phone can answer the session they are showing. Parked, it is
      // resumed with the words as its prompt. conversationNow decides which, so a conversation already
      // running again under a newer row gets the words there rather than a second process. A machine that
      // is down or silent has the conversation moved with them (followUpSession), and client_msg_id makes
      // a resend after a lost answer return the command already written.
      if (action === 'followup') {
        const text = String((req.body || {}).text || '').trim();
        // PICTURES: object names from /api/attach, the same bucket the chat composer fills. They ride to
        // the machine that owns the session, which pulls the bytes down and hands the session a local
        // path — a tty can be typed into, and an image cannot be typed. A picture alone is a message.
        const attachments = (Array.isArray((req.body || {}).attachments) ? (req.body || {}).attachments : [])
          .map(String).filter((n) => /^[\w.-]+$/.test(n)).slice(0, 8);
        if (!text && !attachments.length) return res.status(400).json({ error: 'text or attachments required' });
        const msgId = String((req.body || {}).client_msg_id || '').slice(0, 64);
        const v = (req.body || {}).via || {};
        const via = {};
        for (const k of ['how', 'device', 'stream']) if (typeof v[k] === 'string' && v[k]) via[k] = v[k].slice(0, 64);
        // Only an app he speaks or types into gives its message an id; a watch build before 293 sends no `via`.
        if (!via.how && msgId) Object.assign(via, WATCH_VIA);
        const r = await deliverOnce(rowsFull[0], { text, attachments, spoken: (req.body || {}).spoken === true, msgId,
                                                  via: Object.keys(via).length ? via : null });
        return res.status(r.status).json(r.body);
      }

      // Stop the turn it is running (stopSession).
      if (action === 'stop') {
        const r = await stopSession(rowsFull[0]);
        return res.status(r.status).json(r.body);
      }

      // Hand it to the other machine, carrying the conversation (transferSession).
      if (action === 'transfer') {
        const r = await transferSession(rowsFull[0]);
        return res.status(r.status).json(r.body);
      }

      // Name the session itself when it is running — `/rename` typed into it, the same command the user
      // would — and always set the row, so the pane changes now rather than a tick later. A parked
      // session has no process to type into and takes the name in the row alone.
      if (action === 'rename') {
        const row = rowsFull[0];
        const name = String((req.body || {}).name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
        if (!name) return res.status(400).json({ error: 'name required' });
        await sbWrite(`desk_sessions?id=eq.${encodeURIComponent(id)}`, 'PATCH', { label: name });
        const from = machineOf(row.worker);
        if (row.status !== 'resident' || !(await machineAwake(from))) return res.json({ name, live: false });
        const cmdId = crypto.randomUUID();
        await sbWrite('desk_commands', 'POST',
          signDeskCommand(rowSigner, { id: cmdId, kind: 'rename_session', payload: { session: id, name, target: from } }));
        return res.json({ id: cmdId, name, live: true });
      }

      // Resuming a conversation that is already running again, or still opening, would start a second
      // process on one transcript (see conversationNow).
      if (action === 'resume') {
        const now = await conversationNow(rowsFull[0]);
        if (!now.parked) {
          return res.status(409).json({ error: now.live ? 'that session is already running' : 'that session is still opening' });
        }
      }
      const kind = action === 'resume' ? 'resume_session' : action === 'end' ? 'end_session' : null;
      if (!kind) return res.status(400).json({ error: 'unknown action' });
      // Routed through desk_commands like everything else, because this server is on Fly and cannot
      // reach any machine directly — Supabase carries both directions.
      const r = await sessionVerb(rowsFull[0], kind);
      res.status(r.status).json(r.body);
    } catch (e) { fail(res, e); }
  });

  gated.post('/api/repos/open', express.json(), async (req, res) => {
    try {
      const wantPath = String((req.body || {}).path || '');
      // Launch only a path the machine itself published: the client's string picks a ROW, it never
      // becomes the command's payload. (Each consumer independently re-checks the same thing.)
      const rows = await sb(`repos?path=eq.${encodeURIComponent(wantPath)}&select=path,name`);
      if (!rows.length) return res.status(400).json({ error: 'unknown repo' });
      // The dictated first message. Free text by nature — it is a prompt — so it is NOT validated here;
      // the orchestrator shell-quotes it when building the command, which is where quoting belongs.
      // Capped only so a runaway transcription can't produce an unusable command line.
      const prompt = String((req.body || {}).prompt || '').trim().slice(0, 2000) || null;
      // Which machine runs it. The Pi is the default deliberately: work dispatched this way is
      // long-running, and it must not die because a laptop lid closed. 'mac' is chosen explicitly —
      // by the voice router, or by tapping the Apple button in the pane — and is worth choosing for
      // iOS work, where the local compile loop is the whole advantage.
      const machine = String((req.body || {}).target || '').toLowerCase() === 'mac' ? 'mac' : 'pi';
      // The machine asked for if it can take it now, else the next one that will (lib/failover.js). The
      // answer comes once a machine has said it launched, so the id is the command that really ran.
      const r = await openSession({ path: rows[0].path, name: rows[0].name, ...(prompt ? { prompt } : {}) }, machine);
      if (!r.ok) return res.status(409).json({ error: r.why, saved: r.saved });
      res.json({ id: r.id, machine: r.machine, confirmed: r.state === 'done', rerouted: r.rerouted });
    } catch (e) { fail(res, e); }
  });

  return { MACHINE_NAME, deadLetter, deliverDictation, desk, followUpSession, machineAwake, openSession, orchMessage, pushSessions, sessionVerb, transferSession };
};
