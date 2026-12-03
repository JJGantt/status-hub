'use strict';
// The Withings scale (docs/HEALTH.md § Withings scale): every weigh-in lands in weight_log by itself.
// Withings' cloud calls the notify webhook when the scale uploads a reading; the hub then reads the
// measures changed since its cursor and writes them, deduped on the Withings measure-group id. An hourly
// backstop does the same read, and a reading only it found is reported, since the webhook missed it.
const crypto = require('crypto');
const express = require('express');
const ops = require('../lib/report');
const { createWithings, weightRows } = require('../lib/withings');

const BACKSTOP_MS = 60 * 60e3;
// A reading younger than this that the backstop finds may simply have its notification still in flight.
const LATE_MS = 15 * 60e3;

module.exports = function (ctx) {
  const { SUPABASE_KEY, SUPABASE_URL, gated, pub, sb } = ctx;
  const HOOK = process.env.WITHINGS_WEBHOOK_TOKEN || '';
  const CLIENT_ID = process.env.WITHINGS_CLIENT_ID || '';
  const CLIENT_SECRET = process.env.WITHINGS_CLIENT_SECRET || '';
  const BASE = process.env.HUB_PUBLIC_URL || 'https://jared-status-hub.fly.dev';
  const NOTIFY_URL = `${BASE}/api/withings/notify/${HOOK}`;
  const configured = !!(HOOK && CLIENT_ID && CLIENT_SECRET);
  const report = (msg) => ops.report(msg, { service: 'status-hub:withings' });
  const headers = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' };

  const store = {
    read: async () => (await sb('withings_auth?select=*&id=eq.1'))[0] || null,
    // A PATCH of the existing row, so the cursor and connected_at survive every token refresh; the
    // first connect inserts it.
    async write(row) {
      let r = await fetch(`${SUPABASE_URL}/rest/v1/withings_auth?id=eq.1`, { method: 'PATCH',
        headers: { ...headers, Prefer: 'return=representation' }, body: JSON.stringify(row) });
      if (r.ok && (await r.json()).length) return;
      if (r.ok) r = await fetch(`${SUPABASE_URL}/rest/v1/withings_auth`, { method: 'POST',
        headers: { ...headers, Prefer: 'return=minimal' }, body: JSON.stringify(row) });
      if (!r.ok) throw new Error(`withings_auth write ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    },
  };
  const w = createWithings({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: `${BASE}/api/withings/callback`, store });

  async function setCursor(iso) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/withings_auth?id=eq.1`, { method: 'PATCH',
      headers: { ...headers, Prefer: 'return=minimal' }, body: JSON.stringify({ synced_to: iso }) });
    if (!r.ok) throw new Error(`withings_auth cursor ${r.status}`);
  }

  // One sync at a time: the webhook and the backstop share a cursor.
  let chain = Promise.resolve();
  function sync(via) {
    const run = chain.then(() => syncOnce(via));
    chain = run.catch(() => {});
    return run;
  }
  async function syncOnce(via) {
    const auth = await store.read();
    if (!auth) return { inserted: [], when: new Map() };
    // From a little before the cursor, so a reading Withings stamped just under it is not skipped; the
    // unique external_id makes the overlap harmless. The first sync starts at the moment of connecting:
    // readings taken before the account was connected are never imported.
    if (!auth.synced_to) { await setCursor(new Date().toISOString()); return { inserted: [], when: new Map() }; }
    const since = Math.floor(Date.parse(auth.synced_to) / 1000) - 600;
    const floor = auth.connected_at ? Date.parse(auth.connected_at) : Date.parse(auth.synced_to);
    const res = await w.measures(since);
    const { updatetime } = res;
    const groups = res.groups.filter((g) => g.date * 1000 >= floor);
    const { rows, ambiguous } = weightRows(groups);
    let inserted = [];
    if (rows.length) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/weight_log?on_conflict=external_id`, { method: 'POST',
        headers: { ...headers, Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify(rows) });
      if (!r.ok) throw new Error(`weight_log insert ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
      inserted = await r.json();
    }
    for (const a of ambiguous) {
      console.warn(`[withings] a ${a.weight_lbs} lb reading at ${a.logged_at} (group ${a.external_id}) is unattributed in Withings and was not logged`);
    }
    if (updatetime) await setCursor(new Date(updatetime * 1000).toISOString());
    for (const row of inserted) console.log(`[withings] ${via}: logged ${row.weight_lbs} lb at ${row.logged_at} (#${row.id})`);
    const when = new Map(groups.map((g) => [String(g.grpid), g.date * 1000]));
    return { inserted, when };
  }

  // Public: Withings carries no hub credential. The secret path segment is the auth. Withings checks the
  // URL answers before it accepts a subscription, with a HEAD or GET (Express answers a HEAD from the GET
  // route), so those answer 200 too.
  function hookOk(req, res) {
    if (!configured) { console.error('[withings] a notification arrived but WITHINGS_* secrets are not set'); res.status(503).end(); return false; }
    const a = Buffer.from(String(req.params.token)), b = Buffer.from(HOOK);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { res.status(401).end(); return false; }
    return true;
  }
  pub.get('/api/withings/notify/:token', (req, res) => { if (hookOk(req, res)) res.status(200).end(); });
  pub.post('/api/withings/notify/:token', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
    if (!hookOk(req, res)) return;
    res.status(200).end();  // Withings wants a fast answer; the read happens after.
    const appli = String((req.body && req.body.appli) || '');
    if (appli !== '1') { console.log(`[withings] notification for appli ${appli || '(none)'} ignored`); return; }
    sync('webhook').then(({ inserted }) => {
      if (!inserted.length) console.log('[withings] webhook: nothing new (already logged)');
    }).catch((e) => console.error('[withings] syncing after a notification failed:', e));
  });

  // Connecting the account: the gated route hands back Withings' authorize URL (with a signed state),
  // and Withings redirects back to the public callback with a code.
  gated.get('/api/withings/connect', (req, res) => {
    if (!configured) return res.status(503).json({ error: 'WITHINGS_* secrets are not set' });
    res.json({ url: w.authorizeUrl() });
  });
  pub.get('/api/withings/callback', async (req, res) => {
    if (!configured) return res.status(503).type('text').send('Not configured');
    if (!w.checkState(req.query.state)) return res.status(400).type('text').send('Bad state');
    if (!req.query.code) { console.error('[withings] authorization came back without a code:', JSON.stringify(req.query).slice(0, 300)); return res.status(400).type('text').send('Failed'); }
    try {
      await w.exchange(String(req.query.code));
      const prev = await store.read();
      if (!prev.connected_at) {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/withings_auth?id=eq.1`, { method: 'PATCH',
          headers: { ...headers, Prefer: 'return=minimal' }, body: JSON.stringify({ connected_at: new Date().toISOString() }) });
        if (!r.ok) throw new Error(`withings_auth connected_at ${r.status}`);
      }
      await ensureSubscribed(false);
      const { inserted } = await sync('connect');
      res.type('text').send(`Connected (${inserted.length})`);
    } catch (e) {
      console.error('[withings] connecting the account failed:', e);
      res.status(502).type('text').send('Failed');
    }
  });

  // The webhook only fires while Withings holds the subscription; it drops one whose callbacks keep
  // failing. A missing one is put back and reported.
  async function ensureSubscribed(reportMissing) {
    const subs = await w.subscriptions();
    if (subs.some((s) => s.callbackurl === NOTIFY_URL)) return false;
    await w.subscribe(NOTIFY_URL);
    if (reportMissing) report('The Withings weight notification subscription was missing and has been re-created; weigh-ins were reaching the hub only through the hourly backstop');
    return true;
  }

  async function backstop() {
    try {
      if (!(await store.read())) return;
      await ensureSubscribed(true);
      const { inserted, when } = await sync('backstop');
      const late = inserted.filter((r) => Date.now() - (when.get(r.external_id) || 0) > LATE_MS);
      if (late.length) report(`Withings weigh-ins logged by the hourly backstop, not the webhook: ${late.map((r) => `${r.weight_lbs} lb at ${r.logged_at}`).join(', ')}`);
    } catch (e) { console.error('[withings] backstop sync failed:', e); }
  }
  if (!configured) console.log('[withings] WITHINGS_* secrets not set; the scale is not connected');
  else { setTimeout(backstop, 60e3); setInterval(backstop, BACKSTOP_MS); }

  return { sync, backstop };
};
