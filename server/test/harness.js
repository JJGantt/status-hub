'use strict';
// Runs the real server (server.js, unmodified) as a child process against a fake Supabase, so a test
// exercises the same Express app, middleware order and routes that run on Fly. Only external services
// are stood in for: Supabase is `fakeSupabase` below; Groq, APNs and the ops responder are simply left
// unconfigured (no keys), which every route already handles.
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const sha256hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// PostgREST, as far as the hub uses it: GET with eq./in./is.null filters, POST (insert), PATCH, DELETE,
// and GET rpc/<function> (`rpc` below). Every table starts empty. `tables` is exposed so a test can seed or inspect rows,
// and `reads` lists every GET as `table?query`, so a test can check what a route asked for.
function fakeSupabase() {
  const tables = {};
  const matches = (row, params) => {
    for (const [k, v] of params) {
      if (['select', 'order', 'limit', 'on_conflict', 'offset'].includes(k)) continue;
      if (v.startsWith('eq.') && String(row[k]) !== v.slice(3)) return false;
      if (v === 'is.null' && row[k] != null) return false;
      if (v.startsWith('in.(') && !v.slice(4, -1).split(',').includes(String(row[k]))) return false;
    }
    return true;
  };
  let api;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Range', '0-0/0');
      let data = [];
      try { data = body ? JSON.parse(body) : []; } catch {}
      const fn = /^\/rest\/v1\/rpc\/([^/]+)$/.exec(u.pathname);
      if (fn) return res.end(JSON.stringify(api.rpc[fn[1]] ? api.rpc[fn[1]](u.searchParams, data) : null));
      const m = /^\/rest\/v1\/([^/]+)$/.exec(u.pathname);
      // Storage objects, for a test that sets `storage` to a Map (path -> body); otherwise there is no storage.
      const obj = api.storage && /^\/storage\/v1\/object\/(.+)$/.exec(u.pathname);
      if (obj && obj[1].startsWith('list/')) return res.end('[]');
      if (obj && api.storage.down) { res.statusCode = 503; return res.end('{}'); }
      if (obj) {
        const has = api.storage.has(obj[1]);
        if (req.method === 'POST') api.storage.set(obj[1], body);
        else if (!has) { res.statusCode = 400; return res.end('{}'); }
        else if (req.method === 'DELETE') api.storage.delete(obj[1]);
        else return res.end(api.storage.get(obj[1]));
        return res.end('{}');
      }
      if (!m) { res.statusCode = 404; return res.end('{}'); }
      const rows = (tables[m[1]] = tables[m[1]] || []);
      if (api.failWrites && req.method !== 'GET') { res.statusCode = 500; return res.end('{}'); }
      // `failReads` names tables whose reads are refused; `slowReads[table]` holds a read back that long, so a test can land a write inside it.
      if (req.method === 'GET' && api.failReads.has(m[1])) { res.statusCode = 503; return res.end('{}'); }
      if (req.method === 'GET') {
        api.reads.push(u.pathname.slice(9) + u.search);
        // A plain column list is honoured, so a route that reads a column it did not select gets nothing.
        const cols = (u.searchParams.get('select') || '*').split(',');
        const pick = cols.every((c) => /^\w+$/.test(c)) ? (r) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])) : (r) => r;
        const answer = () => res.end(JSON.stringify(rows.filter((r) => matches(r, u.searchParams)).map(pick)));
        return api.slowReads[m[1]] ? setTimeout(answer, api.slowReads[m[1]]) : answer();
      }
      const hit = rows.filter((r) => matches(r, u.searchParams));
      if (req.method === 'POST') {
        // An upsert (on_conflict + merge-duplicates) replaces the row with the same key.
        const keys = /merge-duplicates/.test(req.headers.prefer || '') && u.searchParams.get('on_conflict');
        if (keys) for (const r of [].concat(data)) {
          const i = rows.findIndex((x) => keys.split(',').every((k) => String(x[k]) === String(r[k])));
          if (i >= 0) rows.splice(i, 1);
        }
        const added = [].concat(data).map((r) => ({ created_at: new Date().toISOString(), ...r }));
        rows.push(...added);
        res.statusCode = 201;
        return res.end(JSON.stringify(added));
      }
      if (req.method === 'PATCH') { hit.forEach((r) => Object.assign(r, data)); return res.end(JSON.stringify(hit)); }
      if (req.method === 'DELETE') { tables[m[1]] = rows.filter((r) => !hit.includes(r)); return res.end('[]'); }
      res.end('[]');
    });
  });
  // Postgres functions, by name: each answers like the real one would on empty tables.
  const rpc = {
    muscle_volume: () => ({ window: [], bouts: [], days: [], targets: { _default: 14 } }),
    desk_sessions_state: () => ({ numbers: {}, focus: { session_id: null, pinned: false, pending: false } }),
  };
  api = { tables, rpc, failWrites: false, failReads: new Set(), slowReads: {}, reads: [], close: () => server.close() };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    api.url = `http://127.0.0.1:${server.address().port}`;
    resolve(api);
  }));
}

const PASSWORD = 'test-password';
const DEVICE_TOKEN = 'test-device-token';
const OWNER_TOKEN = 'test-owner-token';
const OWNER_KEY = 'test-anthropic-key';
const PASSWORD_TOKEN = sha256hex('status-hub:' + PASSWORD);
const SIGNING_KEY = 'dGVzdC1odWItc2lnbmluZy1rZXktMzItYnl0ZXMhISE';

// Start the hub on a free port. Resolves once it is listening and has loaded its sessions.
async function startHub(supa, env = {}) {
  const port = await new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-test-'));
  const child = spawn(process.execPath, [SERVER], {
    cwd: path.dirname(SERVER),
    env: {
      PATH: process.env.PATH, HOME: spool, TZ: process.env.TZ || 'UTC',
      PORT: String(port), SUPABASE_URL: supa.url, SUPABASE_KEY: 'test-service-key',
      HUB_PASSWORD: PASSWORD, TV_TOKEN: DEVICE_TOKEN, HUB_SIGNING_KEY: SIGNING_KEY,
      CG_OWNER_TOKEN_SHA256: sha256hex(OWNER_TOKEN), CG_OWNER_KEY_SHA256: sha256hex(OWNER_KEY),
      OPS_TOKEN: '', OPS_URLS: 'http://127.0.0.1:9', OPS_SPOOL: path.join(spool, 'ops-spool.jsonl'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('hub did not start:\n' + out)), 20000);
    const check = () => {
      if (/status-hub on :/.test(out) && /sessions loaded/.test(out)) { clearTimeout(t); resolve(); }
    };
    child.stdout.on('data', check);
    child.on('exit', (code) => { clearTimeout(t); reject(new Error(`hub exited ${code}:\n${out}`)); });
  });
  child.removeAllListeners('exit');
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    output: () => out,
    stop: () => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); }),
    req: (p, init) => request(base + p, init),
  };
}

// One HTTP request with exactly the headers given (fetch would add its own Sec-Fetch-Mode, which is the
// header the gate reads to tell a page load from a fetch), never following a redirect. Resolves to
// { status, headers: { get }, text(), json() }.
function request(url, { method = 'GET', headers = {}, body } = {}) {
  if (body instanceof URLSearchParams) {
    headers = { 'Content-Type': 'application/x-www-form-urlencoded', ...headers };
    body = body.toString();
  }
  return new Promise((resolve, reject) => {
    const r = http.request(url, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({
          status: res.statusCode,
          headers: { get: (k) => { const v = res.headers[k.toLowerCase()]; return v == null ? null : [].concat(v).join(', '); } },
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    r.on('error', reject);
    if (body != null) r.write(body);
    r.end();
  });
}

// The `hub` cookie a response sets, or null.
function setCookie(res) {
  const raw = res.headers.get('set-cookie') || '';
  const m = /(?:^|,\s*)hub=([^;]*)/.exec(raw);
  return m ? m[1] : null;
}

const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const WKWEBVIEW = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const NAV = { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };

module.exports = { fakeSupabase, startHub, setCookie, sha256hex, PASSWORD, DEVICE_TOKEN, PASSWORD_TOKEN, SIGNING_KEY,
                   OWNER_TOKEN, OWNER_KEY, SAFARI, WKWEBVIEW, NAV };
