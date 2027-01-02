'use strict';
// The building's downstairs door (ButterflyMX), opened by racing every path to his phone
// (docs/DOOR.md § Lobby door). A race is a lobby_races row (data-layer 00219), started by
// POST /api/lobby/open or the data MCP's front_door `lobby` op. The hub sends the
// email (Gmail API, to his iCloud address); the Mac sends the iMessage only when the email did not go (data-layer
// lobby.ts), since two unlocks at once on the phone open nothing. His phone's
// Shortcuts automation opens the door on the one that lands, then reports it here, publicly: the
// one-time code in the message is the authorization. Every report, losers included, is kept, so each
// race shows which path won and how long each took.
const express = require('express');
const ops = require('../lib/report');
const { DOORS, LEFT_HOME_MS, message, judgeArrival, summarize, approachLeads, SHARED_LEAD_S, RACE_BUSY_MS, leavingHome, wentDown, raceUnderWay, NEAR_MS, earlierRace, phoneDuring } = require('../lib/lobby');
const gmail = require('../lib/gmail');

// A race nobody's phone reported within this long, with at least one path sent, is a failure: the
// messages went out and the door did not open (or the shortcut never reported).
const NO_ARRIVAL_MS = 90e3;
// What fired an approach: the GPS walk toward the door, or the climb up its entrance steps.
const TRIGGERS = ['gps', 'car', 'steps'];

const { verifyRowToken } = require('../lib/rowsign');
module.exports = function (ctx) {
  const { SUPABASE_KEY, SUPABASE_URL, gated, pub, sb } = ctx;
  const report = (msg, context) => ops.report(msg, { service: 'status-hub:lobby', ...(context ? { context } : {}) });
  const headers = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' };

  async function insert(table, row, returning = false) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, { method: 'POST',
      headers: { ...headers, Prefer: returning ? 'return=representation' : 'return=minimal' }, body: JSON.stringify(row) });
    if (!r.ok) throw new Error(`insert into ${table}: ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    return returning ? (await r.json())[0] : null;
  }
  async function setting(key) {
    const row = (await sb(`app_settings?select=value&key=eq.${key}`))[0];
    return row && row.value ? String(row.value).trim() : '';
  }

  // ── The paths the hub sends ──
  // Each answers { skipped: why } when the path is not set up, and throws on a failed send.
  async function sendEmail(text) {
    const to = await setting('lobby_icloud_email');
    if (!gmail.configured()) return { skipped: 'GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN not set' };
    if (!to) return { skipped: 'app_settings.lobby_icloud_email not set' };
    const raw = Buffer.from(`To: ${to}\r\nSubject: ${text}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`).toString('base64url');
    await gmail.api('messages/send', { method: 'POST', body: { raw } });
    return {};
  }

  async function send(race, path, fn) {
    try {
      const r = await fn(message(race.door, race.nonce, path));
      if (r.skipped) console.log(`[lobby] ${race.id} ${path} skipped: ${r.skipped}`);
      await insert('lobby_events', { race_id: race.id, kind: 'send', path, ok: !r.skipped, skipped: !!r.skipped, error: r.skipped || null });
      return !r.skipped;
    } catch (e) {
      console.error(`[lobby] ${race.id} ${path} send failed:`, e);
      report(`Lobby door ${path} send failed: ${e.message || e}`);
      await insert('lobby_events', { race_id: race.id, kind: 'send', path, ok: false, error: String(e.message || e).slice(0, 300) })
        .catch((e2) => console.error('[lobby] recording a failed send failed:', e2));
      return false;
    }
  }

  // What the phone was doing during a race it never reported (lib/lobby.js phoneDuring). A failed read goes in
  // its place, so the no-report error is raised either way.
  async function phoneState(race) {
    try {
      const at = encodeURIComponent(race.created_at);
      const since = new Date(Date.parse(race.created_at) - 30e3).toISOString();   // a chunk spans 30 s
      const [chunks, rides, pins, reports] = await Promise.all([
        sb(`home_trace?select=started_at,received_at,fixes&started_at=gte.${since}&order=started_at`),
        sb(`elevator_rides?select=at,started_at,outcome&started_at=gte.${at}`),
        setting('lobby_entrances'),
        sb(`lobby_events?select=at&kind=eq.arrive&at=lt.${at}&order=at.desc&limit=1`),
      ]);
      return phoneDuring(race, { chunks, rides, pin: (pins ? JSON.parse(pins) : {})[race.door || 'main'] || null, reports });
    } catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  }

  // A race started (realtime INSERT on lobby_races, or the POST below): send the hub's paths, then check
  // that the phone reported one. Started is remembered so the POST and its own realtime echo send once.
  const started = new Set();
  async function raceStarted(race) {
    if (!race || started.has(race.id)) return;
    // Every race is started by the hub (this file, and POST /api/lobby/open for the data MCP), which signs
    // it; a row anything else wrote is reported and never sent (lib/rowsign.js).
    if (!verifyRowToken(ctx.rowSigner.publicKey, race.token, 'lobby_races', [race.door || 'main'])) {
      started.add(race.id);
      report(`Lobby race ${race.id} was not started by the hub (no valid token); not sending it`);
      return;
    }
    started.add(race.id);
    setTimeout(() => started.delete(race.id), 10 * 60e3);
    const sent = [await send(race, 'email', sendEmail)];
    setTimeout(async () => {
      try {
        const events = await sb(`lobby_events?select=kind,path,ok,skipped&race_id=eq.${race.id}`);
        const anySent = sent.some(Boolean) || events.some((e) => e.kind === 'send' && e.path === 'imessage' && e.ok);
        if (anySent && !events.some((e) => e.kind === 'arrive')) {
          const since = new Date(Date.parse(race.created_at) - NEAR_MS).toISOString();
          const near = await sb(`lobby_races?select=id,created_at,reason,door&created_at=gte.${since}&created_at=lte.${encodeURIComponent(race.created_at)}`);
          const arrivals = near.length ? await sb(`lobby_events?select=at,race_id&kind=eq.arrive&race_id=in.(${near.map((r) => r.id).join(',')})`) : [];
          report(`Lobby door race ${race.id} (${race.reason || 'no reason'}): messages went out and no phone report came back in ${NO_ARRIVAL_MS / 1000}s`,
            { door: race.door || 'main', started: race.created_at, earlier: earlierRace(race, near, arrivals), phone: await phoneState(race) });
        }
      } catch (e) { console.error('[lobby] checking a race for an arrival failed:', e); report(`Checking lobby race ${race.id} failed: ${e.message || e}`); }
    }, NO_ARRIVAL_MS);
  }

  gated.post('/api/lobby/open', express.json(), async (req, res) => {
    try {
      const reason = typeof (req.body || {}).reason === 'string' ? req.body.reason.slice(0, 60) : 'hub';
      const door = (req.body || {}).door || 'main';
      if (!DOORS.includes(door)) return res.status(400).json({ error: `door must be one of ${DOORS.join(', ')}` });
      const race = await insert('lobby_races', { reason, door, token: ctx.rowSigner.token('lobby_races', [door]) }, true);
      raceStarted(race);
      res.json({ id: race.id, started: race.created_at });
    } catch (e) {
      console.error('[lobby] starting a race failed:', e);
      report(`Starting a lobby door race failed: ${e.message || e}`);
      res.status(502).json({ error: 'failed' });
    }
  });

  // The phone's report, sent by the Shortcuts automation right after it opens the door. Public: the
  // code is one-time per path and expires (lib/lobby.js), and nothing here opens anything.
  // `opened` is reported after the door's unlock shortcut; `started` (measurement) at the automation's
  // first step, before it. Each at most once per path per race.
  const stageReport = (stage, kind) => async (req, res) => {
      const { nonce, path } = req.params;
      try {
        if (!/^[A-Za-z0-9_-]{8,32}$/.test(nonce)) return res.status(404).type('text').send('unknown code');
        const race = (await sb(`lobby_races?select=id,created_at,reason,door&nonce=eq.${encodeURIComponent(nonce)}`))[0] || null;
        const seen = race ? (await sb(`lobby_events?select=path&kind=eq.${kind}&race_id=eq.${race.id}`)).map((e) => e.path) : [];
        const v = judgeArrival(race, path, seen, Date.now());
        if (!v.ok) return res.status(v.status).type('text').send(v.why);
        await insert('lobby_events', { race_id: race.id, kind, path });
        console.log(`[lobby] ${race.id} ${path} ${stage}${seen.length ? '' : ' first'}`);
        res.type('text').send('ok');
      } catch (e) {
        console.error(`[lobby] recording a ${stage} report failed:`, e);
        report(`Recording a lobby door ${stage} report failed: ${e.message || e}`);
        res.status(500).type('text').send('failed');
      }
    };
  pub.get('/api/lobby/opened/:nonce/:path', stageReport('opened', 'arrive'));
  pub.get('/api/lobby/started/:nonce/:path', stageReport('started', 'start'));

  // Where each entrance is (public/entrances.html, pins he places):
  // app_settings.lobby_entrances, JSON { north|main|south: { lat, lng } }.
  const PLACES = DOORS;
  gated.get('/api/lobby/entrances', async (req, res) => {
    try {
      const v = await setting('lobby_entrances');
      res.json(v ? JSON.parse(v) : {});
    } catch (e) { console.error('[lobby] reading entrances failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });
  gated.post('/api/lobby/entrances', express.json(), async (req, res) => {
    const out = {};
    for (const k of PLACES) {
      const p = (req.body || {})[k];
      if (p == null) continue;
      if (!(Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180)) {
        return res.status(400).json({ error: `${k} needs numeric lat and lng` });
      }
      out[k] = { lat: p.lat, lng: p.lng };
    }
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, { method: 'POST',
        headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ key: 'lobby_entrances', value: JSON.stringify(out) }) });
      if (!r.ok) throw new Error(`app_settings lobby_entrances: ${r.status}`);
      res.json({ ok: true, saved: Object.keys(out) });
    } catch (e) { console.error('[lobby] saving entrances failed:', e); res.status(502).json({ error: 'failed' }); }
  });

  // ── The approach unlock (docs/DOOR.md § Lobby approach) ──
  // Areas he never walks through (the building, planters), as polygons the phone routes around:
  // app_settings.lobby_blocks, JSON [[{lat, lng}, ...], ...], drawn on public/entrances.html.
  async function blocks() {
    const v = await setting('lobby_blocks');
    return v ? JSON.parse(v) : [];
  }
  async function lobbyLive() {
    const v = await ctx.signedSettings.read('door_unlock_modes');   // signed (lib/signedsetting.js)
    return !!(v && JSON.parse(v).lobby === true);
  }
  // Whether he had just left home when an approach fired (lib/lobby.js leavingHome). A failed read
  // is reported and the approach goes ahead, as it did before this check.
  async function leftHome(at, door, trigger, returning) {
    try {
      const since = new Date((Number.isFinite(at) ? at : Date.now()) - LEFT_HOME_MS).toISOString();
      const [opens, leaves] = await Promise.all([
        sb(`door_events?select=at&event=eq.opened&at=gte.${since}`),
        sb(`presence_events?select=at&event=eq.leave&at=gte.${since}`),
      ]);
      const ms = (rows) => rows.map((r) => Date.parse(r.at));
      return leavingHome(Number.isFinite(at) ? at : Date.now(), { opens: ms(opens), leaves: ms(leaves), door, trigger, returning });
    } catch (e) {
      console.error('[lobby] reading whether he just left home failed:', e);
      return { leaving: false, why: null };
    }
  }
  // Whether he rode the elevator down since he last came up (lib/lobby.js wentDown). `phoneRide` is the last
  // ride the phone itself saw, sent with the approach: its elevator_rides row is stored a minute later. A failed read is
  // reported and the approach is not raced: opening a building door for him while he is upstairs is
  // the worse mistake.
  async function wentDownBefore(at, phoneRide) {
    const when = Number.isFinite(at) ? at : Date.now();
    try {
      const rides = await sb(`elevator_rides?select=at,started_at,outcome&outcome=neq.not_ride&started_at=lte.${new Date(when).toISOString()}&order=started_at.desc&limit=1`);
      return wentDown(when, phoneRide ? [...rides, phoneRide] : rides);
    } catch (e) {
      console.error('[lobby] reading the last elevator ride failed:', e);
      return { out: false, why: 'not raced: the last elevator ride could not be read' };
    }
  }
  async function recentSummaries() {
    const races = await sb('lobby_races?select=id,created_at,reason,door&order=created_at.desc&limit=10');
    const ids = races.map((r) => r.id);
    const events = ids.length ? await sb(`lobby_events?select=race_id,kind,path,ok,skipped,error,at&race_id=in.(${ids.join(',')})`) : [];
    return races.map((r) => summarize(r, events.filter((e) => e.race_id === r.id)));
  }

  // What the phone needs to watch an approach: the doors, the blocks, the lead time, and whether it is live.
  gated.get('/api/lobby/approach', async (req, res) => {
    try {
      const [ent, bl, live, tun] = await Promise.all([setting('lobby_entrances'), blocks(), lobbyLive(), setting('lobby_tuning')]);
      const doors = Object.fromEntries(Object.entries(ent ? JSON.parse(ent) : {}).filter(([k]) => DOORS.includes(k)));
      // app_settings.lobby_tuning overrides EntranceApproach.Tuning key by key, so it is tuned without a build.
      res.json({ live, lead_s: SHARED_LEAD_S, leads: approachLeads(), doors, blocks: bl, ...(tun ? { tuning: JSON.parse(tun) } : {}) });
    } catch (e) { console.error('[lobby] reading the approach setup failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });

  gated.get('/api/lobby/blocks', async (req, res) => {
    try { res.json(await blocks()); }
    catch (e) { console.error('[lobby] reading blocks failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });
  gated.post('/api/lobby/blocks', express.json(), async (req, res) => {
    const b = req.body;
    const ok = Array.isArray(b) && b.every((poly) => Array.isArray(poly) && poly.length >= 3 && poly.every((p) =>
      p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180));
    if (!ok) return res.status(400).json({ error: 'blocks are polygons of at least 3 {lat, lng} points' });
    try {
      const out = b.map((poly) => poly.map((p) => ({ lat: p.lat, lng: p.lng })));
      const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, { method: 'POST',
        headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ key: 'lobby_blocks', value: JSON.stringify(out) }) });
      if (!r.ok) throw new Error(`app_settings lobby_blocks: ${r.status}`);
      res.json({ ok: true, blocks: out.length });
    } catch (e) { console.error('[lobby] saving blocks failed:', e); res.status(502).json({ error: 'failed' }); }
  });

  // The phone decided he reaches `door` within the lead time (`trigger` gps, or car: the
  // walk from where he parked), or he is climbing its entrance
  // steps (`trigger` steps, a second race in case the first missed). With door_unlock_modes.lobby on, a race
  // starts for that door; off, it is only recorded (the dry run). Each is a lobby_approaches row.
  const starting = new Map();   // door -> when an approach last started its race (ms)
  gated.post('/api/lobby/approaches', express.json(), async (req, res) => {
    const b = req.body || {};
    const num = (k) => (Number.isFinite(b[k]) ? b[k] : null);
    if (!DOORS.includes(b.door) || ['distance_m', 'speed_mps', 'eta_s', 'lead_s'].some((k) => num(k) == null)) {
      return res.status(400).json({ error: 'door, distance_m, speed_mps, eta_s and lead_s are required' });
    }
    if (b.trigger != null && !TRIGGERS.includes(b.trigger)) return res.status(400).json({ error: `trigger is one of ${TRIGGERS.join(', ')}` });
    const trigger = b.trigger || 'gps';
    const lr = b.last_ride;
    const ride = lr && Number.isFinite(Date.parse(lr.at)) && typeof lr.outcome === 'string' ? { at: lr.at, outcome: lr.outcome } : null;
    const row = { at: typeof b.at === 'string' ? b.at : new Date().toISOString(), door: b.door, trigger, live: false,
      distance_m: b.distance_m, speed_mps: b.speed_mps, eta_s: b.eta_s, lead_s: b.lead_s,
      accuracy_m: num('accuracy_m'), lat: num('lat'), lng: num('lng') };
    try {
      row.live = await lobbyLive();
      if (row.live) {
        const down = await wentDownBefore(Date.parse(row.at), ride);
        if (!down.out) { row.live = false; row.error = down.why; }
      }
      if (row.live) {
        const left = await leftHome(Date.parse(row.at), b.door, trigger, b.returning === true);
        if (left.leaving) { row.live = false; row.error = left.why; }
      }
      if (row.live) {
        const now = Date.now();
        const races = await sb(`lobby_races?select=door,created_at&created_at=gte.${new Date(now - RACE_BUSY_MS).toISOString()}&order=created_at.desc`);
        // `starting` holds the races this process has begun: two fires from one reading arrive together,
        // before either's row is there to be read.
        const begun = [...starting].map(([door, at]) => ({ door, created_at: new Date(at).toISOString() }));
        const under = raceUnderWay(now, b.door, [...races, ...begun]);
        if (under.busy) { row.live = false; row.error = under.why; } else starting.set(b.door, now);
      }
      if (row.live) {
        try { row.race_id = (await startRace(trigger === 'steps' ? 'steps' : 'approach', b.door)).id; }
        catch (e) { starting.delete(b.door); row.error = String(e.message || e).slice(0, 300); console.error('[lobby] approach race failed:', e); report(`Lobby approach race for ${b.door} failed: ${e.message || e}`); }
      }
      await insert('lobby_approaches', row);
      console.log(`[lobby] approach ${b.door} ${trigger} ${row.live ? 'live' : 'dry run'} eta ${b.eta_s}s at ${b.distance_m}m`);
      res.json({ live: row.live, race_id: row.race_id || null });
    } catch (e) {
      console.error('[lobby] recording an approach failed:', e);
      report(`Recording a lobby approach failed: ${e.message || e}`);
      res.status(502).json({ error: 'failed' });
    }
  });
  gated.get('/api/lobby/approaches', async (req, res) => {
    try { res.json(await sb('lobby_approaches?select=*&order=at.desc&limit=30')); }
    catch (e) { console.error('[lobby] reading approaches failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });

  gated.get('/api/lobby/races', async (req, res) => {
    try {
      res.json(await recentSummaries());
    } catch (e) { console.error('[lobby] reading races failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });

  // Start a race from inside the hub (the PIN by text or email): the row, its paths sent.
  async function startRace(reason, door = 'main') {
    const race = await insert('lobby_races', { reason, door, token: ctx.rowSigner.token('lobby_races', [door]) }, true);
    raceStarted(race);
    return race;
  }

  return { startRace, lobbyRace: (row) => raceStarted(row).catch((e) => { console.error('[lobby] race failed:', e); report(`Lobby door race failed: ${e.message || e}`); }) };
};

