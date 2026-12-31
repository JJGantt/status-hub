'use strict';
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { safeEqual, pageAfterLogin } = require('../lib/auth');
const { transcribe } = require('../lib/transcribe');
const { fail, logged } = require('../lib/httpfail');
const { menuFailure } = require('../lib/menufail');
const ops = require('../lib/report');

module.exports = function (ctx) {
  const {
    GROQ_API_KEY, HUB_PASSWORD, SUPABASE_KEY, SUPABASE_URL, auth, pub, sb, sbUpsert, sbWrite,
    settingsAll,
  } = ctx;

  // Public. Reports the commit this instance is RUNNING, which is the only way
  // to tell a deploy that shipped from one that silently never ran — a push whose workflow never fired
  // looks identical to a successful one from the outside, and did exactly that twice on 2026-08-26.
  // COMMIT is stamped at deploy time; 'dev' locally.
  pub.get('/healthz', (req, res) => res.type('text').send('ok ' + (process.env.COMMIT || 'dev')));

  // The restaurant watch app's voice input: the same Groq Whisper as /api/voice-command, transcription
  // only. It is on `pub` because that app (the Menu app, repo Menu) cannot carry
  // the hub token — it ships to TestFlight testers, so anything built into it is public. Only the OWNER's
  // device gets through, and all it can do here is turn a clip into words.
  //
  // The owner is recognised by either of two credentials, both matched by SHA-256:
  //   - `X-Owner-Token`: a dedicated random token (Fly secret CG_OWNER_TOKEN_SHA256 holds its hash). What
  //     the app should send.
  //   - `X-Owner-Key`: an Anthropic API key on the owner's devices. The watch sends whatever key the phone
  //     gave it, so the owner may hold more than one: CG_OWNER_KEY_SHA256 is a comma-separated list of
  //     hashes, the same list as `AppGate.ownerKeyHashes` in the Menu repo.
  const CG_OWNER_KEY_SHA256S = (process.env.CG_OWNER_KEY_SHA256
    || '0c4eb3445e20e7d8b5164aca839f65fad2d05683f7556addbf4ca774d9a9c990')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const CG_OWNER_TOKEN_SHA256 = process.env.CG_OWNER_TOKEN_SHA256 || '';
  // What the clips are about, as Whisper's vocabulary hint: brand names otherwise come back as ordinary
  // English that sounds alike.
  const CG_WHISPER_PROMPT = 'Someone behind a restaurant bar asking about the menu and restocking: '
    + 'liquor, wine and cocktail names, mostly brand names of vodka, gin, tequila, whiskey, bourbon and wine.';
  // Each clip's timings go to app_logs (kind voice_hub) under the watch's interaction id, beside the watch's
  // own voice_* rows, because Fly keeps only minutes of stdout. arrived = when the request reached the hub;
  // upload = how long the body took after that; groq = the transcription itself.
  function cgLog(req, started, fields) {
    const id = String(req.headers['x-interaction-id'] || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return;
    sbWrite('app_logs', 'POST', {
      timestamp: new Date(started).toISOString(), interaction_id: id.toLowerCase(), backend: 'hub:transcribe',
      kind: 'voice_hub', latency_ms: Date.now() - started, ...fields,
    }).catch((e) => console.error(`[cg-transcribe] log write failed: ${e.message}`));
  }
  // The owner's device. Every /api/cg route is behind this alone.
  const sha256hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
  function cgOwner(req) {
    const token = String(req.headers['x-owner-token'] || '');
    if (token) return !!CG_OWNER_TOKEN_SHA256 && safeEqual(sha256hex(token), CG_OWNER_TOKEN_SHA256);
    const key = String(req.headers['x-owner-key'] || '');
    if (!key) return false;
    const h = sha256hex(key);
    return CG_OWNER_KEY_SHA256S.some((owner) => safeEqual(h, owner));
  }
  // Interaction ids already reported as an unreadable clip. The set is only a cache: a deploy empties it
  // while the watch is still re-sending the same clip, so on a miss the clip's own earlier attempts in
  // app_logs decide (any hub:transcribe row with an error under that id; this attempt's row is written after).
  const cgUnreadable = new Set();
  async function cgReportedBefore(id) {
    if (cgUnreadable.has(id)) return true;
    if (!/^[0-9a-f-]{36}$/.test(id)) return false;
    try {
      const rows = await sb(`app_logs?select=id&interaction_id=eq.${id}&backend=eq.hub:transcribe&error=not.is.null&limit=1`);
      return rows.length > 0;
    } catch (err) {
      console.error(`[cg-transcribe] could not read earlier attempts for ${id}: ${err.message}`);
      return false;
    }
  }
  const cgRefusedKeys = new Set();
  pub.post('/api/cg/transcribe', async (req, res) => {
    const arrived = Date.now();
    if (!cgOwner(req)) {
      const sent = req.headers['x-owner-token'] || req.headers['x-owner-key'];
      console.log(`[cg-transcribe] REFUSED: ${sent ? 'not the owner' : 'no key'}`);
      // The refused key's hash, so a key of the owner's can be added to CG_OWNER_KEY_SHA256 without
      // anyone reading the key itself.
      const key = String(req.headers['x-owner-key'] || '');
      // Once per key: anyone can send this request, and a row per request would grow the table without end.
      const hash = key && sha256hex(key);
      if (key && !cgRefusedKeys.has(hash) && cgRefusedKeys.size < 200) {
        cgRefusedKeys.add(hash);
        cgLog(req, arrived, { error: 'not the owner', output: `key sha256 ${hash}` });
      }
      req.resume();
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (!GROQ_API_KEY) {
      console.error('[cg-transcribe] FAILED: GROQ_API_KEY is not set');
      req.resume();
      return res.status(503).json({ error: 'transcription not configured' });
    }
    const tmp = path.join(os.tmpdir(), 'cg-voice-' + crypto.randomUUID());
    let uploaded = null;
    try {
      await pipeline(req, fs.createWriteStream(tmp));
      uploaded = Date.now();
      const { size } = await fs.promises.stat(tmp);
      if (!size) {
        console.error('[cg-transcribe] FAILED: empty upload');
        cgLog(req, arrived, { error: 'empty upload', output: `upload ${uploaded - arrived}ms` });
        return res.status(400).json({ error: 'no audio' });
      }
      const ct = String(req.headers['content-type'] || 'audio/mp4');
      const { transcript } = await transcribe(tmp, ct, GROQ_API_KEY, { prompt: CG_WHISPER_PROMPT });
      const groq = Date.now() - uploaded;
      console.log(`[cg-transcribe] ${size} bytes ${ct} upload=${uploaded - arrived}ms groq=${groq}ms words=${transcript.split(/\s+/).filter(Boolean).length}`);
      cgLog(req, arrived, { output: `${size} bytes, upload ${uploaded - arrived}ms, groq ${groq}ms` });
      res.json({ transcript });
    } catch (e) {
      // The watch hanging up mid-upload (its own timeout, a dropped link) is the client's failure, not the
      // hub's: the watch logs it as voice_transcribe_retry / orders_failed, so here it is a plain line.
      const clientGone = !uploaded && (e.code === 'ECONNRESET' || e.code === 'ERR_STREAM_PREMATURE_CLOSE' || e.message === 'aborted');
      // Every provider refusing the file with a 4xx means the clip itself is unreadable (the watch's empty
      // recording: an m4a header with no audio frames). Sending it again cannot work, so it answers 422,
      // which the watch does not retry, and is reported as an error once per recording: the watch keeps an
      // unsent clip and re-sends it each time the app comes to the front, under the same interaction id.
      const unreadable = !!e.allFailed && / 4\d\d\)$/.test(String(e.message));
      const id = String(req.headers['x-interaction-id'] || '').toLowerCase();
      const repeat = unreadable && await cgReportedBefore(id);
      if (unreadable && id && !cgUnreadable.has(id)) {
        if (cgUnreadable.size >= 500) cgUnreadable.clear();
        cgUnreadable.add(id);
      }
      const status = unreadable ? 422 : (e.status || 500);
      const label = clientGone ? 'CLIENT GONE' : unreadable ? (repeat ? 'UNREADABLE CLIP AGAIN' : 'UNREADABLE CLIP') : 'FAILED';
      (clientGone || repeat ? console.log : console.error)(`[cg-transcribe] ${label}: ${status} ${String(e.message || e).slice(0, 200)}${unreadable ? ` (interaction ${id || 'none'})` : ''}`);
      cgLog(req, arrived, { error: String(e.message || e).slice(0, 200),
        output: uploaded ? `upload ${uploaded - arrived}ms, failed in groq` : 'failed during upload' });
      res.status(status).json({ error: unreadable ? 'unreadable audio' : String(e.message || e) });
    } finally {
      fs.promises.unlink(tmp).catch(() => {});
    }
  });
  // THE ORDER LIST (data-layer 00125, 00126): what the restaurant watch app heard guests order, one row per
  // item, written in two passes by the watch's own model (Menu repo, MenuApp/Orders.swift): POST as heard,
  // then /standardize matches each row to the menu and renames it in place. The table has no anon policy,
  // so these owner-gated routes are the only way in. Open orders are the ones not marked done.
  //
  // Which model runs each pass is a hub setting, so switching needs no build: `cg_orders_model_first` /
  // `cg_orders_model_second` in app_settings (a model id, e.g. claude-haiku-4-5), Sonnet when unset.
  const CG_ORDER_KINDS = new Set(['dish', 'wine', 'liquor', 'cocktail', 'other']);
  async function cgOrdersOpen() {
    return sb('cg_orders?select=id,created_at,kind,item_id,name,qty,note,heard_name,standardized_at'
      + '&done_at=is.null&order=created_at.desc&limit=200');
  }
  async function cgOrderModels() {
    const s = await settingsAll().catch((e) => { console.error('[cg] settings read failed, using the default models:', e); return {}; });
    return { first: s.cg_orders_model_first || 'claude-sonnet-5', second: s.cg_orders_model_second || 'claude-sonnet-5' };
  }
  // Writes under one recording id run one after another, so a retry that arrives while the first write is
  // still landing finds its rows instead of writing them again.
  const cgWriting = new Map();
  async function cgInTurn(id, write) {
    if (!id) return write();
    const mine = (cgWriting.get(id) || Promise.resolve()).catch(() => {}).then(write);
    cgWriting.set(id, mine);
    try { return await mine; } finally { if (cgWriting.get(id) === mine) cgWriting.delete(id); }
  }
  pub.get('/api/cg/orders', async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    try { res.json({ orders: await cgOrdersOpen(), models: await cgOrderModels() }); }
    catch (e) { fail(res, e, 502); }
  });
  pub.post('/api/cg/orders', express.json({ limit: '64kb' }), async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {};
    const id = /^[0-9a-f-]{36}$/i.test(String(b.interaction_id || '')) ? String(b.interaction_id).toLowerCase() : null;
    const items = Array.isArray(b.items) ? b.items : [];
    const heard = b.heard ? String(b.heard).slice(0, 2000) : null;
    // Items arrive as heard (the first pass). One already carrying a menu id (a build from before the two
    // passes) counts as standardized, and so does a whole transcript listed as one row (the watch's fallback
    // when its first pass fails): it can hold several items, and matching it later would rename the row to
    // one of them and hide the rest. Its name is as long as a transcript, so none of the order is cut off.
    const rows = items.map((i) => {
      const name = String((i && i.name) || '').trim().slice(0, 2000);
      const matched = !!(i && i.item_id);
      const whole = items.length === 1 && !!heard && name === heard.trim();
      return {
        kind: CG_ORDER_KINDS.has(i && i.kind) ? i.kind : 'other',
        item_id: matched ? String(i.item_id).slice(0, 200) : null,
        name,
        heard_name: name,
        qty: Math.max(1, Math.min(99, parseInt(i && i.qty, 10) || 1)),
        note: i && i.note ? String(i.note).trim().slice(0, 300) : null,
        heard,
        interaction_id: id,
        standardized_at: matched || whole ? new Date().toISOString() : null,
      };
    }).filter((r) => r.name);
    if (!rows.length) return res.status(400).json({ error: 'no items' });
    try {
      // One write per recording: a retry of it (the watch's request timed out after this insert landed, or
      // its fallback after a failed pass) answers with the rows already written under the id, never a copy.
      const added = await cgInTurn(id, async () => {
        if (id) {
          const prior = await sb(`cg_orders?interaction_id=eq.${id}&select=id,created_at,kind,item_id,name,qty,note,heard_name,standardized_at`);
          if (prior.length) {
            console.log(`[cg-orders] ${id} already written (${prior.length} rows); not adding again`);
            return prior;
          }
        }
        const r = await fetch(`${SUPABASE_URL}/rest/v1/cg_orders`, {
          method: 'POST',
          headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json',
                     Prefer: 'return=representation' },
          body: JSON.stringify(rows),
        });
        if (!r.ok) throw new Error(`supabase POST cg_orders -> ${r.status}`);
        console.log(`[cg-orders] +${rows.length}: ${rows.map((x) => `${x.qty}x ${x.name}`).join(', ').slice(0, 300)}`);
        return r.json();
      });
      res.json({ added, orders: await cgOrdersOpen() });
    } catch (e) { fail(res, e, 502); }
  });
  // The second pass: each row the first pass wrote, matched to the menu ({id, kind, item_id, name, note}) or
  // left as heard ({id} alone). Either way the row is marked standardized.
  //
  // A note already on the row is kept word for word: it is how the guest asked, and a rewrite that drops a
  // restriction (an allergy, celiac, no nuts) could harm them. The pass's own note is taken only when the row has none.
  pub.post('/api/cg/orders/standardize', express.json({ limit: '64kb' }), async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const ups = Array.isArray(req.body && req.body.updates) ? req.body.updates : [];
    const now = new Date().toISOString();
    try {
      const ids = ups.map((u) => String((u && u.id) || '')).filter((i) => /^[0-9a-f-]{36}$/i.test(i));
      const notes = new Map((ids.length ? await sb(`cg_orders?id=in.(${ids.join(',')})&select=id,note`) : [])
        .map((r) => [r.id, r.note || '']));
      for (const u of ups) {
        if (!/^[0-9a-f-]{36}$/i.test(String(u && u.id || ''))) continue;
        const patch = { standardized_at: now };
        if (u.item_id && u.name) {
          patch.kind = CG_ORDER_KINDS.has(u.kind) ? u.kind : 'other';
          patch.item_id = String(u.item_id).slice(0, 200);
          patch.name = String(u.name).trim().slice(0, 200);
          const note = typeof u.note === 'string' ? u.note.trim().slice(0, 300) : '';
          if (note && !(notes.get(String(u.id).toLowerCase()) || '').trim()) patch.note = note;
        }
        await sbWrite(`cg_orders?id=eq.${u.id}`, 'PATCH', patch);
      }
      res.json({ orders: await cgOrdersOpen() });
    } catch (e) { fail(res, e, 502); }
  });
  // Marks one order done ({id}) or every open one ({all: true}).
  pub.post('/api/cg/orders/done', express.json(), async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {};
    const which = b.all === true ? 'done_at=is.null' : /^[0-9a-f-]{36}$/i.test(String(b.id || '')) ? `id=eq.${b.id}` : null;
    if (!which) return res.status(400).json({ error: 'id or all' });
    try {
      await sbWrite(`cg_orders?${which}`, 'PATCH', { done_at: new Date().toISOString() });
      res.json({ orders: await cgOrdersOpen() });
    } catch (e) { fail(res, e, 502); }
  });
  // {failures: [{at, device, build, kind, tool?, error, interaction_id}]}: every failed step on the owner's
  // phone or watch, which has no reporter of its own (lib/menufail.js). The app keeps them until this answers.
  pub.post('/api/cg/failures', express.json({ limit: '2mb' }), (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const sent = (req.body || {}).failures;
    if (!Array.isArray(sent)) return res.status(400).json({ error: 'failures' });
    for (const f of sent.slice(0, 200)) {
      const failure = menuFailure(f);
      if (!failure) continue;
      console.log('[cg-failure]', failure.message);
      (failure.occurrence ? ops.occurrence : ops.report)(failure.message,
        { machine: 'client', service: 'menu-app', context: failure.context, diagnostic: failure.diagnostic, trusted: failure.trusted });
    }
    res.status(204).end();
  });
  // THE MENU APP'S INVENTORY WRITES: the restock list, the bottle catalog and the shelf areas. The app reads
  // these tables with its own Supabase key and writes them only here, behind the owner check. Each route
  // takes only the fields the app edits, and refuses (4xx, with the reason, which the app's assistant reads)
  // what Supabase would otherwise refuse as a 5xx of ours.
  const CG_KINDS = new Set(['wine', 'liquor', 'soda', 'misc']);
  const CG_LOCATION = { area: 'text', row: 'int', column: 'int' };
  const CG_BOTTLE_FIELDS = { name: 'text', category: 'text', varietal: 'text', tasting_notes: 'text', food_pairing: 'text', image_url: 'text' };
  for (const spot of ['primary', 'backup']) for (const [k, t] of Object.entries(CG_LOCATION)) CG_BOTTLE_FIELDS[`${spot}_${k}`] = t;
  const cgText = (v, max = 200) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);
  const cgJson = express.json({ limit: '64kb' });
  const cgAreas = () => sb('bottle_areas?select=*&order=name.asc');
  // The bottle fields of a body, or the reason it is refused.
  async function cgBottleFields(b) {
    const row = {};
    for (const [k, v] of Object.entries(b)) {
      const type = CG_BOTTLE_FIELDS[k];
      if (!type) return { error: `cannot set ${k}` };
      if (v !== null && (type === 'int' ? !Number.isInteger(v) : typeof v !== 'string' || v.length > 8000)) return { error: `bad ${k}` };
      row[k] = v;
    }
    const named = [row.primary_area, row.backup_area].filter((a) => a != null);
    if (named.length) {
      const areas = (await cgAreas()).map((a) => a.name);
      const missing = named.find((a) => !areas.includes(a));
      if (missing !== undefined) return { error: `no area named ${missing}; areas: ${areas.join(', ')}` };
    }
    return { row };
  }
  // {items: [{product_id, product_kind, quantity, name?}]}: each item's new total, 0 taking it off, or
  // {clear: true}. Answers with the list as saved. An item named twice keeps its last total.
  pub.post('/api/cg/restock', cgJson, async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {};
    const items = new Map();
    if (b.clear !== true) {
      for (const i of Array.isArray(b.items) ? b.items : []) {
        const id = cgText(i && i.product_id);
        if (!id || !Number.isInteger(i.quantity) || i.quantity < 0 || i.quantity > 9999
            || !(i.product_kind == null || CG_KINDS.has(i.product_kind))) return res.status(400).json({ error: 'bad item' });
        const name = cgText(i.name);
        items.set(id, { product_id: id, product_kind: i.product_kind || 'liquor', quantity: i.quantity, ...(name ? { name } : {}) });
      }
      if (!items.size) return res.status(400).json({ error: 'items or clear' });
    }
    try {
      if (b.clear === true) await sbWrite('restock_items?product_id=not.is.null', 'DELETE');
      // Rows with a name and rows without go up separately: PostgREST wants one set of columns per request,
      // and a name left out must keep the one stored.
      const keep = [...items.values()].filter((i) => i.quantity > 0);
      for (const rows of [keep.filter((i) => i.name), keep.filter((i) => !i.name)]) {
        if (rows.length) await sbUpsert('restock_items', 'product_id', rows);
      }
      for (const i of items.values()) {
        if (!i.quantity) await sbWrite(`restock_items?product_id=eq.${encodeURIComponent(i.product_id)}`, 'DELETE');
      }
      res.json({ items: await sb('restock_items?select=*&order=added_at.asc') });
    } catch (e) { fail(res, e, 502); }
  });
  // {action: add | rename | remove, name, new_name?}. Answers with the areas as saved.
  pub.post('/api/cg/areas', cgJson, async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const { action } = req.body || {};
    const name = cgText((req.body || {}).name);
    const next = cgText((req.body || {}).new_name);
    if (!name || !['add', 'rename', 'remove'].includes(action) || (action === 'rename' && !next)) {
      return res.status(400).json({ error: 'action and name' });
    }
    const at = `name=eq.${encodeURIComponent(name)}`;
    try {
      const areas = (await cgAreas()).map((a) => a.name);
      if (action === 'add') {
        if (!areas.includes(name)) await sbWrite('bottle_areas', 'POST', { name });
      } else if (!areas.includes(name)) {
        return res.status(404).json({ error: `no area named ${name}; areas: ${areas.join(', ')}` });
      } else if (action === 'rename') {
        if (next !== name && areas.includes(next)) return res.status(409).json({ error: `${next} already exists` });
        await sbWrite(`bottle_areas?${at}`, 'PATCH', { name: next });
      } else {
        const v = encodeURIComponent(name);
        const [primary, backup] = await Promise.all(['primary_area', 'backup_area'].map((c) => sb(`bottles?select=id&${c}=eq.${v}&limit=1`)));
        if (primary.length || backup.length) return res.status(409).json({ error: `bottles are still in ${name}` });
        await sbWrite(`bottle_areas?${at}`, 'DELETE');
      }
      res.json({ areas: await cgAreas() });
    } catch (e) { fail(res, e, 502); }
  });
  // A new bottle, or an existing one's fields set: {id, name, kind, ...}. `deleted` is not touched.
  pub.post('/api/cg/bottles', cgJson, async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const { id: rawId, kind, ...rest } = req.body || {};
    const id = cgText(rawId);
    if (!id || !cgText(rest.name) || !CG_KINDS.has(kind)) return res.status(400).json({ error: 'id, name and kind' });
    try {
      const { row, error } = await cgBottleFields(rest);
      if (error) return res.status(400).json({ error });
      await sbUpsert('bottles', 'id', { id, kind, ...row });
      res.json({ ok: true });
    } catch (e) { fail(res, e, 502); }
  });
  // {id, <fields>} or {id, deleted: true}, a soft delete. 404 for an id not in the catalog; a readonly
  // bottle is never deleted.
  pub.post('/api/cg/bottles/update', cgJson, async (req, res) => {
    if (!cgOwner(req)) return res.status(401).json({ error: 'unauthorized' });
    const { id: rawId, deleted, ...rest } = req.body || {};
    const id = cgText(rawId);
    if (!id || (deleted !== undefined && deleted !== true) || !(deleted || Object.keys(rest).length)) {
      return res.status(400).json({ error: 'id and a change' });
    }
    try {
      const { row, error } = await cgBottleFields(rest);
      if (error) return res.status(400).json({ error });
      const at = `id=eq.${encodeURIComponent(id)}`;
      const [bottle] = await sb(`bottles?${at}&select=id,readonly`);
      if (!bottle) return res.status(404).json({ error: `no bottle ${id}` });
      if (deleted && bottle.readonly) return res.status(409).json({ error: `${id} is readonly` });
      await sbWrite(`bottles?${at}`, 'PATCH', deleted ? { ...row, deleted: true } : row);
      res.json({ ok: true });
    } catch (e) { fail(res, e, 502); }
  });
  pub.get('/login', (req, res) => res.type('html').send(loginHtml('', req.query.next)));
  // LOGIN LOCKOUT: a wrong password is a guess against the same per-address budget as a wrong
  // password-derived token at the gate (`guessLimit`, lib/auth.js), so neither way in can be used to
  // guess past the other's limit. Signed-in devices are unaffected: they never post to /login.
  // The one route that takes an HTML form. No other route parses one, so a form posted from another page
  // never fills a JSON route's body.
  pub.post('/login', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
    const next = (req.body || {}).next;
    if (!auth.mayGuess(req)) return res.status(429).type('html').send(loginHtml('Too many attempts', next));
    if (safeEqual(String((req.body || {}).password || ''), HUB_PASSWORD)) {
      return auth.login(req, res).then(() => res.redirect(pageAfterLogin(next)), (e) => {
        console.error('[login] could not store the session:', e.message);
        logged(res).status(503).type('text').send('unavailable');
      });
    }
    auth.failGuess(req, String((req.body || {}).password || ''));
    console.warn(`[login] wrong password from ${auth.clientIp(req)}`);
    res.status(401).type('html').send(loginHtml('Wrong password', next));
  });

  // Public, unauthenticated, and deliberately on `pub`: Google has to fetch these
  // as an anonymous crawler. Behind the gate it gets the login page and every check fails.
  //
  // Why the hub hosts them at all: publishing an OAuth app to production (which the Gmail
  // integration needs, because an app left in "Testing" is issued refresh tokens Google
  // revokes after 7 days) requires a homepage, privacy policy and terms on a domain verified
  // in Search Console. fly.dev is on the Public Suffix List, so jared-status-hub.fly.dev is a
  // registrable domain we control -- no domain purchase needed.
  //
  // GSC_VERIFICATION holds the filename Search Console issues, e.g. "google<hex>.html". Matching
  // on it rather than answering any /google*.html means this cannot be used by anyone else to
  // claim the domain in their own Search Console.
  if (process.env.GSC_VERIFICATION) {
    pub.get(`/${process.env.GSC_VERIFICATION}`, (req, res) =>
      res.type('text').send(`google-site-verification: ${process.env.GSC_VERIFICATION}`));
  }

  for (const doc of ['privacy', 'terms']) {
    pub.get(`/${doc}`, (req, res) => {
      const file = path.join(__dirname, '..', 'legal', `${doc}.html`);
      if (!fs.existsSync(file)) return res.status(404).type('text').send('not found');
      res.setHeader('Cache-Control', 'no-cache');
      res.type('html').send(fs.readFileSync(file, 'utf8'));
    });
  }


  // ---- login page (server-rendered; public, no client modules) ----
  // `next` is the page asked for, carried through the form (`pageAfterLogin` decides whether it is one).
  function loginHtml(err, next) {
    const to = pageAfterLogin(next).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    return `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
  <title>Status Hub</title><style>
  body{background:#0b0d10;color:#e8eaed;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0}
  form{background:#151a20;padding:28px;border-radius:14px;width:280px;text-align:center}
  input{width:100%;padding:12px;margin:10px 0;border-radius:8px;border:1px solid #2a313a;background:#0b0d10;color:#e8eaed;box-sizing:border-box}
  button{width:100%;padding:12px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer}
  .err{color:#f87171;font-size:14px;min-height:18px}</style>
  <form method=post action=/login><h2>Status Hub</h2>
  <div class=err>${err || ''}</div>
  <input type=hidden name=next value="${to}">
  <input type=password name=password placeholder=Password autocomplete=current-password autofocus>
  <button>Enter</button></form>`;
  }

};
