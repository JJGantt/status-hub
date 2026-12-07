'use strict';
// lib/framereports.js: a screenshot report from an admin phone becomes exactly one session in the
// non-local-frame repo, its outcome is written back on the row, and every failure is reported.
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createFrameReports, prompt, restDb } = require('../lib/framereports');

const NOW = Date.parse('2026-12-07T15:00:00Z');
const IMG = 'frame-report-0f0f0f0f-1111-2222-3333-444455556666.png';
const HUB = 'https://hub.example';

// The rows the module reads and writes, and every console.error it makes (the hub's report).
function world({ reports = [], repos = [{ path: '/home/x/repos/non-local-frame', name: 'non-local-frame' }], open } = {}) {
  const rows = reports.map((r) => ({ claimed_at: null, session: null, error: null, ...r }));
  const opened = [];
  const selects = [];
  const db = {
    async select(path) {
      selects.push(path);
      if (path.startsWith('repos?')) return repos;
      if (path.startsWith('frame_admin_reports?')) {
        const since = decodeURIComponent(/created_at=gte\.([^&]+)/.exec(path)[1]);
        assert.match(path, /claimed_at=is\.null/);
        return rows.filter((r) => r.claimed_at == null && Date.parse(r.created_at) >= Date.parse(since));
      }
      throw new Error(`unexpected read ${path}`);
    },
    async claim(id, iso) {
      const r = rows.find((x) => x.id === id && x.claimed_at == null);
      if (!r) return null;
      r.claimed_at = iso;
      return { ...r };
    },
    async patch(id, body) { Object.assign(rows.find((x) => x.id === id), body); },
  };
  const openSession = async (payload, machine) => {
    opened.push({ payload, machine });
    return open ? open(payload, machine) : { ok: true, id: 'cmd-1', machine: 'pi', state: 'done' };
  };
  const fr = createFrameReports({ db, openSession, hubBase: HUB, now: () => NOW });
  return { rows, opened, selects, fr, db };
}

let errors = [];
const realError = console.error;
function captureErrors() { errors = []; console.error = (...a) => { errors.push(a.join(' ')); }; }
afterEach(() => { console.error = realError; });

const report = (over = {}) => ({
  id: 'r1', frame: 'phone-jared', image: IMG, created_at: new Date(NOW - 5000).toISOString(),
  state: { frame: 'phone-jared', orientation: 'portrait', guid: 'g1', page: 'photo' }, ...over,
});

describe('frame admin reports', () => {
  test('a report starts one session in non-local-frame, on the Pi, labelled, and records it', async () => {
    captureErrors();
    const w = world({ reports: [report()] });
    assert.deepEqual(await w.fr.inserted(w.rows[0]), { session: 'cmd-1' });
    assert.equal(w.opened.length, 1);
    const { payload, machine } = w.opened[0];
    assert.equal(machine, 'pi');
    assert.equal(payload.path, '/home/x/repos/non-local-frame');
    assert.equal(payload.name, 'non-local-frame');
    assert.equal(payload.label, 'Frame issue report');
    assert.match(w.selects[0], /^repos\?name=eq\.non-local-frame&/);
    assert.equal(payload.prompt, prompt({ ...w.rows[0] }, HUB));
    assert.equal(w.rows[0].session, 'cmd-1');
    assert.equal(w.rows[0].error, null);
    assert.equal(w.rows[0].claimed_at, new Date(NOW).toISOString());
    assert.deepEqual(errors, []);
  });

  test('the prompt names the phone, shows the picture, gives its bucket name and state, and says to pin and wait', () => {
    const p = prompt(report(), HUB);
    assert.match(p, /admin phone/);
    assert.match(p, /frame user phone-jared/);
    assert.ok(p.includes(`![Phone screenshot](${HUB}/img/${IMG})`));
    assert.ok(p.includes(`\`${IMG}\` in the Supabase storage bucket \`shared-images\``));
    assert.ok(p.includes(JSON.stringify(report().state)));
    assert.match(p, /pin_session and your own \$HUB_SESSION_ID/);
    assert.match(p, /wait\. He will follow up/);
  });

  test('the claim wins once: a second delivery of the same row starts nothing', async () => {
    captureErrors();
    const w = world({ reports: [report()] });
    const [a, b] = await Promise.all([w.fr.inserted(w.rows[0]), w.fr.inserted(w.rows[0])]);
    assert.equal(w.opened.length, 1);
    assert.deepEqual([a, b].filter((x) => x.skipped), [{ skipped: 'claimed elsewhere' }]);
    assert.deepEqual(await w.fr.inserted(w.rows[0]), { skipped: 'claimed elsewhere' });
    assert.equal(w.opened.length, 1);
    assert.deepEqual(errors, []);
  });

  test('no machine taking the session is recorded on the row and reported', async () => {
    captureErrors();
    const w = world({ reports: [report()], open: () => ({ ok: false, why: 'every machine is asleep', saved: 'dl1' }) });
    const r = await w.fr.inserted(w.rows[0]);
    assert.match(r.error, /every machine is asleep/);
    assert.equal(w.rows[0].session, null);
    assert.match(w.rows[0].error, /no machine took the session: every machine is asleep/);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /\[frame-report\] report r1 from phone-jared: no machine took the session/);
  });

  test('a thrown start, a missing repo, and a failed claim are each reported', async () => {
    captureErrors();
    const w1 = world({ reports: [report()], open: () => { throw new Error('boom'); } });
    await w1.fr.inserted(w1.rows[0]);
    assert.match(w1.rows[0].error, /starting the session failed: boom/);
    const w2 = world({ reports: [report()], repos: [] });
    await w2.fr.inserted(w2.rows[0]);
    assert.match(w2.rows[0].error, /no machine has published a checkout of non-local-frame/);
    assert.equal(w2.opened.length, 0);
    const w3 = world({ reports: [report()] });
    w3.db.claim = async () => { throw new Error('supabase PATCH frame_admin_reports -> 503'); };
    assert.deepEqual(await w3.fr.inserted(w3.rows[0]), { error: 'claim failed' });
    assert.equal(w3.opened.length, 0);
    assert.equal(errors.length, 3);
  });

  test('the backstop handles unclaimed reports from the last day, and reports each as a miss', async () => {
    captureErrors();
    const w = world({ reports: [
      report({ id: 'missed' }),
      report({ id: 'done', claimed_at: new Date(NOW - 4000).toISOString(), session: 'cmd-0' }),
      report({ id: 'old', created_at: new Date(NOW - 25 * 3600 * 1000).toISOString() }),
    ] });
    const out = await w.fr.sweep();
    assert.deepEqual(out, [{ session: 'cmd-1' }]);
    assert.equal(w.opened.length, 1);
    assert.equal(w.rows.find((r) => r.id === 'missed').session, 'cmd-1');
    assert.equal(w.rows.find((r) => r.id === 'old').claimed_at, null);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /report missed .* never delivered by realtime/);
    // A second subscribe finds nothing left.
    assert.deepEqual(await w.fr.sweep(), []);
    assert.equal(w.opened.length, 1);
  });

  test('a backstop that cannot read is reported', async () => {
    captureErrors();
    const w = world();
    w.db.select = async () => { throw new Error('supabase -> 500'); };
    assert.deepEqual(await w.fr.sweep(), []);
    assert.match(errors[0], /backstop read failed/);
  });
});

describe('restDb claim', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  test('PATCHes only an unclaimed row, asks for it back, and wins only when a row comes back', async () => {
    const calls = [];
    let answer = [{ id: 'r1', claimed_at: 'x' }];
    global.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => answer }; };
    const db = restDb({ SUPABASE_URL: 'https://sb', SUPABASE_KEY: 'k', sb: null, sbWrite: null });
    assert.deepEqual(await db.claim('r1', '2026-12-07T15:00:00.000Z'), { id: 'r1', claimed_at: 'x' });
    assert.equal(calls[0].url, 'https://sb/rest/v1/frame_admin_reports?id=eq.r1&claimed_at=is.null');
    assert.equal(calls[0].init.method, 'PATCH');
    assert.equal(calls[0].init.headers.Prefer, 'return=representation');
    assert.deepEqual(JSON.parse(calls[0].init.body), { claimed_at: '2026-12-07T15:00:00.000Z' });
    answer = [];
    assert.equal(await db.claim('r1', 'y'), null);
    global.fetch = async () => ({ ok: false, status: 503 });
    await assert.rejects(db.claim('r1', 'z'), /503/);
  });
});
