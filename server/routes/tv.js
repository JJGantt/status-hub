'use strict';
const crypto = require('crypto');
const express = require('express');
const { fail, logged } = require('../lib/httpfail');
const { playLink, playTime } = require('../lib/tvplay');

module.exports = function (ctx) {
  const { PING, gated, putSetting, sb, sbUpsert, sbWrite, sessionClients } = ctx;

  // Session SSE: one `event: session` frame per tool call or finished turn, from either machine.
  // ---- THE BEDROOM TV (google-tv repo, docs/VOICE.md) ----------------------------------------------
  // A command is a tv_commands row (the data MCP's `tv` tool writes it). The hub is subscribed to inserts
  // (startRealtime) and pushes each to the TV's companion app, which holds this stream open; the app does
  // it and posts the outcome to /api/tv/result, which fills the row, and the tool awaiting that update
  // returns it. The app authenticates with the hub's device token, like the kiosk.
  const tvClients = new Set();
  // A command older than this is not replayed to a TV that connects late: "volume up" an hour after it
  // was said is not what the user asked for. Long enough to cover a wake: the Pi's Wake-on-LAN, the screen
  // coming on, and the app's link reconnecting (google-tv docs/POWER.md).
  const TV_REPLAY_MS = 60 * 1000;
  // Ops that make sense to wake the TV for. While it is off the app is not connected, so these are held
  // for the replay on connect rather than failed; the Pi, subscribed to the same inserts, wakes the TV.
  const TV_WAKE_OPS = new Set(['open', 'launch', 'input']);
  // Done by the Pi over adb (power, its sleep timer, remote keys, which an app cannot inject, and `check`, reading
  // what is really playing, which an app cannot do), never by the app, so the hub leaves the row to it.
  // `link` is the hub's own probe (below): whether a TV the app is not connected from is on.
  const TV_PI_OPS = new Set(['power', 'key', 'sleep', 'check', 'link']);
  // The hub cannot tell a TV that is off from one that is on with its app dead (google-tv docs/VOICE.md),
  // so each time it answers "not connected" it asks the Pi, at most once a minute: the Pi reads the
  // power over adb and reports an error when the TV is on and the app has not connected within its
  // wait. The app connecting answers any open probe, which is what ends a deploy's reconnect gap quietly.
  const TV_LINK_PROBE_MS = 60 * 1000;
  let linkProbedAt = 0;
  function probeLink() {
    if (Date.now() - linkProbedAt < TV_LINK_PROBE_MS) return;
    linkProbedAt = Date.now();
    sbWrite('tv_commands', 'POST', { op: 'link', args: {} })
      .catch((e) => console.error('[tv] link probe', e.message || e));
  }
  // The sidebar's look, kept as settings so a size chosen once holds until changed (§ The TV sidebar).
  // All three are the page's business, delivered on the sessions frame it already holds.
  const TV_SIDEBAR_FONT = 17;     // px, the page's base size
  const TV_SIDEBAR_WIDTH = 0.35;  // the panel's minimum, fraction of the screen
  // Callers holding the request open for a row's answer (the watch's remote, /api/tv/remote), by row id.
  const waiters = new Map();
  function settle(id, result) {
    const w = waiters.get(id);
    if (w) { waiters.delete(id); w(result); }
  }
  // Rows already pushed by the route that wrote them, so the realtime insert of the same row does not
  // send it to the TV a second time (tvInserted).
  const pushedDirect = new Set();
  async function tvPush(row) {
    if (!row || row.done_at || TV_PI_OPS.has(row.op)) return;
    // The TV Guide changed: the phone's guide pane (cards/guide.js) redraws too, told on the session
    // stream the phone already holds rather than a stream of its own.
    if (row.op === 'guide_refresh') for (const c of sessionClients) { try { c.write('event: guide\ndata: {}\n\n'); } catch {} }
    if (row.op === 'sidebar') {
      const a = row.args = row.args || {};
      const put = (k, v) => putSetting(k, v).catch((e) => console.error('[tv] sidebar', k, e.message || e));
      // `content` is what the agent puts on the panel (§ The TV sidebar): any markdown, held until
      // replaced. Sending it switches the panel to it; `view` alone switches without changing it.
      if (typeof a.content === 'string') { put('tv_sidebar_content', a.content); if (!a.view) a.view = 'content'; }
      if (['session', 'orchestrator', 'content'].includes(a.view)) put('tv_sidebar_view', a.view);
      delete a.content;   // the page reads it from the settings; the app has no use for it
      if (Number(a.font_size) > 0) put('tv_sidebar_font', Number(a.font_size));
      if (Number(a.width) > 0) put('tv_sidebar_width', Number(a.width));
      // The app's window spans the screen, see-through; the page draws the panel at the stored width as
      // a minimum and widens it to fit a long response.
      a.width = 1;
    }
    const frame = 'event: cmd\ndata: ' + JSON.stringify({ id: row.id, op: row.op, args: row.args || {} }) + '\n\n';
    for (const c of tvClients) { try { c.write(frame); } catch {} }
    if (!tvClients.size && !TV_WAKE_OPS.has(row.op)) {
      // Nobody to do it: answer the row now so the caller is not left waiting for the timeout.
      const result = { ok: false, error: 'the TV is off, or its app is not connected to the hub' };
      settle(row.id, result);
      sbWrite(`tv_commands?id=eq.${row.id}`, 'PATCH',
        { done_at: new Date().toISOString(), result }).catch((e) => console.error('[tv] answer', e.message || e));
      probeLink();
    }
  }
  /** A tv_commands insert seen on realtime: pushed unless the route that wrote it already did. */
  function tvInserted(row) {
    if (row && pushedDirect.delete(row.id)) return Promise.resolve();
    return tvPush(row);
  }
  gated.get('/api/tv/stream', async (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
              Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    tvClients.add(res);
    console.log(`[tv] connected (${tvClients.size})`);
    sbWrite('tv_commands?op=eq.link&done_at=is.null', 'PATCH',
      { done_at: new Date().toISOString(), result: { ok: true, connected: true } })
      .catch((e) => console.error('[tv] link probe answer', e.message || e));
    const ka = setInterval(() => { try { res.write(PING); } catch {} }, 25000);
    req.on('close', () => { clearInterval(ka); tvClients.delete(res); console.log(`[tv] disconnected (${tvClients.size})`); });
    try {
      const since = new Date(Date.now() - TV_REPLAY_MS).toISOString();
      for (const row of await sb(`tv_commands?done_at=is.null&created_at=gte.${since}&order=created_at`)) await tvPush(row);
    } catch (e) { console.error('[tv] replaying pending commands to a new connection failed:', e); }
  });
  gated.post('/api/tv/result', express.json({ limit: '64kb' }), async (req, res) => {
    const id = String((req.body || {}).id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'id required' });
    settle(id, (req.body || {}).result ?? null);
    try {
      await sbWrite(`tv_commands?id=eq.${id}`, 'PATCH', { done_at: new Date().toISOString(), result: (req.body || {}).result ?? null });
      res.json({ ok: true });
    } catch (e) { fail(res, e, 502); }
  });

  // What played on the TV (data-layer 00203 tv_plays), posted by the app's PlayWatcher on every title
  // change, pause and stop, whoever started it. `start` closes any play still open (the TV went off
  // without saying so) and links the play to the `open` command it followed, when there was one in the
  // last few minutes, which is where its url and YouTube id come from. Every time is the app's own stamp
  // (`at`, lib/tvplay.js playTime): a post the hub did not take is queued on the TV and sent later.
  const PLAY_LINK_MS = 3 * 60 * 1000;
  const int = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.max(0, Math.round(Number(v))) : null);
  gated.post('/api/tv/play', express.json({ limit: '16kb' }), async (req, res) => {
    const b = req.body || {};
    const id = String(b.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'id required' });
    if (!['start', 'update', 'end'].includes(b.event)) return res.status(400).json({ error: 'event must be start, update or end' });
    const now = playTime(b.at);
    const watched = int(b.watched_s);
    try {
      if (b.event === 'start') {
        if (!b.package) return res.status(400).json({ error: 'package required' });
        await sbWrite(`tv_plays?ended_at=is.null&id=neq.${id}`, 'PATCH', { ended_at: now, updated_at: now });
        const since = new Date(Date.parse(now) - PLAY_LINK_MS).toISOString();
        const [cmd] = await sb(`tv_commands?op=eq.open&created_at=gte.${since}&created_at=lte.${now}&order=created_at.desc&limit=1&select=id,args`);
        const pkg = String(b.package);
        const link = playLink(pkg, cmd);
        await sbUpsert('tv_plays', 'id', {
          id, started_at: now, updated_at: now, ended_at: null, package: pkg,
          title: b.title ? String(b.title).slice(0, 500) : null, artist: b.artist ? String(b.artist).slice(0, 300) : null,
          duration_s: int(b.duration_s), watched_s: watched ?? 0,
          url: link.url, video_id: link.video_id, command_id: link.command_id,
        });
      } else {
        const patch = { updated_at: now };
        if (watched !== null) patch.watched_s = watched;
        if (int(b.duration_s)) patch.duration_s = int(b.duration_s);
        if (b.event === 'end') patch.ended_at = now;
        await sbWrite(`tv_plays?id=eq.${id}`, 'PATCH', patch);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error('[tv] play', b.event, e.message || e);
      fail(logged(res), e, 502);
    }
  });

  // The TV Guide's shelves (google-tv docs/GUIDE.md; data-layer tvGuide.ts writes them). The app reads
  // this whenever the screen comes up and on a `guide_refresh` command, which the tool sends after a write.
  gated.get('/api/tv/guide', async (req, res) => {
    try {
      const rows = await sb('tv_shelves?select=id,title,tv_shelf_items(id,title,image,url,package,note,description,position)'
        + '&order=position&tv_shelf_items.order=position');
      res.json({ shelves: rows.map((s) => ({ id: s.id, title: s.title,
        items: s.tv_shelf_items.map(({ position, ...it }) => it) })) });
    } catch (e) {
      console.error('[tv] guide', e.message || e);
      fail(logged(res), e, 502);
    }
  });

  /** Writes a command, pushes it to the TV at once rather than waiting for realtime to bring the insert
   * back, and waits in-process for the app's answer on /api/tv/result. `{ result }` is the app's answer,
   * null when none came within `timeoutMs` (which is logged as an error); `{ error }` when the row could
   * not be written. */
  async function command(op, args, timeoutMs, tag) {
    const row = { id: crypto.randomUUID(), op, args };
    const answered = new Promise((resolve) => waiters.set(row.id, resolve));
    try {
      pushedDirect.add(row.id);
      await sbWrite('tv_commands', 'POST', row);
    } catch (e) {
      pushedDirect.delete(row.id);
      waiters.delete(row.id);
      console.error(`[tv] ${tag} insert`, e.message || e);
      return { error: e };
    }
    setTimeout(() => pushedDirect.delete(row.id), 60000).unref?.();
    await tvPush(row);
    let timer;
    const result = await Promise.race([answered,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
    clearTimeout(timer);
    if (!result) {
      waiters.delete(row.id);
      console.error(`[tv] ${tag} ${op}: no answer from the TV app in ${timeoutMs / 1000}s`);
    }
    return { result };
  }

  // Play a TV Guide item on the bedroom TV, from the phone's guide pane. An ordinary `open` command, so
  // it wakes the TV and gets past Prime's profile picker exactly as a voice `open` does, answered with the
  // app's own answer. A TV that is off is held for its wake and replayed when the app connects
  // (TV_REPLAY_MS), so the wait covers that window.
  const GUIDE_OPEN_TIMEOUT_MS = TV_REPLAY_MS + 15000;
  gated.post('/api/tv/guide/open', express.json(), async (req, res) => {
    const id = String((req.body || {}).id || '');
    if (!/^pk_[0-9a-f]+$/.test(id)) return res.status(400).json({ error: 'id required' });
    let it;
    try {
      [it] = await sb(`tv_shelf_items?id=eq.${id}&select=url,package`);
    } catch (e) {
      console.error('[tv] guide open', e.message || e);
      return fail(logged(res), e, 502);
    }
    if (!it) return res.status(404).json({ error: 'no such item' });
    const args = { url: it.url };
    if (it.package && !it.url.startsWith('intent:')) args.package = it.package;
    const { result, error } = await command('open', args, GUIDE_OPEN_TIMEOUT_MS, 'guide open');
    if (error) return fail(logged(res), error, 502);
    // Both failures are reported here, so they answer 200 rather than a 5xx the hub would report again.
    if (!result) return res.json({ ok: false, error: 'no answer from the TV' });
    if (result.ok === false) console.error(`[tv] guide open of ${id} failed on the TV: ${result.error || 'no reason given'}`);
    res.json(result);
  });

  // The watch's remote (docs/WATCH.md § The remote page): volume and play/pause, answered with what the
  // TV app reports. The row is pushed here rather than waiting for realtime to bring the insert back,
  // because a remote button is judged by how fast it lands, and the answer is awaited in-process off
  // /api/tv/result. It skips the Pi's check of what is really playing (bedroomTv.ts `judge`), which costs
  // seconds: a remote's job is to press the button, and the app's state is what decides the next press.
  const REMOTE_TIMEOUT_MS = 15000;
  gated.post('/api/tv/remote', express.json(), async (req, res) => {
    const b = req.body || {};
    let op, args;
    if (b.op === 'volume') {
      op = 'volume';
      // `step` is relative to wherever the TV is when it arrives, so a press never waits on a read.
      if (b.step !== undefined) args = { step: Math.max(-100, Math.min(100, Math.round(Number(b.step)))) };
      else args = b.value === undefined ? {} : { value: Math.max(0, Math.min(100, Math.round(Number(b.value)))) };
      if (Number.isNaN(args.value) || Number.isNaN(args.step)) return res.status(400).json({ error: 'value and step must be numbers' });
    } else if (b.op === 'media' && ['play', 'pause'].includes(b.action)) { op = 'media'; args = { action: b.action }; }
    else if (b.op === 'now') { op = 'now'; args = {}; }
    else return res.status(400).json({ error: 'op must be volume, media (play|pause) or now' });
    const { result, error } = await command(op, args, REMOTE_TIMEOUT_MS, 'remote');
    if (error) return fail(logged(res), error, 502);
    if (!result) return res.json({ ok: false, error: 'no answer from the TV' });
    res.json(result);
  });

  gated.get('/api/session-stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
              Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    sessionClients.add(res);
    const ka = setInterval(() => { try { res.write(PING); } catch {} }, 25000);
    req.on('close', () => { clearInterval(ka); sessionClients.delete(res); });
  });

  return { TV_SIDEBAR_FONT, TV_SIDEBAR_WIDTH, tvPush, tvInserted };
};
