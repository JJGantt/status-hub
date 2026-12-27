'use strict';
// The /image-edit page's server half (docs/IMAGE-EDIT.md): it takes the selected part of a photo (never the photo),
// keeps it in the private `image-edits` bucket, and asks for the edit as a `home_requests` row of kind
// `image_edit`, which the Mac answers through its ChatGPT plan (data-layer src/imageEdit.ts). The page waits on
// an event stream, fed by realtime (`imageEditDone`), and then reads the picture that came back.
const crypto = require('crypto');
const express = require('express');
const { fail, logged } = require('../lib/httpfail');

const BUCKET = 'image-edits';
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KEEP_MS = 24 * 3600e3;

module.exports = function (ctx) {
  const { SUPABASE_KEY, SUPABASE_URL, gated, sb, sbWrite, fetchImpl = fetch } = ctx;
  // claim: the Mac takes a row at once when it is awake, so one unclaimed this long is a Mac asleep or away.
  // end: longer than one run may take (data-layer RUN_MS, 5 min) with another ahead of it.
  // reread: the backstop behind realtime. ping: Fly's proxy closes a stream silent for 60 s.
  const T = { claim: 15e3, end: 12 * 60e3, reread: 60e3, settle: 5e3, ping: 20e3, ...ctx.times };
  const headers = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };

  async function storage(method, path, body, type) {
    const r = await fetchImpl(`${SUPABASE_URL}/storage/v1/object/${path}`,
      { method, headers: { ...headers, ...(type ? { 'Content-Type': type } : {}) }, body });
    if (!r.ok) throw new Error(`storage ${method} ${path} -> ${r.status}`);
    return r;
  }

  // What the page is told: how it ended (`code` is limit, refused, offline or failed) and what the image model gave as
  // the reason (data-layer imageEdit.ts `Why`), never the machine's own error text.
  const verdict = (result) => {
    if (result.ok) return { ok: true };
    const v = { ok: false, code: result.code || 'failed' };
    for (const k of ['resets_at', 'stage', 'categories', 'said']) if (result[k]) v[k] = result[k];
    return v;
  };

  // Edits not finished yet, by id: the streams waiting on each and its timers.
  const open = new Map();

  function finish(id, result) {
    const job = open.get(id);
    if (!job) return;
    open.delete(id);
    job.timers.forEach(clearTimeout);
    clearInterval(job.reread);
    for (const res of job.streams) res.end(`event: done\ndata: ${JSON.stringify(verdict(result))}\n\n`);
  }

  /** Realtime: a home_requests row changed. */
  function imageEditDone(row) {
    if (row && row.kind === 'image_edit' && row.done_at) finish(row.id, row.result || {});
  }

  const read = async (id) => (await sb(`home_requests?id=eq.${id}&kind=eq.image_edit&select=id,created_at,claimed_by,done_at,result`))[0];

  /** End the row here, unless it has ended (or, for `unclaimed`, been taken) meanwhile. */
  async function close(id, code, unclaimed) {
    const only = unclaimed ? 'claimed_by=is.null' : 'done_at=is.null';
    await sbWrite(`home_requests?id=eq.${id}&${only}`, 'PATCH',
      { ...(unclaimed ? { claimed_by: 'withdrawn' } : {}), done_at: new Date().toISOString(), result: { ok: false, code, error: code } });
    const row = await read(id);
    if (row && row.done_at) finish(id, row.result || {});
    return !!row && !!row.result && row.result.code === code;
  }

  /** Follow an edit to its end, whoever is watching: made when it is asked for, and again when a page comes back
   *  to one this process did not start (the hub restarted). */
  function follow(id, createdAt) {
    if (open.has(id)) return open.get(id);
    const left = (ms) => Math.max(0, createdAt + ms - Date.now());
    const oops = (what) => (e) => console.error(`[image-edit] ${id}: ${what} failed: ${e.message || e}`);
    const job = { streams: new Set(), timers: [], reread: null };
    open.set(id, job);
    job.timers.push(setTimeout(() => close(id, 'offline', true).then(
      (gone) => { if (gone) console.log(`[image-edit] ${id}: the Mac did not take it (asleep or away)`); }, oops('withdrawing it')), left(T.claim)));
    job.timers.push(setTimeout(() => {
      console.error(`[image-edit] ${id}: taken but not finished in ${T.end / 60e3} min`);
      close(id, 'failed').catch(oops('closing it')).finally(() => finish(id, { ok: false }));
    }, left(T.end)));
    job.reread = setInterval(() => read(id).then((row) => {
      if (!row || !row.done_at) return;
      job.timers.push(setTimeout(() => {
        if (open.get(id) !== job) return;
        console.error(`[image-edit] ${id}: finished, but realtime never delivered it`);
        finish(id, row.result || {});
      }, T.settle));
    }).catch(oops('re-reading it')), T.reread);
    return job;
  }

  // Parts and results a day old are deleted when the next edit is asked for.
  async function sweep(now = Date.now()) {
    const r = await storage('POST', `list/${BUCKET}`, JSON.stringify({ prefix: '', limit: 1000, sortBy: { column: 'created_at', order: 'asc' } }), 'application/json');
    const old = (await r.json()).filter((f) => Date.parse(f.created_at) < now - KEEP_MS).map((f) => f.name);
    if (old.length) await storage('DELETE', BUCKET, JSON.stringify({ prefixes: old }), 'application/json');
  }

  // ?prompt=… would put his words in the request log, so both halves travel in the body.
  gated.post('/api/image-edit', express.json({ limit: '12mb' }), async (req, res) => {
    const b = req.body || {};
    const prompt = String(b.prompt || '').trim();
    const image = Buffer.from(String(b.image || ''), 'base64');
    if (!prompt) return res.status(400).json({ error: 'prompt required' });
    if (image.length < 100 || image[0] !== 0xff || image[1] !== 0xd8) return res.status(400).json({ error: 'image must be a jpeg' });
    const id = crypto.randomUUID();
    try {
      await storage('POST', `${BUCKET}/${id}-in.jpg`, image, 'image/jpeg');
      const created = Date.now();
      await sbWrite('home_requests', 'POST', { id, kind: 'image_edit', args: { input: `${id}-in.jpg`, prompt } });
      follow(id, created);
      res.json({ id });
    } catch (e) {
      console.error(`[image-edit] asking failed: ${e.message || e}`);
      return fail(logged(res), e, 502);
    }
    sweep().catch((e) => console.error(`[image-edit] deleting old pictures failed: ${e.message || e}`));
  });

  // Held open until the edit ends. A page that lost it (the phone locked) reconnects by itself, and an edit that
  // ended meanwhile is answered from its row at once.
  gated.get('/api/image-edit/:id/events', async (req, res) => {
    const id = String(req.params.id);
    if (!ID.test(id)) return res.status(400).json({ error: 'bad id' });
    let row;
    try { row = await read(id); }
    catch (e) { console.error(`[image-edit] ${id}: reading it failed: ${e.message || e}`); return fail(logged(res), e, 502); }
    if (!row) return res.status(404).json({ error: 'no such edit' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    if (row.done_at) return res.end(`event: done\ndata: ${JSON.stringify(verdict(row.result || {}))}\n\n`);
    res.write(': waiting\n\n');
    const job = follow(id, Date.parse(row.created_at));
    job.streams.add(res);
    const ping = setInterval(() => res.write(': waiting\n\n'), T.ping);
    res.on('close', () => { clearInterval(ping); job.streams.delete(res); });
  });

  gated.get('/api/image-edit/:id/result', async (req, res) => {
    const id = String(req.params.id);
    if (!ID.test(id)) return res.status(400).json({ error: 'bad id' });
    try {
      const bytes = Buffer.from(await (await storage('GET', `${BUCKET}/${id}-out.png`)).arrayBuffer());
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.type('png').send(bytes);
    } catch (e) {
      console.error(`[image-edit] ${id}: reading the result failed: ${e.message || e}`);
      fail(logged(res), e, 502);
    }
  });

  return { imageEditDone, sweep };
};
