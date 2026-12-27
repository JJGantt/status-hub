'use strict';
// Supabase's REST API with the service key, server-side only. One instance, made in server.js.

module.exports = function (ctx) {
  const { SUPABASE_KEY, SUPABASE_URL } = ctx;
  const READ_RETRY_MS = ctx.READ_RETRY_MS ?? 300;
  // The waits before each further try of a write that is safe to repeat (`patiently`).
  const WRITE_RETRY_MS = ctx.WRITE_RETRY_MS ?? [1000, 5000, 15000];
  // Every request here ends: one Supabase never answers fails after this long, and is handled like any other
  // failure, instead of holding its caller (and whatever waits on that) for good.
  const TIMEOUT_MS = ctx.SUPA_TIMEOUT_MS ?? 30000;
  const fetch = (url, init) => globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });

  // A READ is retried once, after READ_RETRY_MS, when Supabase answers 5xx or 409, or the request gets
  // no answer: its gateway throws the odd single 5xx (555 among them), and the odd 409 on a plain GET,
  // that the next request does not see. A read cannot conflict, so a 409 is never the caller's fault.
  // The retry is an occurrence (console.warn); a second failure, or any other 4xx, throws and is the
  // error, with the body Supabase sent. A write is retried only where its caller says repeating it is safe (`patiently`).
  async function readOnce(path, headers, ok) {
    const url = `${SUPABASE_URL}/rest/v1/${path}`;
    let r;
    try { r = await fetch(url, { headers }); } catch (e) {
      console.warn(`[supa] read ${path} got no answer (will retry): ${e.message}`);
      await new Promise((res) => setTimeout(res, READ_RETRY_MS));
      r = await fetch(url, { headers });
      if (!ok(r)) throw await readError(path, r);
      return r.json();
    }
    if (r.status >= 500 || r.status === 409) {
      console.warn(`[supa] read ${path} answered ${r.status} (will retry)`);
      await new Promise((res) => setTimeout(res, READ_RETRY_MS));
      r = await fetch(url, { headers });
    }
    if (!ok(r)) throw await readError(path, r);
    return r.json();
  }

  async function readError(path, r) {
    let body = '';
    try { body = (await r.text()).slice(0, 300); } catch (e) { body = `(body unreadable: ${e.message})`; }
    return new Error(`supabase ${path} -> ${r.status}${body ? ' ' + body : ''}`);
  }

  // ---- Supabase REST helper (service key, server-side only) ----
  async function sb(path) {
    return readOnce(path, { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }, (r) => r.ok);
  }
  // Paginated read — Supabase caps responses at 1000 rows (db-max-rows), so page via Range.
  async function sbRange(path) {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const chunk = await readOnce(path,
        { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Range-Unit': 'items', Range: `${from}-${from + 999}` },
        (r) => r.ok || r.status === 206);
      out.push(...chunk);
      if (chunk.length < 1000) break;
    }
    return out;
  }
  async function sbWrite(path, method, body) {
    const init = {
      method,
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, init);
    if (!r.ok) throw writeError(`supabase ${method} ${path} -> ${r.status}`, r);
  }

  // An insert whose failure the caller only needs as a boolean.
  async function sbInsert(table, row) {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`,
                   'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify(row),
      });
      if (!r.ok) console.error(`[supa] insert into ${table} -> ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
      return r.ok;
    } catch (e) { console.error(`[supa] insert into ${table} failed:`, e); return false; }
  }
  // Upsert one app_settings row. app_settings is keyed, so this needs the merge-duplicates Prefer
  // header — a plain POST on an existing key 409s (which is why sbWrite, having no Prefer, can't
  // be used here). Throws on failure.
  async function putSetting(key, value) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`,
                 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }),
    });
    if (!r.ok) throw new Error(`settings upsert ${key} -> ${r.status}`);
  }

  // Upsert one row of a keyed table (the same merge-duplicates Prefer as putSetting). Throws on failure.
  async function sbUpsert(table, conflict, row) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflict}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`,
                 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row),
    });
    if (!r.ok) throw writeError(`upsert ${table} -> ${r.status}`, r);
  }

  const writeError = (msg, r) => Object.assign(new Error(msg), { status: r.status });

  // A write that can be made twice with the same result (an upsert of the same row), tried again after each of
  // WRITE_RETRY_MS when Supabase gave no answer or a 5xx: it can stop answering for most of a minute. Each retry
  // is an occurrence; the last failure, or a refusal (4xx) at once, throws.
  async function patiently(what, write) {
    for (let i = 0; ; i++) {
      try { return await write(); } catch (e) {
        if ((e.status && e.status < 500) || i >= WRITE_RETRY_MS.length) throw e;
        console.warn(`[supa] write ${what} failed (will retry): ${e.message}`);
        await new Promise((res) => setTimeout(res, WRITE_RETRY_MS[i]));
      }
    }
  }

  return { sb, sbRange, sbWrite, sbInsert, putSetting, sbUpsert, patiently };
};
