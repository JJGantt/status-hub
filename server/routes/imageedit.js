'use strict';
// The /image-edit page's server half (docs/IMAGE-EDIT.md): it takes the selected part of a photo (never the photo),
// keeps it in the private `image-edits` bucket, and asks for the edit as a `home_requests` row of kind
// `image_edit`, which the Mac answers through its ChatGPT plan (data-layer src/imageEdit.ts). When the plan is used up
// or the Mac is away, the edit is made here by OpenAI's API (lib/imageapi.js). The page waits on an event stream, fed
// by realtime (`imageEditDone`), and then reads the picture that came back.
const crypto = require('crypto');
const express = require('express');
const { fail, logged } = require('../lib/httpfail');
const api = require('../lib/imageapi');

const BUCKET = 'image-edits';
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KEEP_MS = 24 * 3600e3;
const MAX_REFS = 4, MAX_PARTS = 6;
// The ends without a picture that the API can still make one after. A refusal would be refused again, and a broken Codex
// is reported rather than paid around.
const PAID = new Set(['limit', 'offline']);
const isJpeg = (b) => b.length >= 100 && b[0] === 0xff && b[1] === 0xd8;

module.exports = function (ctx) {
  const { SUPABASE_KEY, SUPABASE_URL, gated, sb, sbWrite, fetchImpl = fetch, openaiKey = process.env.OPENAI_API_KEY } = ctx;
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

  // Edits not finished yet, by id: the streams waiting on each and its timers. `paying` is one the API is making: its row
  // already says how the plan's own try ended.
  const open = new Map();

  function finish(id, result) {
    const job = open.get(id);
    if (!job || job.paying) return;
    job.timers.forEach(clearTimeout);
    clearInterval(job.reread);
    if (!result.ok && PAID.has(result.code)) {
      job.paying = true;
      byApi(id, result).catch((e) => {
        console.error(`[image-edit] ${id}: the API fallback failed: ${e.message || e}`);
        return result;
      }).then((end) => { job.paying = false; tell(id, job, end); });
    } else tell(id, job, result);
  }

  /** Make the edit by OpenAI's API → how it ended, kept on the row for a page that comes back later. */
  async function byApi(id, result) {
    if (!openaiKey) throw new Error('OPENAI_API_KEY is not set');
    const { args } = await read(id);
    const pictures = await Promise.all([args.input, ...(args.refs || [])].map(async (n) => Buffer.from(await (await storage('GET', `${BUCKET}/${n}`)).arrayBuffer())));
    const got = await api.edit(pictures, args.prompt, { key: openaiKey, fetchImpl });
    let end = { ...result, ...got };
    if (got.png) {
      await storage('POST', `${BUCKET}/${id}-out.png`, got.png, 'image/png');
      end = { ok: true, text: `${id}-out.png`, machine: 'api', after: result.code };
      console.log(`[image-edit] ${id}: made by the API (${result.code}), tokens in ${got.usage.input_tokens} out ${got.usage.output_tokens}`);
    }
    await sbWrite(`home_requests?id=eq.${id}`, 'PATCH', { result: end }).catch((e) => console.error(`[image-edit] ${id}: keeping how it ended failed: ${e.message || e}`));
    return end;
  }

  function tell(id, job, result) {
    open.delete(id);
    for (const res of job.streams) res.end(`event: done\ndata: ${JSON.stringify(verdict(result))}\n\n`);
  }

  /** Realtime: a home_requests row changed. */
  function imageEditDone(row) {
    if (row && row.kind === 'image_edit' && row.done_at) finish(row.id, row.result || {});
  }

  const read = async (id) => (await sb(`home_requests?id=eq.${id}&kind=eq.image_edit&select=id,created_at,args,claimed_by,done_at,result`))[0];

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

  // ?prompt=… would put his words in the request log, so everything travels in the body: the part, his words, the
  // reference photos with the numbers the page shows on them, and how many parts of each were marked (the parts of one
  // photo travel as one picture: public/patch.js layout), whether any was drawn round with the lasso, and
  // whether anything in a picture is blacked out.
  gated.post('/api/image-edit', express.json({ limit: '24mb' }), async (req, res) => {
    const b = req.body || {};
    const prompt = String(b.prompt || '').trim();
    const image = Buffer.from(String(b.image || ''), 'base64');
    if (!prompt) return res.status(400).json({ error: 'prompt required' });
    if (!isJpeg(image)) return res.status(400).json({ error: 'image must be a jpeg' });
    const refs = (Array.isArray(b.refs) ? b.refs : []).map((r) => ({ n: r && r.n, parts: (r && r.parts) || 0, covered: !!r && r.covered === true, image: Buffer.from(String((r && r.image) || ''), 'base64') }));
    const parts = b.parts === undefined ? 1 : b.parts, count = (n, least) => Number.isInteger(n) && n >= least && n <= MAX_PARTS;
    if (!count(parts, 1) || !refs.every((r) => count(r.parts, 0))) return res.status(400).json({ error: `parts must be a number up to ${MAX_PARTS}` });
    if (refs.length > MAX_REFS || new Set(refs.map((r) => r.n)).size !== refs.length || !refs.every((r) => Number.isInteger(r.n) && r.n >= 1 && r.n <= 9 && isJpeg(r.image))) {
      return res.status(400).json({ error: `refs must be up to ${MAX_REFS} numbered jpegs` });
    }
    const id = crypto.randomUUID();
    try {
      const named = refs.map((r) => ({ ...r, name: `${id}-ref${r.n}.jpg` }));
      await Promise.all([{ name: `${id}-in.jpg`, image }, ...named].map((f) => storage('POST', `${BUCKET}/${f.name}`, f.image, 'image/jpeg')));
      const created = Date.now();
      await sbWrite('home_requests', 'POST', { id, kind: 'image_edit', args: {
        input: `${id}-in.jpg`, ...(refs.length ? { refs: named.map((r) => r.name) } : {}),
        prompt: api.imagePrompt(prompt, { refs, parts, lasso: b.lasso === true, covered: b.covered === true }),
      } });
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
    if (row.done_at && !(open.get(id) || {}).paying) return res.end(`event: done\ndata: ${JSON.stringify(verdict(row.result || {}))}\n\n`);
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
