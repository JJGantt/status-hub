'use strict';
const express = require('express');
const { fail } = require('../lib/httpfail');

// THE AGENTS A SESSION STARTED (docs/SESSIONS.md § Agents). Each is a row in its session's conversation, opened to
// read what it said and did. Its events are a conversation of their own in the event log, `agent:<id>`, kept and
// saved by routes/conversation.js like a session's; this holds the rows (`session_agents`).
//
// The host posts what the hub is missing and is told how far the hub's list goes (`have`), so a restart of either
// is one post that finds out. The stream carries only an agent's state and its latest line, whoever is looking;
// a page that has one open reads its events here.
const PAGE = 150;            // events a page opens with, and gets more of as it is scrolled up
const LINE = 200;
const KEPT = 200;            // agents read back for one conversation, newest first
const STATES = ['running', 'done', 'stopped'];

module.exports = function (ctx) {
  const { EPOCH, convOfRow, ensureLog, gated, patiently, sb, sbUpsert, sessionClients, takeAgentEvents } = ctx;

  const rows = new Map();    // conversation -> Promise of Map(agent id -> its row)
  const keyOf = (id) => 'agent:' + id;
  const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
  const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

  function rowsOf(conv) {
    if (!rows.has(conv)) {
      const read = sb(`session_agents?conversation=eq.${encodeURIComponent(conv)}` +
        `&select=id,conversation,session,call,parent,label,state,started,ended&order=created_at.desc&limit=${KEPT}`)
        .then((got) => new Map((got || []).reverse().map((r) => [r.id, r])));
      rows.set(conv, read);
      // One that could not be read is read again by the next caller, never taken for a session with no agents.
      read.catch(() => { if (rows.get(conv) === read) rows.delete(conv); });
    }
    return rows.get(conv);
  }

  const lastOf = (log) => {
    const e = log.events[log.events.length - 1];
    return { seq: e ? e.seq : 0, last: e ? { kind: e.kind, text: String(e.text).replace(/\s+/g, ' ').trim().slice(0, LINE) } : null };
  };
  // An agent runs inside its session's process, so one whose session is no longer running has stopped.
  const shaped = (a, log, live) => ({ id: a.id, call: a.call, parent: a.parent, label: a.label,
    state: a.state === 'running' && !live ? 'stopped' : a.state, started: a.started, ended: a.ended, ...(log ? lastOf(log) : {}) });

  /** Every agent of a conversation, oldest first; a running one with its latest line. */
  async function agentsOf(conv, live) {
    return Promise.all([...(await rowsOf(conv)).values()].map(async (a) =>
      shaped(a, live && a.state === 'running' ? await ensureLog(keyOf(a.id)) : null, live)));
  }

  const lines = new Map();   // session row id -> { id, line }: the last thing any of its agents did
  /** The latest line of a session's running agents, for a list row whose own turn is over. */
  const agentLine = (rowId) => (lines.get(rowId) || {}).line || null;

  gated.post('/api/session-agent', express.json({ limit: '8mb' }), async (req, res) => {
    const b = req.body || {}, a = b.agent || {};
    const session = str(b.session, 200);
    if (!session || !/^[\w-]{1,80}$/.test(String(a.id || '')) || !STATES.includes(a.state)) {
      return res.status(400).json({ error: 'session and agent {id, state} required' });
    }
    try {
      const conv = await convOfRow(session);
      const held = await rowsOf(conv);
      const log = await ensureLog(keyOf(a.id));
      const have = takeAgentEvents(keyOf(a.id), session, log, a.id, Array.isArray(b.events) ? b.events : []);
      const row = { id: a.id, conversation: conv, session, call: str(a.call, 64), parent: str(a.parent, 80),
                    label: str(a.label, 200) || 'agent', state: a.state, started: time(a.started), ended: time(a.ended) };
      const was = held.get(a.id);
      if (!was || Object.keys(row).some((k) => row[k] !== was[k] && !(time(row[k]) && Date.parse(row[k]) === Date.parse(was[k])))) {
        held.set(a.id, row);
        patiently('session_agents', () => sbUpsert('session_agents', 'id', row))
          .catch((e) => console.error(`[agents] ${a.id} of ${conv} not saved: ${e.message || e}`));
      }
      const now = shaped(row, log, true);
      if (a.state !== 'running') { if ((lines.get(session) || {}).id === a.id) lines.delete(session); }
      else if (now.last) lines.set(session, { id: a.id, line: now.last });
      // Said once the list holds everything the host has: a backlog coming in batches is not steps happening now.
      if (!(b.total > have)) {
        const frame = 'event: agent\ndata: ' + JSON.stringify({ conversation: conv, session, epoch: EPOCH, agent: now }) + '\n\n';
        for (const c of sessionClients) { try { c.write(frame); } catch {} }
      }
      res.json({ have });
    } catch (e) { fail(res, e); }
  });

  // An agent's events: the newest PAGE, what came after `since`, or the PAGE before `before` (fewer with `limit`).
  gated.get('/api/agents/:id/events', async (req, res) => {
    try {
      const key = keyOf(String(req.params.id));
      const log = await ensureLog(key);
      const since = Number(req.query.since) || 0, before = Number(req.query.before) || 0;
      const page = Math.min(PAGE, Number(req.query.limit) || PAGE);
      let events;
      if (since) events = log.events.filter((e) => e.seq > since);
      else {
        events = (before ? log.events.filter((e) => e.seq < before) : log.events).slice(-page);
        // Older than what is held in memory: the rest is in the table.
        const first = events.length ? events[0].seq : before;
        if (events.length < page && first > 1) {
          const older = await sb(`session_events?conversation=eq.${encodeURIComponent(key)}&seq=lt.${first}` +
            `&select=id,seq,kind,text&order=seq.desc&limit=${page - events.length}`);
          events = [...(older || []).sort((x, y) => x.seq - y.seq), ...events];
        }
      }
      res.json({ epoch: EPOCH, events: events.map(({ seq, id, kind, text }) => ({ seq, id, kind, text })),
                 ...(since ? {} : { more: events.length > 0 && events[0].seq > 1 }) });
    } catch (e) { fail(res, e); }
  });

  return { agentLine, agentsOf };
};
