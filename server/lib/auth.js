'use strict';
// Who a request is. Three credentials sign a request in, from a cookie (`hub`) or a header
// (`X-Hub-Token`, or `Authorization: Bearer`):
//
//   - a SESSION, `s.<id>.<secret>`: what /login sets. One `hub_sessions` row per browser (data-layer
//     00153), holding only `secret_mac`, an HMAC of the secret's SHA-256 keyed by a key derived from
//     HUB_SIGNING_KEY (data-layer 00308). The key is a Fly secret held only here, so a row written by
//     anyone else holding the database key never signs anyone in. Any one session, or all, can be
//     revoked without touching the password (`revoke`).
//   - the DEVICE token, TV_TOKEN: the kiosk, the bedroom TV, and every machine client (bin/hub, the
//     voice worker, the responder). Sent in a header. A browser that can only be given a URL (the
//     Pi's kiosk) loads a PAGE once with it as `?token=`, and the gate trades that for the DEVICE
//     COOKIE (`d.<hmac>`, derived from TV_TOKEN, so rotating TV_TOKEN ends it) and redirects to the
//     same URL without the token. Anywhere else `?token=` is ignored. Revoked by rotating TV_TOKEN.
//   - the PASSWORD-DERIVED token, sha256("status-hub:" + password): what the native app derives from
//     the password in its Keychain and sends as X-Hub-Token, seeds as its web view's cookie, and hands
//     the watch; and what every browser signed in before sessions existed holds. It is a password
//     equivalent and ends only when HUB_PASSWORD changes. A browser (not the app's web view) that
//     loads a page with it is moved onto a session (`upgrade`), so its stored cookie becomes
//     revocable.
//
// Beside them, the STYLE SEARCH token, STYLE_SEARCH_TOKEN, signs nobody in: in a header it lets a GET of
// the routes in STYLE_SEARCH_PATHS through and nothing else. It is for the rented Mac, whose admins are
// not only Jared, so that machine never holds a credential that opens the hub.
//
// GUESSING. Sessions, the device token and the device cookie are random, so guessing them is hopeless;
// the password and the password-derived token are not, since each is only as strong as the password.
// Every way to try one (POST /login, a header, the cookie) draws on ONE budget per client address
// (`guessLimit`): GUESS_MAX distinct wrong values inside GUESS_WINDOW_MS and that address gets no more
// password checks until the oldest ages out. Random credentials are still checked while it is locked,
// so an attacker can never lock out the kiosk, the machine clients or a signed-in browser; at most the
// native app sharing the attacker's address. Distinct values, because a client holding a stale token
// (after a password change) resends the same one forever and must not lock its own address out.
//
// Sessions live in memory and are loaded from Supabase at boot. Until that load lands a session
// credential answers 503 rather than 401, so a deploy never bounces a signed-in page to /login.
const crypto = require('crypto');
const { logged } = require('./httpfail');

// What non-local-frame's holiday worker asks the hub for: its searches, and the usage that paces them.
const STYLE_SEARCH_PATHS = new Set(['/api/bing-images', '/api/wiki-image', '/api/usage']);

const COOKIE_MAX_AGE = 60 * 60 * 24 * 3650;   // ten years: signing in is meant to be one-time

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const sha256hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// Constant-time string equality: both sides are hashed to the same length first, so neither the
// length nor the position of the first differing byte shows up in the response time.
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

function getCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

function headerToken(req) {
  const x = req.headers['x-hub-token'];
  if (x) return String(x);
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  return m ? m[1].trim() : '';
}

// A top-level page load, as opposed to a fetch, an asset or an EventSource. The kiosk's token exchange
// and the session upgrade happen only here, so a page's parallel requests do not each mint a session.
function isNavigation(req) {
  if (req.method !== 'GET') return false;
  const mode = req.headers['sec-fetch-mode'];
  if (mode) return mode === 'navigate';
  return /text\/html/.test(String(req.headers.accept || ''));
}

// A real browser, not the native app's WKWebView. WKWebView's user agent carries no `Safari/` (or
// any browser's) token; every browser's does. The app re-seeds the password-derived cookie at each
// launch and hands the cookie to the watch, whose fallback path checks the password-derived token, so
// its web view must never be upgraded.
const isBrowser = (req) => /\b(Safari|Firefox|Chrome|CriOS|FxiOS|Edg)\//.test(String(req.headers['user-agent'] || ''));

// The request URL with every `token` query parameter removed.
function stripToken(originalUrl) {
  const u = new URL(originalUrl, 'http://x');
  u.searchParams.delete('token');
  // One leading slash only: `//host/x` in a Location header is another site.
  return u.pathname.replace(/^\/{2,}/, '/') + (u.searchParams.toString() ? '?' + u.searchParams.toString() : '');
}

// Where a sign-in goes: the page on this hub that was asked for, and `/` for anything that is not a path here.
// Resolved the way a browser resolves it, so `//host`, `/\\host` and a tab or newline in it are caught as another site.
function pageAfterLogin(value) {
  const at = 'http://hub.invalid';
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 2000) return '/';
  let u;
  try { u = new URL(value, at); } catch { return '/'; }
  if (u.origin !== at || u.pathname.startsWith('//') || u.pathname === '/login') return '/';
  return u.pathname + u.search;
}

// A request a browser sent from another site's page (or from a sandboxed one, whose Origin is `null`).
// The cookie rides such a request by itself, so a cookie alone does not show the hub's own page sent it.
// A request with neither header (the native apps, a shell) is not a browser's cross-site request.
function crossSite(req) {
  if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  let host = null;
  try { host = new URL(origin).host; } catch { /* `null`, or not a URL: not the hub's page */ }
  return host !== String(req.headers.host || '');
}
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

// The address a guess is counted against: an IPv4 address as is, an IPv6 address by its /64, since one
// host is routinely handed a whole /64 and could otherwise take a fresh address for every guess.
function addressKey(ip) {
  const a = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (!a.includes(':')) return a;
  const [head, tail = ''] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = a.includes('::') && tail ? tail.split(':') : [];
  const groups = a.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}

const GUESS_WINDOW_MS = 15 * 60 * 1000;
const GUESS_MAX = 5;
// In memory, so a restart clears it, which is fine for a limit whose job is to make guessing slow. There
// is deliberately no all-addresses cap: anyone could trip it on purpose and lock out every new sign-in.
function guessLimit({ windowMs = GUESS_WINDOW_MS, max = GUESS_MAX } = {}) {
  const seen = new Map();   // address key -> Map(sha256 of the wrong value -> when last tried)
  const fresh = (key, now) => {
    const m = seen.get(key);
    if (!m) return null;
    for (const [g, t] of m) if (now - t >= windowMs) m.delete(g);
    if (!m.size) { seen.delete(key); return null; }
    return m;
  };
  const locked = (key, now = Date.now()) => { const m = fresh(key, now); return !!m && m.size >= max; };
  function fail(key, guess, now = Date.now()) {
    const m = fresh(key, now) || new Map();
    m.set(sha256hex(guess), now);
    seen.set(key, m);
    if (seen.size > 10000) for (const k of [...seen.keys()]) fresh(k, now);
  }
  return { locked, fail };
}

// A value that could be a guess at the password-derived token: anything not shaped like a session or
// the device cookie, which are checked against random secrets and never against the password.
const passwordShaped = (v) => !!v && !/^[sd]\./.test(v);

function createAuth({ password, deviceToken, styleSearchToken, signingKey, supabaseUrl, supabaseKey }) {
  if (!signingKey) throw new Error('createAuth: signingKey (HUB_SIGNING_KEY) is required');
  const SESSION_KEY = crypto.createHmac('sha256', signingKey).update('status-hub session mac').digest();
  const sessionMac = (secret) => crypto.createHmac('sha256', SESSION_KEY).update(sha256hex(secret)).digest('hex');
  const PASSWORD_TOKEN = sha256hex('status-hub:' + password);
  const DEVICE_COOKIE = deviceToken
    ? 'd.' + crypto.createHmac('sha256', deviceToken).update('status-hub device cookie').digest('hex') : '';

  const sessions = new Map();   // id -> { secret_mac, revoked_at, created_at, via, user_agent, ip }
  let ready = false;

  async function rest(path, init = {}) {
    const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`, 'Content-Type': 'application/json',
                 ...(init.headers || {}) },
    });
    if (!r.ok) throw new Error(`supabase ${init.method || 'GET'} ${path.split('?')[0]} -> ${r.status}`);
    return r;
  }

  function remember(row) {
    sessions.set(row.id, { secret_mac: row.secret_mac, revoked_at: row.revoked_at || null,
      created_at: row.created_at, via: row.via, user_agent: row.user_agent || '', ip: row.ip || '' });
  }

  // Every row, revoked ones included (a revoked id must still be recognised as revoked).
  async function load() {
    const r = await rest('hub_sessions?select=id,secret_mac,created_at,via,user_agent,ip,revoked_at');
    const rows = await r.json();
    sessions.clear();
    for (const row of rows) remember(row);
    ready = true;
    return rows.length;
  }
  // Boot load, retried with backoff until it lands.
  function start(delay = 1000) {
    load().then((n) => console.log(`[auth] ${n} sessions loaded`))
      .catch((e) => {
        console.error(`[auth] loading sessions failed, retrying in ${delay / 1000}s:`, e.message);
        setTimeout(() => start(Math.min(delay * 2, 60000)), delay);
      });
  }
  // A realtime change to hub_sessions (a revocation made in SQL). The payload is the row itself.
  function onChange(p) {
    if (p.eventType === 'DELETE') { if (p.old && p.old.id) sessions.delete(p.old.id); return; }
    if (p.new && p.new.id) remember(p.new);
  }

  const clientIp = (req) => String(req.headers['fly-client-ip'] || req.ip || '');
  const guesses = guessLimit();
  const addressOf = (req) => addressKey(clientIp(req));
  // Whether this request's address may have a password, or a password-derived token, checked now.
  const mayGuess = (req) => !guesses.locked(addressOf(req));
  // A wrong password, or a wrong password-shaped token, from this request's address.
  const failGuess = (req, value) => guesses.fail(addressOf(req), value);

  // What a credential string is: { kind, id? } or null. `pending` = a session before the boot load.
  // `open` false skips the password-derived comparison (the address is locked out).
  function classify(value, open = true) {
    if (!value) return null;
    if (value.startsWith('s.')) {
      const [, id, secret] = value.split('.');
      if (!ready) return { kind: 'pending' };
      const s = id && secret && sessions.get(id);
      if (s && s.secret_mac && !s.revoked_at && safeEqual(sessionMac(secret), s.secret_mac)) return { kind: 'session', id };
      return null;
    }
    if (DEVICE_COOKIE && value.startsWith('d.')) return safeEqual(value, DEVICE_COOKIE) ? { kind: 'device' } : null;
    if (deviceToken && safeEqual(value, deviceToken)) return { kind: 'device' };
    if (open && safeEqual(value, PASSWORD_TOKEN)) return { kind: 'password' };
    return null;
  }

  // { kind, id?, from: 'cookie' | 'header' } or null. The header wins when both are present.
  function identify(req) {
    const open = mayGuess(req);
    const h = headerToken(req);
    const fromHeader = h && classify(h, open);
    if (fromHeader) return { ...fromHeader, from: 'header' };
    const c = getCookie(req, 'hub');
    const fromCookie = c && classify(c, open);
    return fromCookie ? { ...fromCookie, from: 'cookie' } : null;
  }
  // A request that `identify` turned away: count each password-shaped value it carried as a wrong guess.
  // Returns whether its address is locked out, so the gate can answer 429 rather than 401.
  function refused(req) {
    if (!mayGuess(req)) return passwordShaped(headerToken(req)) || passwordShaped(getCookie(req, 'hub'));
    for (const v of new Set([headerToken(req), getCookie(req, 'hub')])) if (passwordShaped(v)) failGuess(req, v);
    return false;
  }
  const authed = (req) => { const w = identify(req); return !!w && w.kind !== 'pending'; };
  // A WebSocket upgrade never reaches the gate, so its handler asks here: null when it may proceed, else
  // the status to refuse it with. A wrong password-shaped token is counted exactly as the gate counts it.
  function upgradeRefusal(req) {
    const w = identify(req);
    if (w && w.kind === 'pending') return 503;
    if (w) return w.from === 'cookie' && crossSite(req) ? 403 : null;
    return refused(req) ? 429 : 401;
  }
  const isDeviceToken = (value) => !!deviceToken && !!value && safeEqual(value, deviceToken);
  // The device token in a header. Never read from the URL: a token there ends up in proxy and history logs.
  const deviceRequest = (req) => isDeviceToken(headerToken(req));

  // A GET of a STYLE_SEARCH_PATHS route carrying the style search token. Kept out of `identify`, so it is
  // never taken for a sign-in by anything else that asks who a request is.
  const styleSearchRequest = (req) => !!styleSearchToken && req.method === 'GET' && STYLE_SEARCH_PATHS.has(req.path)
    && safeEqual(headerToken(req), styleSearchToken);

  const cookie = (value) => `hub=${value}; Max-Age=${COOKIE_MAX_AGE}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const setDeviceCookie = (res) => res.setHeader('Set-Cookie', cookie(DEVICE_COOKIE));

  // A new session for this browser; resolves to the cookie value. Throws if it cannot be stored, since
  // a session held only in memory would sign the browser out at the next deploy.
  async function mint(req, via) {
    const id = crypto.randomUUID();
    const secret = crypto.randomBytes(32).toString('base64url');
    const row = { id, secret_mac: sessionMac(secret), via,
                  user_agent: String(req.headers['user-agent'] || '').slice(0, 300), ip: clientIp(req) };
    await rest('hub_sessions', { method: 'POST', body: JSON.stringify(row), headers: { Prefer: 'return=minimal' } });
    remember({ ...row, created_at: new Date().toISOString() });
    return `s.${id}.${secret}`;
  }
  async function login(req, res) {
    res.setHeader('Set-Cookie', cookie(await mint(req, 'login')));
  }
  // A browser page load signed in by the password-derived cookie: give it a session instead. A failure
  // leaves it signed in as it was.
  async function upgrade(req, res) {
    try {
      res.setHeader('Set-Cookie', cookie(await mint(req, 'upgrade')));
    } catch (e) {
      console.error('[auth] session upgrade failed:', e.message);
    }
  }

  function list(req) {
    const mine = identify(req);
    return [...sessions.entries()].map(([id, s]) => ({
      id, created_at: s.created_at, via: s.via, user_agent: s.user_agent, ip: s.ip, revoked_at: s.revoked_at,
      current: !!mine && mine.kind === 'session' && mine.id === id,
    })).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }
  // Revoke one session by id, or every live one. Resolves to the ids revoked.
  async function revoke({ id, all }) {
    const now = new Date().toISOString();
    const ids = all ? [...sessions].filter(([, s]) => !s.revoked_at).map(([k]) => k)
      : (sessions.has(id) && !sessions.get(id).revoked_at ? [id] : []);
    if (!ids.length) return [];
    await rest(`hub_sessions?id=in.(${ids.join(',')})`, { method: 'PATCH', body: JSON.stringify({ revoked_at: now }),
      headers: { Prefer: 'return=minimal' } });
    for (const k of ids) sessions.get(k).revoked_at = now;
    return ids;
  }

  return { PASSWORD_TOKEN, start, onChange, identify, refused, mayGuess, failGuess, authed, upgradeRefusal, isDeviceToken,
           deviceRequest, styleSearchRequest, setDeviceCookie, login, upgrade, list, revoke, clientIp, addressOf };
}

// The auth gate, mounted by server.js between `pub` and `gated`. A credential is any of the three above,
// in the `hub` cookie or a header. The browser sends the cookie on same-origin module/css
// fetches automatically, so the static assets on `gated` need nothing more.
// The token never stays in a URL: a page load carrying `?token=` (the Pi's kiosk, which can only be
// given a URL) is signed in with the device cookie and redirected to the same URL without it, and the
// token is never logged. Nothing else is ever signed in by `?token=`.
function createGate(auth) {
  async function hubGate(req, res, next) {
    if (auth.styleSearchRequest(req)) return next();
    const q = typeof req.query.token === 'string' ? req.query.token : '';
    const nav = isNavigation(req);
    const who = auth.identify(req);
    // A signed-in request that lands before the boot load is refused and retried by its client: an
    // occurrence of every deploy, counted rather than raised (lib/httpfail.js).
    if (who && who.kind === 'pending') {
      console.warn(`[auth] ${req.method} ${req.path} refused while sessions load`);
      return logged(res).status(503).type('text').send('starting');
    }
    if (nav && q && (who || auth.isDeviceToken(q))) {
      if (auth.isDeviceToken(q)) auth.setDeviceCookie(res);
      return res.redirect(302, stripToken(req.originalUrl));
    }
    if (who) {
      // A write carried by the cookie alone, sent from another site's page: not the hub's page asking.
      if (who.from === 'cookie' && !READS.has(req.method) && crossSite(req)) {
        console.warn(`[auth] cross-site ${req.method} ${req.path} refused (origin ${String(req.headers.origin || '-').slice(0, 100)})`);
        return logged(res).status(403).json({ error: 'cross-site request' });
      }
      if (nav && who.from === 'header' && who.kind === 'device') auth.setDeviceCookie(res);
      else if (nav && who.from === 'cookie' && who.kind === 'password' && isBrowser(req)) await auth.upgrade(req, res);
      return next();
    }
    if (auth.refused(req)) {
      console.warn(`[auth] password-shaped token refused, address locked out: ${auth.clientIp(req)}`);
      return req.path.startsWith('/api') ? res.status(429).json({ error: 'too many attempts' })
        : res.status(429).type('text').send('too many attempts');
    }
    if (req.path.startsWith('/api')) return res.status(401).json({ error: 'unauthorized' });
    // The page asked for comes back after the sign-in (`pageAfterLogin`).
    const to = nav ? pageAfterLogin(stripToken(req.originalUrl)) : '/';
    res.redirect(to === '/' ? '/login' : `/login?next=${encodeURIComponent(to)}`);
  }
  return hubGate;
}

// What the watch's fallback needs from this server, handed over while it is up: the HASH of the
// password-derived token (the watch's X-Hub-Token, handed to it by the phone app), so the
// `voice-fallback` edge function (data-layer supabase/functions) can check it when THIS server cannot
// be reached. The function limits wrong guesses itself (data-layer 00163), as the gate does here.
// Written at every boot rather than copied by hand, so a changed password reaches it at the next deploy.
// Service-role only (data-layer 00124).
async function publishFallbackConfig({ auth, supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_KEY }) {
  const row = { key: 'hub_token_sha256', value: crypto.createHash('sha256').update(auth.PASSWORD_TOKEN).digest('hex'),
                updated_at: new Date().toISOString() };
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/fallback_config?on_conflict=key`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json',
                 Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify(row),
    });
    if (!r.ok) throw new Error(`-> ${r.status}`);
  } catch (e) { console.error('[fallback-config] could not publish:', e.message); }
}

module.exports = { createAuth, createGate, publishFallbackConfig, addressKey, isNavigation, isBrowser, stripToken, crossSite, pageAfterLogin,
                   safeEqual, getCookie, headerToken };
