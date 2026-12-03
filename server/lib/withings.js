'use strict';
// The Withings scale (docs/HEALTH.md § Withings scale). Withings' cloud tells the hub a weigh-in
// happened (routes/withings.js, the notify webhook); this module holds the OAuth client, the measure
// read, and the rule that turns Withings measure groups into weight_log rows.
const crypto = require('crypto');
const { etStringAt } = require('./dates');

const API = 'https://wbsapi.withings.net';
const AUTHORIZE = 'https://account.withings.com/oauth2_user/authorize2';
const KG_TO_LB = 2.20462262185;

// attrib 1 is Withings' "ambiguous": the scale could not tell whose weight it was (a guest, or a
// reading far from his last). It is never stored as his; the caller reports it instead, so one that was
// really his is seen rather than lost.
const AMBIGUOUS = 1;

/**
 * Withings measure groups -> weight_log rows. Only real measurements (category 1, not goals) that
 * carry a weight (type 1, kg as value * 10^unit) and are attributed to him. `date` and `logged_at` are
 * the local wall clock of the moment he stepped on, like every other naive timestamp in weight_log.
 */
function weightRows(groups) {
  const rows = [], ambiguous = [];
  for (const g of groups || []) {
    if (g.category !== 1) continue;
    const m = (g.measures || []).find((x) => x.type === 1);
    if (!m) continue;
    const lbs = Math.round(m.value * Math.pow(10, m.unit) * KG_TO_LB * 10) / 10;
    const at = etStringAt(new Date(g.date * 1000));
    const row = { date: at.slice(0, 10), weight_lbs: lbs, logged_at: at, source: 'withings', external_id: String(g.grpid) };
    (g.attrib === AMBIGUOUS ? ambiguous : rows).push(row);
  }
  return { rows, ambiguous };
}

// The OAuth `state`: a timestamp signed with the client secret, so the callback only accepts an
// authorization this hub started in the last half hour.
function signState(secret, now = Date.now()) {
  const ts = String(now);
  return `${ts}.${crypto.createHmac('sha256', secret).update(ts).digest('hex').slice(0, 32)}`;
}
function checkState(secret, state, now = Date.now()) {
  const [ts, mac] = String(state || '').split('.');
  if (!ts || !mac) return false;
  const want = crypto.createHmac('sha256', secret).update(ts).digest('hex').slice(0, 32);
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return false;
  return now - Number(ts) < 30 * 60e3 && now >= Number(ts);
}

/**
 * The API client. `store` reads and writes the one withings_auth row. Withings rotates the refresh
 * token on every refresh and the old one stops working, so refreshes are serialised here (the hub is a
 * single Fly machine) and the new pair is written before anything uses it.
 */
function createWithings({ clientId, clientSecret, redirectUri, store, fetchImpl = fetch }) {
  async function call(path, params, token) {
    const r = await fetchImpl(`${API}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(15e3),
    });
    if (!r.ok) throw new Error(`withings ${path} ${params.action}: HTTP ${r.status}`);
    const j = await r.json();
    return j;
  }
  // Withings answers HTTP 200 with its own status in the body; 0 is success.
  const ok = (j, what) => {
    if (j.status !== 0) { const e = new Error(`withings ${what}: status ${j.status} ${j.error || ''}`.trim()); e.status = j.status; throw e; }
    return j.body || {};
  };

  async function saveTokens(b) {
    const row = { id: 1, userid: String(b.userid), access_token: b.access_token, refresh_token: b.refresh_token,
      expires_at: new Date(Date.now() + (Number(b.expires_in) || 10800) * 1000).toISOString(), scope: b.scope || null,
      updated_at: new Date().toISOString() };
    await store.write(row);
    return row;
  }

  let refreshing = null;
  async function refresh(auth) {
    if (!refreshing) {
      refreshing = (async () => {
        const b = ok(await call('/v2/oauth2', { action: 'requesttoken', grant_type: 'refresh_token', client_id: clientId,
          client_secret: clientSecret, refresh_token: auth.refresh_token }), 'refresh');
        return saveTokens(b);
      })().finally(() => { refreshing = null; });
    }
    return refreshing;
  }
  async function token(force = false) {
    if (refreshing) return (await refreshing).access_token;
    const auth = await store.read();
    if (!auth) throw new Error('withings is not connected (no withings_auth row)');
    if (force || Date.parse(auth.expires_at) - Date.now() < 5 * 60e3) return (await refresh(auth)).access_token;
    return auth.access_token;
  }
  // An authorised call; a 401 (token revoked or expired early) refreshes once and retries.
  async function authed(path, params, what) {
    let j = await call(path, params, await token());
    if (j.status === 401) j = await call(path, params, await token(true));
    return ok(j, what);
  }

  return {
    authorizeUrl: () => `${AUTHORIZE}?${new URLSearchParams({ response_type: 'code', client_id: clientId,
      scope: 'user.metrics', redirect_uri: redirectUri, state: signState(clientSecret) })}`,
    checkState: (s) => checkState(clientSecret, s),
    async exchange(code) {
      return saveTokens(ok(await call('/v2/oauth2', { action: 'requesttoken', grant_type: 'authorization_code', client_id: clientId,
        client_secret: clientSecret, code, redirect_uri: redirectUri }), 'requesttoken'));
    },
    // Every weight measure group changed since `lastupdate` (epoch seconds), all pages.
    async measures(lastupdate) {
      const groups = []; let offset; let updatetime = null;
      for (let page = 0; page < 20; page++) {
        const b = await authed('/measure', { action: 'getmeas', meastype: '1', category: '1', lastupdate: String(lastupdate),
          ...(offset ? { offset: String(offset) } : {}) }, 'getmeas');
        groups.push(...(b.measuregrps || []));
        updatetime = b.updatetime ?? updatetime;
        if (!b.more) break;
        offset = b.offset;
      }
      return { groups, updatetime };
    },
    subscriptions: async () => (await authed('/notify', { action: 'list', appli: '1' }, 'notify list')).profiles || [],
    subscribe: (url) => authed('/notify', { action: 'subscribe', callbackurl: url, appli: '1', comment: 'status-hub' }, 'notify subscribe'),
  };
}

module.exports = { weightRows, signState, checkState, createWithings, KG_TO_LB };
