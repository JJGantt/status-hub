'use strict';
// The front door in the hub (data-layer README § The front door): SwitchBot's webhook, the five-minute
// backstop, and GET/POST /api/door for the watch. The Bluetooth listeners (data-layer door/) are the
// primary event source; everything here writes through the same door_report() they do.
const crypto = require('crypto');
const express = require('express');
const ops = require('../lib/report');
const { stateOf, leftAndCameBack, backstopMayRecord } = require('../lib/door');
const { missedApproach } = require('../lib/lobby');
const { createSwitchBot } = require('../lib/switchbot');
const OPS_URL = (process.env.OPS_URLS || 'https://ops-responder.fly.dev').split(',')[0].trim();
const { createDoorCommands, listenerReady } = require('../lib/doorcmd');

// A backstop behind the event sources, in minutes: a change none of them recorded is written as a
// 'backstop' row and reported, because it means every event path missed it.
const BACKSTOP_MS = 5 * 60e3;

module.exports = function (ctx) {
  const { SUPABASE_KEY, SUPABASE_URL, gated, pub, sb } = ctx;
  const HOOK = process.env.SWITCHBOT_WEBHOOK_TOKEN || '';
  const TOKEN = process.env.SWITCHBOT_TOKEN || '';
  const SECRET = process.env.SWITCHBOT_SECRET || '';
  const report = (msg) => ops.report(msg, { service: 'status-hub:switchbot' });

  // Every write goes through Supabase's door_report() (data-layer migration 00209), the one writer for
  // all sources: the Bluetooth listeners, this webhook, the hub's own lock/unlock and the backstop. Its
  // lock serialises them across machines, so one change heard twice is one row.
  async function record(next, source, raw, battery) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/door_report`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_source: source, p_lock: next.lock, p_door: next.door, p_battery: battery ?? null,
                             p_machine: 'fly', p_raw: raw ?? null }),
    });
    if (!r.ok) throw new Error(`door_report -> ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    return { rows: await r.json() };
  }
  // Public, because SwitchBot carries no hub credential and signs nothing: the secret path segment
  // SWITCHBOT_WEBHOOK_TOKEN is the auth.
  pub.post('/api/switchbot/:token', express.json({ limit: '64kb' }), async (req, res) => {
    if (!HOOK) { console.error('[switchbot] SWITCHBOT_WEBHOOK_TOKEN is not set; a delivery was refused'); return res.status(503).json({ error: 'not configured' }); }
    const a = Buffer.from(String(req.params.token)), b = Buffer.from(HOOK);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'bad token' });
    const c = (req.body && req.body.context) || {};
    if (!/lock/i.test(String(c.deviceType || ''))) { console.log('[switchbot] ignored', c.deviceType); return res.json({ ignored: c.deviceType || null }); }
    const next = stateOf(c);
    if (!next.lock && !next.door) console.error('[switchbot] a lock report carried no lock or door state:', JSON.stringify(req.body).slice(0, 500));
    try {
      const { rows } = await record(next, 'webhook', req.body, typeof c.battery === 'number' ? c.battery : undefined);
      res.json({ ok: true, events: rows.map((r) => r.event) });
    } catch (e) {
      console.error('[switchbot] recording a webhook failed:', e);
      res.status(500).json({ error: 'failed' });
    }
  });

  const bot = createSwitchBot({ token: TOKEN, secret: SECRET, lockId: process.env.SWITCHBOT_LOCK_ID || '' });
  const battery = (b) => (typeof b.battery === 'number' ? b.battery : undefined);

  async function backstop() {
    try {
      const body = await bot.status();
      // Read after the cloud answers, since a row landing while the read was in flight is the race.
      const last = (await sb('door_events?select=at&order=at.desc&limit=1'))[0];
      const lastAt = last ? Date.parse(last.at) : null;
      if (!backstopMayRecord(lastAt, Date.now())) {
        console.log(`[switchbot] backstop skipped: a door event landed ${Math.round((Date.now() - lastAt) / 1000)}s ago, before the cloud status settles`);
        return;
      }
      const { rows } = await record(stateOf(body), 'backstop', body, battery(body));
      // A backstop row is a change no source recorded: not the Bluetooth listeners, the webhook or a
      // command. That means every event path missed it.
      if (rows.length) report(`Front door change recorded by no source: the lock reports ${rows.map((r) => r.event).join(', ')}`);
    // An occurrence, not an error: the next tick five minutes later retries, so one failed read (a
    // SwitchBot gateway 404, #954) heals itself; a cloud that stays down crosses the watch rate.
    } catch (e) { console.warn('[switchbot] backstop failed:', e); }
  }

  const answer = (body, extra = {}) => {
    const s = stateOf(body);
    return { lock: s.lock, door: s.door, battery: battery(body) ?? null, at: new Date().toISOString(), ...extra };
  };

  // The watch's front-door complication and Control Center toggle (apps/WatchWidgets/Door.swift).
  // Live from SwitchBot; when SwitchBot cannot be reached, the last recorded state, marked stale.
  gated.get('/api/door', async (req, res) => {
    try {
      res.json(answer(await bot.status()));
    } catch (e) {
      console.error('[switchbot] reading the door failed:', e);
      report(`Reading the front door for the watch failed: ${e.message || e}`);
      try {
        const row = (await sb('device_status?select=data,updated_at&device=eq.front-door'))[0];
        if (!row || !row.data) return res.status(502).json({ error: 'unreachable' });
        res.json({ lock: row.data.lock, door: row.data.door, battery: row.data.battery ?? null, at: row.updated_at, stale: true });
      } catch (e2) { console.error('[switchbot] reading device_status failed:', e2); res.status(502).json({ error: 'unreachable' }); }
    }
  });

  // Lock or unlock, Bluetooth first (lib/doorcmd.js, docs/DOOR.md § Bluetooth commands): a door listener
  // near the lock claims the door_commands row and sends it; otherwise the SwitchBot cloud. Recorded as a
  // command with its reason; door_report() writes a row only if no other source has recorded the change
  // yet (over Bluetooth the listener's own advert usually gets there first).
  const rest = (path, init = {}) => fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init,
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const cmds = createDoorCommands({
    // The one readiness signal: the ops responder's GET /live, fed by each home machine's 5 s beat and each
    // service's own heartbeat. A listener can take a command when its machine is live and its
    // door-listener beat is within its interval and near the lock (listenerReady). Unreachable responder: assume up, and the claim wait
    // decides.
    listenersUp: async () => {
      const r = await fetch(`${OPS_URL}/live`, { headers: { Authorization: `Bearer ${process.env.OPS_TOKEN || ''}` }, signal: AbortSignal.timeout(1500) });
      if (!r.ok) throw new Error(`responder /live ${r.status}`);
      const { machines } = await r.json();
      return listenerReady(machines);
    },
    insert: async (want, reason) => {
      const r = await rest('door_commands', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ want, reason, token: ctx.rowSigner.token('door_commands', [want]) }) });
      if (!r.ok) throw new Error(`door_commands insert ${r.status}`);
      return (await r.json())[0];
    },
    claimAsCloud: async (id) => {
      const r = await rest(`door_commands?id=eq.${id}&claimed_by=is.null`, { method: 'PATCH', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ claimed_by: 'cloud', claimed_at: new Date().toISOString() }) });
      if (!r.ok) throw new Error(`door_commands claim ${r.status}`);
      return (await r.json()).length > 0;
    },
    read: async (id) => (await sb(`door_commands?id=eq.${id}&select=*`))[0] || null,
    finish: async (id, patch) => {
      const r = await rest(`door_commands?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ ...patch, done_at: new Date().toISOString() }) });
      if (!r.ok) throw new Error(`door_commands finish ${r.status}`);
    },
    cloud: (want) => bot.command(want, (b) => stateOf(b).lock),
    report: (msg, { handled }) => (handled ? ops.occurrence : ops.report)(msg, { service: 'status-hub:switchbot' }),
  });
  // app_settings.door_ble_commands = 'on' once a listener holds the lock's Bluetooth key; until then the
  // cloud directly, so a command no listener can take is not reported as a fallback every time.
  async function bleOn() {
    try { const row = (await sb('app_settings?select=value&key=eq.door_ble_commands'))[0]; return !!row && String(row.value).trim() === 'on'; }
    catch (e) { console.error('[switchbot] reading door_ble_commands failed:', e); return false; }
  }
  async function doorCommand(want, reason) {
    const t0 = Date.now();
    const r = (await bleOn()) ? await cmds.run(want, reason) : { via: 'cloud', ...(await bot.command(want, (b) => stateOf(b).lock)) };
    let body = r.body;
    if (r.via === 'bluetooth') {
      // The lock confirmed it over Bluetooth; the door and battery are the last ones the listeners heard.
      const row = (await sb('device_status?select=data&device=eq.front-door'))[0];
      const d = (row && row.data) || {};
      body = { lockState: want, doorState: d.door, ...(typeof d.battery === 'number' ? { battery: d.battery } : {}) };
    }
    console.log(`[switchbot] ${want} (${reason}) via ${r.via}${r.by ? ` (${r.by}, ${r.ms} ms on the lock)` : ''} in ${Date.now() - t0} ms`);
    const { rows } = await record(stateOf(body), 'command', { ...body, reason, via: r.via }, battery(body));
    return { body, rows };
  }

  // `reason` names what asked for it ('elevator' from the phone's elevator watch; the watch sends none)
  // and is kept on the command's door_events row.
  gated.post('/api/door', express.json(), async (req, res) => {
    const action = req.body && req.body.action;
    if (action !== 'lock' && action !== 'unlock') return res.status(400).json({ error: 'action must be lock or unlock' });
    const reason = typeof req.body.reason === 'string' ? req.body.reason.slice(0, 40) : 'watch';
    const want = action === 'lock' ? 'locked' : 'unlocked';
    try {
      const { body, rows } = await doorCommand(want, reason);
      res.json(answer(body, { recorded: rows.length > 0 }));
    } catch (e) {
      console.error(`[switchbot] ${action} (${reason}) failed:`, e);
      report(`Front door ${action} for ${reason} failed: ${e.message || e}`);
      res.status(502).json({ error: String(e.message || e) });
    }
  });

  // The phone's elevator watch (apps/Sources/ElevatorUnlock.swift): where home is, for its geofence.
  gated.get('/api/door/home', async (req, res) => {
    try {
      const row = (await sb('app_settings?select=value&key=eq.home_location'))[0];
      const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec((row && row.value) || '');
      if (!m) { report('app_settings.home_location is missing or malformed; the elevator unlock has no home'); return res.status(404).json({ error: 'no home' }); }
      res.json({ lat: Number(m[1]), lon: Number(m[2]), radius_m: 500 });
    } catch (e) { console.error('[switchbot] reading home_location failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });

  // He came home and the phone never noticed him at a lobby door (lib/lobby.js missedApproach).
  async function checkApproach(ride) {
    if (ride.outcome !== 'unlocked') return;
    const up = new Date(ride.started_at).toISOString();
    const [rides, approaches] = await Promise.all([
      sb(`elevator_rides?select=at,started_at,outcome&outcome=neq.not_ride&started_at=lt.${up}&order=started_at.desc&limit=1`),
      sb(`lobby_approaches?select=at&at=lte.${up}&order=at.desc&limit=1`),
    ]);
    if (missedApproach(ride, rides, approaches)) report(`He rode up at ${up} after a trip out and the phone fired no lobby approach, so no lobby door was opened for him`);
  }

  // Each window the elevator watch ran, with its whole trace (data-layer 00212), for tuning.
  gated.post('/api/elevator/rides', express.json({ limit: '2mb' }), async (req, res) => {
    const b = req.body || {};
    const row = { device: String(b.device || 'phone').slice(0, 20), started_at: b.started_at, ended_at: b.ended_at || null,
      outcome: b.outcome, rise_m: b.rise_m ?? null, ride_s: b.ride_s ?? null, steps_in_ride: b.steps_in_ride ?? null,
      steps_after: b.steps_after ?? null, steps_before: b.steps_before ?? null, unlock_ms: b.unlock_ms ?? null, thresholds: b.thresholds ?? null,
      trace: b.trace ?? null, error: b.error ? String(b.error).slice(0, 500) : null };
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/elevator_rides`, { method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify(row) });
      if (!r.ok) throw new Error(`${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
      // A hub-side failure (502) was already reported by POST /api/door.
      if (row.outcome === 'unlock_failed' && !/502/.test(row.error || '')) report(`Elevator unlock failed: ${row.error || 'no error given'}`);
      res.json({ ok: true });
      checkApproach(row).catch((e) => console.error('[switchbot] checking a ride up for its lobby approach failed:', e));
    } catch (e) {
      console.error('[switchbot] storing an elevator ride failed:', e);
      report(`Storing an elevator ride failed: ${e.message || e}`);
      res.status(500).json({ error: 'failed' });
    }
  });

  // ── Automatic lock ──
  // While door_unlock_modes.relock is on, EVERY unlock (the app, the watch, a PIN, an arrival, the key or
  // the thumb-turn) is followed by a lock RELOCK_MS later; if the door is opened in the meantime, RELOCK_MS
  // after it next closes. Never while the door is open, since the bolt would hit the frame: a door still
  // open at the deadline locks RELOCK_MS after it closes. A lock from anywhere ends it. Driven by
  // door_events as every source writes them (realtime INSERT, doorEvent). Held in memory, so start-up
  // reads the lock and arms itself if it finds the door unlocked and closed.
  const RELOCK_MS = 60e3;
  let relock = null;   // { reason, open, timer }
  async function relockOn() {
    try { return (await modes()).relock; }
    catch (e) { report(`Reading the relock switch failed: ${e.message || e}`); return false; }
  }
  function arm(reason, why) {
    if (relock) clearTimeout(relock.timer);
    relock = { reason, open: false, timer: setTimeout(() => relockNow(why), RELOCK_MS) };
    console.log(`[switchbot] lock armed in ${RELOCK_MS / 1000}s after ${reason}`);
  }
  async function relockNow(why) {
    const r = relock;
    if (!r) return;
    try {
      const s = stateOf(await bot.status());
      if (s.lock === 'locked') { relock = null; return; }
      if (s.door === 'opened') { r.open = true; console.log(`[switchbot] lock after ${r.reason} waits: the door is open`); return; }
      relock = null;
      await doorCommand('locked', `relock:${r.reason}`);
      console.log(`[switchbot] locked after ${r.reason}: ${why}`);
    } catch (e) {
      relock = null;
      console.error(`[switchbot] lock after ${r.reason} failed:`, e);
      report(`Front door automatic lock after ${r.reason} failed: ${e.message || e}`);
    }
  }
  // A new door_events row, from any source; the automatic lock's own lands here too.
  async function doorEvent(row) {
    if (!row) return;
    if (row.event === 'unlocked') { if (await relockOn()) arm(row.source || 'unlock', `${RELOCK_MS / 1000}s after the unlock`); return; }
    if (!relock) return;
    if (row.event === 'opened') { relock.open = true; clearTimeout(relock.timer); }
    else if (row.event === 'closed' && relock.open) {
      clearTimeout(relock.timer);
      relock.open = false;
      relock.timer = setTimeout(() => relockNow(`${RELOCK_MS / 1000}s after the door closed`), RELOCK_MS);
    } else if (row.event === 'locked') { clearTimeout(relock.timer); relock = null; }
  }
  async function armAtStart() {
    try {
      if (!(await relockOn())) return;
      const s = stateOf(await bot.status());
      if (s.lock === 'unlocked') {
        arm('start-up', `${RELOCK_MS / 1000}s after the hub started`);
        if (s.door === 'opened') { relock.open = true; clearTimeout(relock.timer); }
      }
    } catch (e) { console.error('[switchbot] checking the lock at start-up failed:', e); report(`Checking the front door at hub start-up failed: ${e.message || e}`); }
  }

  // ── Arrival approaches (docs/DOOR.md § Arrival) ──
  // Which approaches may unlock: app_settings.door_unlock_modes (data-layer 00215), so each can be tested
  // alone. Read per decision; it is one small row and the decisions are rare.
  // Signed by the hub (lib/signedsetting.js): a value anything else wrote reads as unset, which turns every
  // unlocking approach off and keeps relock on.
  const MODES = ['elevator', 'wifi', 'bluetooth', 'relock', 'lobby'];
  async function modes() {
    const value = await ctx.signedSettings.read('door_unlock_modes');
    let m = { relock: true };
    try { if (value != null) m = JSON.parse(value); } catch (e) { report(`app_settings.door_unlock_modes is not JSON: ${e.message}`); }
    return Object.fromEntries(MODES.map((k) => [k, m[k] === true]));
  }
  // Also carries app_settings.elevator_thresholds ({"minRise": 5, ...}, ElevatorDetector.Thresholds keys),
  // which the phone applies over its defaults, so the ride rules are tuned without an app build.
  gated.get('/api/door/modes', async (req, res) => {
    try {
      const row = (await sb('app_settings?select=value&key=eq.elevator_thresholds'))[0];
      let thresholds;
      try { thresholds = row && row.value ? JSON.parse(row.value) : undefined; } catch (e) { report(`app_settings.elevator_thresholds is not JSON: ${e.message}`); }
      res.json({ ...(await modes()), ...(thresholds ? { thresholds } : {}) });
    } catch (e) { console.error('[switchbot] reading modes failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });
  gated.post('/api/door/modes', express.json(), async (req, res) => {
    try {
      const next = { ...(await modes()) };
      for (const k of MODES) if (typeof (req.body || {})[k] === 'boolean') next[k] = req.body[k];
      await ctx.signedSettings.write('door_unlock_modes', JSON.stringify(next));
      res.json(next);
    } catch (e) { console.error('[switchbot] setting modes failed:', e); report(`Setting door unlock modes failed: ${e.message || e}`); res.status(502).json({ error: 'failed' }); }
  });

  // Which Wi-Fi MACs are his ({"<mac>": "phone" | "watch"}), signed like the modes, so it is set here and
  // never by editing the row. GET answers {} for a value the hub did not write.
  gated.get('/api/presence/devices', async (req, res) => {
    try { res.json(JSON.parse((await ctx.signedSettings.read('presence_devices')) || '{}')); }
    catch (e) { console.error('[switchbot] reading presence_devices failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });
  gated.post('/api/presence/devices', express.json(), async (req, res) => {
    const b = req.body || {};
    const ok = b && typeof b === 'object' && !Array.isArray(b)
      && Object.entries(b).every(([mac, who]) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) && (who === 'phone' || who === 'watch'));
    if (!ok) return res.status(400).json({ error: 'expected {"<lowercase mac>": "phone" | "watch"}' });
    try { await ctx.signedSettings.write('presence_devices', JSON.stringify(b)); res.json(b); }
    catch (e) { console.error('[switchbot] setting presence_devices failed:', e); report(`Setting presence devices failed: ${e.message || e}`); res.status(502).json({ error: 'failed' }); }
  });

  // Wi-Fi joins heard by the presence listeners (data-layer presence/, table lan_joins).
  gated.get('/api/presence/joins', async (req, res) => {
    try { res.json(await sb('lan_joins?select=at,machine,mac,ip,hostname,message&order=at.desc&limit=30')); }
    catch (e) { console.error('[switchbot] reading lan_joins failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });

  // Whether an arrival at `atIso` follows him really leaving (lib/door.js leftAndCameBack), from the last
  // day of door openings, Bluetooth departures and elevator rides down. Logged either way, for tuning.
  async function cameBack(atIso, what) {
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    const [opens, leaves, downs] = await Promise.all([
      sb(`door_events?select=at&event=eq.opened&at=gte.${since}`),
      sb(`presence_events?select=at&event=eq.leave&at=gte.${since}`),
      sb(`elevator_rides?select=started_at&outcome=eq.down&started_at=gte.${since}`),
    ]);
    const ms = (xs, k) => xs.map((r) => Date.parse(r[k]));
    const v = leftAndCameBack(Date.parse(atIso), { opens: ms(opens, 'at'), leaves: ms(leaves, 'at'), downs: ms(downs, 'started_at') });
    console.log(`[switchbot] ${what} at ${atIso}: ${v.ok ? 'an arrival' : 'not an arrival'} (${v.why})`);
    return v.ok;
  }

  // Phone and watch arrivals and departures heard over Bluetooth (data-layer presence/ble.py).
  gated.get('/api/presence/events', async (req, res) => {
    try { res.json(await sb('presence_events?select=at,machine,device,source,event,rssi,away_s&order=at.desc&limit=30')); }
    catch (e) { console.error('[switchbot] reading presence_events failed:', e); res.status(502).json({ error: 'unreachable' }); }
  });

  // His phone or watch heard again over Bluetooth after being away: unlocks when the bluetooth approach is
  // on. One unlock per device a minute; an extra unlock does nothing anyway.
  const lastBleUnlock = new Map();
  async function presenceEvent(row) {
    try {
      if (!row || row.source !== 'ble' || row.event !== 'arrive') return;
      if (!(await cameBack(row.at, `${row.device} heard over Bluetooth`))) return;
      if (!(await modes()).bluetooth) { console.log(`[switchbot] ${row.device} arrived over Bluetooth; bluetooth approach is off`); return; }
      if (Date.now() - (lastBleUnlock.get(row.device) || 0) < 60e3) return;
      lastBleUnlock.set(row.device, Date.now());
      const t = Date.now();
      const { body } = await bot.command('unlocked', (b) => stateOf(b).lock);
      await record(stateOf(body), 'command', { ...body, reason: `bluetooth:${row.device}`, arrive_at: row.at }, battery(body));
      console.log(`[switchbot] unlocked for ${row.device} arriving over Bluetooth, ${Date.now() - t}ms`);
    } catch (e) {
      console.error('[switchbot] Bluetooth arrival unlock failed:', e);
      report(`Front door unlock for a Bluetooth arrival failed: ${e.message || e}`);
    }
  }

  // A device joining the home Wi-Fi (a DHCP Discover or Request, which a phone or watch sends only when it
  // joins or rejoins) unlocks the door when the wifi approach is on and the MAC is his: app_settings
  // presence_devices, {"<mac>": "phone" | "watch"}. Both listeners hear the same join; one unlock per
  // device a minute is plenty, and an extra unlock does nothing anyway.
  const lastWifiUnlock = new Map();
  async function lanJoined(row) {
    try { await wifiArrival(row); }
    catch (e) { console.error('[switchbot] handling a Wi-Fi join failed:', e); report(`Handling a Wi-Fi join failed: ${e.message || e}`); }
  }
  async function wifiArrival(row) {
    if (!row || !/^(Discover|Request)$/.test(String(row.message || ''))) return;
    const devValue = await ctx.signedSettings.read('presence_devices');   // signed, like the modes
    let devices = {};
    try { devices = JSON.parse(devValue || '{}'); } catch (e) { report(`app_settings.presence_devices is not JSON: ${e.message}`); return; }
    const who = devices[String(row.mac).toLowerCase()];
    if (!who) return;
    if (!(await cameBack(row.at, `${who} joined the Wi-Fi`))) return;
    if (!(await modes()).wifi) { console.log(`[switchbot] ${who} joined the Wi-Fi; wifi approach is off`); return; }
    if (Date.now() - (lastWifiUnlock.get(row.mac) || 0) < 60e3) return;
    lastWifiUnlock.set(row.mac, Date.now());
    const t = Date.now();
    try {
      const { body } = await bot.command('unlocked', (b) => stateOf(b).lock);
      await record(stateOf(body), 'command', { ...body, reason: `wifi:${who}`, join_at: row.at }, battery(body));
      console.log(`[switchbot] unlocked for ${who} joining the Wi-Fi, ${Date.now() - t}ms`);
    } catch (e) {
      console.error(`[switchbot] Wi-Fi unlock for ${who} failed:`, e);
      report(`Front door unlock for ${who} joining the Wi-Fi failed: ${e.message || e}`);
    }
  }

  if (!TOKEN || !SECRET) console.error('[switchbot] SWITCHBOT_TOKEN / SWITCHBOT_SECRET not set; the front door backstop is off');
  else { setTimeout(backstop, 30e3); setInterval(backstop, BACKSTOP_MS); setTimeout(armAtStart, 20e3); }
  return { lanJoined, presenceEvent, doorEvent, doorCommandChanged: cmds.changed, unlockFront: (reason) => doorCommand('unlocked', reason) };
};
