'use strict';
// lib/ci.js: a failed CI run goes back to the session that pushed it. A wrong answer here either
// interrupts a session about nothing, or lets a red test sit unseen for a day — which is what this
// exists to stop.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createCi, verifySignature, MISSING_AFTER_MS, QUIET_MS, CAP_MS } = require('../lib/ci');

const SHA = 'a'.repeat(40);
const T0 = Date.parse('2026-11-03T20:00:00Z');

// An in-memory stand-in for the tables the module touches, read through the same PostgREST paths it
// builds: each filter (eq, neq, gt, lt, in, is, like, and not.) is applied to the rows, then order and limit.
function query(rows, path) {
  const q = new URLSearchParams(path.slice(path.indexOf('?') + 1));
  const cmp = (a, b) => {
    const x = Date.parse(a), y = Date.parse(b);
    return Number.isNaN(x) || Number.isNaN(y) ? String(a).localeCompare(String(b)) : x - y;
  };
  let out = rows.slice(), order = null, limit = null;
  for (const [k, v] of q) {
    if (k === 'select') continue;
    if (k === 'order') { order = v; continue; }
    if (k === 'limit') { limit = Number(v); continue; }
    const neg = v.startsWith('not.'), expr = neg ? v.slice(4) : v;
    const op = expr.slice(0, expr.indexOf('.')), val = expr.slice(expr.indexOf('.') + 1);
    const hit = (row) => {
      const f = row[k];
      switch (op) {
        case 'eq': return String(f) === val;
        case 'neq': return String(f) !== val;
        case 'gt': return f != null && cmp(f, val) > 0;
        case 'lt': return f != null && cmp(f, val) < 0;
        case 'in': return val.slice(1, -1).split(',').includes(String(f));
        case 'is': return val === 'null' ? f == null : String(f) === val;
        case 'like': return f != null && new RegExp(`^${val.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(String(f));
        default: throw new Error(`unexpected filter ${k}=${v}`);
      }
    };
    out = out.filter((row) => (neg ? !hit(row) : hit(row)));
  }
  if (order) {
    const [col, dir] = order.split('.');
    out.sort((a, b) => (dir === 'desc' ? -1 : 1) * cmp(a[col], b[col]));
  }
  return limit == null ? out : out.slice(0, limit);
}

function fixture({ pushes = [], sessions = [], followUp = { status: 200, body: { id: 'cmd' } }, fix = { ok: true, id: 'new-1' },
                   github, runs: seedRuns = [], dispatches = [], history = null, dispatchError = null, debounced } = {}) {
  const runs = new Map(seedRuns.map((r) => [r.run_id, r]));
  const calls = { followUps: [], fixes: [], reports: [], dispatches: [], compares: [] };
  let clock = T0;
  const timers = [];
  const db = {
    async upsert(table, row) {
      if (table === 'ci_runs') runs.set(row.run_id, { ...(runs.get(row.run_id) || {}), ...row });
      else if (table === 'ci_pushes') pushes.push(row);
      else if (table === 'ci_dispatches') dispatches.push(row);
      else throw new Error(`unexpected upsert ${table}`);
    },
    async select(path) {
      const table = path.slice(0, path.indexOf('?'));
      const rows = { ci_pushes: pushes, desk_sessions: sessions, ci_runs: [...runs.values()], ci_dispatches: dispatches }[table];
      if (!rows) throw new Error(`unexpected select ${path}`);
      return query(rows, path);
    },
    async patch(path, body) {
      const id = Number(path.match(/run_id=eq\.(\d+)/)[1]);
      runs.set(id, { ...runs.get(id), ...body });
    },
  };
  // `history` is the default branch, oldest first: [{sha, message, files}]. compare(base, head) answers
  // with the commits after base up to head and every file they touched, as GitHub's compare does.
  const compare = history && (async (repo, base, head) => {
    calls.compares.push([base, head]);
    const i = history.findIndex((c) => c.sha === base), j = history.findIndex((c) => c.sha === head);
    if (i < 0 || j < 0) throw new Error(`GitHub compare ${base}...${head} -> 404`);
    const commits = history.slice(i + 1, j + 1);
    return { commits: commits.map(({ sha, message }) => ({ sha, message })), files: [...new Set(commits.flatMap((c) => c.files))] };
  });
  const ci = createCi({
    db,
    followUp: async (row, text) => { calls.followUps.push({ row, text }); return followUp; },
    startFix: async (name, prompt, label) => { calls.fixes.push({ name, prompt, label }); return fix; },
    report: (msg) => calls.reports.push(msg),
    now: () => clock,
    lookup: github ? async (repo, id) => { calls.lookups = (calls.lookups || 0) + 1; return github(repo, id); } : undefined,
    compare,
    dispatch: async (repo, workflow, ref) => { calls.dispatches.push({ repo, workflow, ref, at: clock }); if (dispatchError) throw new Error(dispatchError); },
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    ...(debounced ? { debounced } : {}),
  });
  // tick: move the fake clock forward, firing each timer that comes due on the way, in order.
  async function tick(ms) {
    const until = clock + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > until) break;
      const t = timers.shift();
      clock = t.at;
      await t.fn();
    }
    clock = until;
  }
  return { ci, runs, calls, pushes, dispatches, timers, tick, advance: (ms) => { clock += ms; }, now: () => clock };
}

const run = (action, over = {}) => ({
  action,
  repository: { full_name: 'JJGantt/data-layer', default_branch: 'main' },
  workflow_run: { id: 41740664091, run_attempt: 1, name: 'test', head_sha: SHA, head_branch: 'main', event: 'push',
                  html_url: 'https://github.com/JJGantt/data-layer/actions/runs/41740664091', conclusion: null, ...over },
});
const completed = (conclusion, over) => run('completed', { conclusion, ...over });

describe('a failed run on a push to the default branch', () => {
  test('goes to the session that pushed it, as a follow-up naming the run', async () => {
    const f = fixture({ pushes: [{ repo: 'JJGantt/data-layer', sha: SHA, claude_session_id: 'conv-1' }],
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }] });
    const r = await f.ci.onWorkflowRun(completed('failure'));
    assert.equal(r.body.routed, 'session:conv-1');
    assert.equal(f.calls.followUps.length, 1);
    assert.equal(f.calls.followUps[0].row.id, 'mac-1');
    assert.match(f.calls.followUps[0].text, /gh run view 41740664091 -R JJGantt\/data-layer --log-failed/);
    assert.match(f.calls.followUps[0].text, /aaaaaaa/);
    assert.equal(f.calls.fixes.length, 0);
    assert.equal(f.runs.get(41740664091).routed, 'session:conv-1');
  });

  test('reaches a parked session too, since a follow-up resumes it', async () => {
    const f = fixture({ pushes: [{ repo: 'JJGantt/data-layer', sha: SHA, claude_session_id: 'conv-1' }],
                        sessions: [{ id: 'pi-1', claude_session_id: 'conv-1', status: 'evicted' }] });
    assert.equal((await f.ci.onWorkflowRun(completed('failure'))).body.routed, 'session:conv-1');
  });

  test('timed_out and startup_failure count as failures', async () => {
    for (const c of ['timed_out', 'startup_failure']) {
      const f = fixture();
      assert.equal((await f.ci.onWorkflowRun(completed(c))).body.routed, 'new:new-1');
    }
  });

  test('with no session recorded, a new session is started in the repo', async () => {
    const f = fixture();
    const r = await f.ci.onWorkflowRun(completed('failure'));
    assert.equal(r.body.routed, 'new:new-1');
    assert.equal(f.calls.fixes[0].name, 'data-layer');
    assert.match(f.calls.fixes[0].prompt, /not running/);
    assert.match(f.calls.fixes[0].prompt, /git show aaaaaaa/);
  });

  test('a session that has ended gets a new session instead', async () => {
    const f = fixture({ pushes: [{ repo: 'JJGantt/data-layer', sha: SHA, claude_session_id: 'conv-1' }],
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'ended' }] });
    assert.equal((await f.ci.onWorkflowRun(completed('failure'))).body.routed, 'new:new-1');
    assert.equal(f.calls.followUps.length, 0);
  });

  test('a follow-up that could not be delivered and was not saved falls back to a new session', async () => {
    const f = fixture({ pushes: [{ repo: 'JJGantt/data-layer', sha: SHA, claude_session_id: 'conv-1' }],
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }],
                        followUp: { status: 409, body: { error: 'that session is still opening' } } });
    assert.equal((await f.ci.onWorkflowRun(completed('failure'))).body.routed, 'new:new-1');
  });

  test('a follow-up saved for an asleep machine is left to arrive, not duplicated', async () => {
    const f = fixture({ pushes: [{ repo: 'JJGantt/data-layer', sha: SHA, claude_session_id: 'conv-1' }],
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }],
                        followUp: { status: 409, body: { error: 'the Mac is not responding', saved: 'dl-1' } } });
    assert.equal((await f.ci.onWorkflowRun(completed('failure'))).body.routed, 'saved:conv-1');
    assert.equal(f.calls.fixes.length, 0);
  });

  test('when no session can be started at all, it is reported to the responder', async () => {
    const f = fixture({ fix: { ok: false, error: 'neither the Pi nor the Mac is responding' } });
    const r = await f.ci.onWorkflowRun(completed('failure'));
    assert.match(r.body.routed, /^unrouted:/);
    assert.equal(f.calls.reports.length, 1);
    assert.match(f.calls.reports[0], /could not be sent to any session/);
  });
});

describe('runs that need nobody', () => {
  test('a success, a cancel, a skip or a neutral run sends nothing', async () => {
    for (const c of ['success', 'cancelled', 'skipped', 'neutral']) {
      const f = fixture();
      const r = await f.ci.onWorkflowRun(completed(c));
      assert.equal(r.body.routed, null);
      assert.equal(f.calls.followUps.length + f.calls.fixes.length + f.calls.reports.length, 0);
      assert.equal(f.runs.get(41740664091).conclusion, c);
    }
  });

  test('a failure on a pull request or another branch is recorded and not routed', async () => {
    for (const over of [{ event: 'pull_request' }, { head_branch: 'experiment' }]) {
      const f = fixture();
      const r = await f.ci.onWorkflowRun(completed('failure', over));
      assert.match(r.body.routed, /^skipped:/);
      assert.equal(f.calls.fixes.length, 0);
    }
  });
});

describe('a run that never completes', () => {
  test('is reported once, at the first webhook after two hours', async () => {
    const f = fixture();
    await f.ci.onWorkflowRun(run('requested'));
    f.advance(MISSING_AFTER_MS - 60e3);
    await f.ci.onWorkflowRun(run('requested', { id: 2 }));
    assert.equal(f.calls.reports.length, 0);
    f.advance(120e3);
    await f.ci.onWorkflowRun(run('requested', { id: 3 }));
    assert.equal(f.calls.reports.length, 1);
    assert.match(f.calls.reports[0], /requested and never completed/);
    await f.ci.onWorkflowRun(run('requested', { id: 4 }));
    assert.equal(f.calls.reports.length, 1);
  });

  test('a completed run is never reported missing, and a re-run starts its clock again', async () => {
    const f = fixture();
    await f.ci.onWorkflowRun(run('requested'));
    await f.ci.onWorkflowRun(completed('success'));
    f.advance(MISSING_AFTER_MS * 2);
    await f.ci.onWorkflowRun(run('requested', { id: 9 }));
    assert.equal(f.calls.reports.length, 0);
    await f.ci.onWorkflowRun(run('in_progress', { run_attempt: 2 }));
    assert.equal(f.runs.get(41740664091).completed_at, null);
    assert.equal(f.runs.get(41740664091).attempt, 2);
  });

  test('a start delivered after its own completion does not erase the result', async () => {
    const f = fixture();
    await f.ci.onWorkflowRun(completed('success'));
    await f.ci.onWorkflowRun(run('requested'));
    await f.ci.onWorkflowRun(run('in_progress'));
    assert.equal(f.runs.get(41740664091).conclusion, 'success');
    f.advance(MISSING_AFTER_MS * 2);
    await f.ci.onWorkflowRun(run('requested', { id: 9 }));
    assert.equal(f.calls.reports.length, 0);
  });

  test('in_progress after requested keeps the original start time', async () => {
    const f = fixture();
    await f.ci.onWorkflowRun(run('requested'));
    const t = f.runs.get(41740664091).requested_at;
    f.advance(60e3);
    await f.ci.onWorkflowRun(run('in_progress'));
    assert.equal(f.runs.get(41740664091).requested_at, t);
  });
});

describe('recording a push', () => {
  test('stores the conversation against the repo and commit', async () => {
    const f = fixture();
    const r = await f.ci.recordPush({ repo: 'JJGantt/data-layer', sha: SHA.toUpperCase(), branch: 'main',
                                      claude_session_id: 'conv-1', hub_session_id: 'mac-1', machine: 'mac' });
    assert.equal(r.status, 200);
    assert.equal(f.pushes[0].sha, SHA);
    assert.equal(f.pushes[0].claude_session_id, 'conv-1');
  });

  test('a push by hand records no session', async () => {
    const f = fixture();
    await f.ci.recordPush({ repo: 'JJGantt/data-layer', sha: SHA, claude_session_id: '' });
    assert.equal(f.pushes[0].claude_session_id, null);
  });

  test('refuses a repo that is not owner/name or a sha that is not a full commit id', async () => {
    const f = fixture();
    for (const b of [{ repo: 'data-layer', sha: SHA }, { repo: 'JJGantt/data-layer', sha: 'abc123' },
                     { repo: 'JJGantt/data-layer&x=1', sha: SHA }, {}]) {
      assert.equal((await f.ci.recordPush(b)).status, 400);
    }
    assert.equal(f.pushes.length, 0);
  });
});

describe('the webhook signature', () => {
  const secret = 's3cret';
  const body = Buffer.from('{"action":"completed"}');
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  test('the HMAC of the raw body is accepted', () => assert.equal(verifySignature(secret, body, sig), true));
  test('a wrong secret, an altered body, a missing header or no secret configured is refused', () => {
    assert.equal(verifySignature('other', body, sig), false);
    assert.equal(verifySignature(secret, Buffer.from('{"action":"requested"}'), sig), false);
    assert.equal(verifySignature(secret, body, undefined), false);
    assert.equal(verifySignature('', body, sig), false);
    assert.equal(verifySignature(secret, body, sig.slice(0, -1)), false);
  });
});

describe('a completion whose webhook never arrived', () => {
  const asGithub = (conclusion, status = 'completed') => async () => ({
    ...run('completed', { conclusion }).workflow_run, status, default_branch: 'main' });

  test('is recovered from GitHub when the hub starts, and a failure is routed', async () => {
    const f = fixture({ github: asGithub('failure') });
    await f.ci.onWorkflowRun(run('requested'));
    f.advance(60e3);
    assert.equal(await f.ci.reconcile(), 1);
    assert.equal(f.runs.get(41740664091).conclusion, 'failure');
    assert.equal(f.calls.fixes.length, 1);
    assert.equal(f.calls.reports.length, 0);
  });

  test('a run GitHub still has in progress is left open', async () => {
    const f = fixture({ github: asGithub(null, 'in_progress') });
    await f.ci.onWorkflowRun(run('requested'));
    f.advance(60e3);
    assert.equal(await f.ci.reconcile(), 0);
    assert.equal(f.runs.get(41740664091).completed_at, null);
  });

  test('found by the two-hour check, it is routed and still reported as a lost delivery', async () => {
    const f = fixture({ github: asGithub('failure') });
    await f.ci.onWorkflowRun(run('requested'));
    f.advance(MISSING_AFTER_MS + 60e3);
    await f.ci.onWorkflowRun(run('requested', { id: 7 }));
    assert.equal(f.calls.fixes.length, 1);
    assert.equal(f.calls.reports.length, 1);
    assert.match(f.calls.reports[0], /webhook never arrived; recovered from GitHub/);
  });

  test('a lookup that fails leaves the run to be reported missing', async () => {
    const f = fixture({ github: async () => { throw new Error('GitHub down'); } });
    await f.ci.onWorkflowRun(run('requested'));
    f.advance(MISSING_AFTER_MS + 60e3);
    await f.ci.onWorkflowRun(run('requested', { id: 7 }));
    assert.match(f.calls.reports[0], /requested and never completed/);
  });
});

// ---- Debounced runs: the hub starts one run once pushes to the default branch pause ----

const NLF = 'JJGantt/non-local-frame';
const MIN = 60e3;
const sha = (c) => c.repeat(40);
const push = (f, s, over = {}) => f.ci.recordPush({ repo: NLF, sha: s, branch: 'main', claude_session_id: 'conv-1', ...over });
// A run that passed at `s`, the last thing tested.
const passed = (s, at = T0 - 30 * MIN) => ({ run_id: 1, attempt: 1, repo: NLF, workflow: 'tests', sha: s, branch: 'main', event: 'push',
  conclusion: 'success', requested_at: new Date(at).toISOString(), completed_at: new Date(at + 5 * MIN).toISOString() });

describe('a debounced repo is run once pushes pause', () => {
  test('one run of the newest commit, ten minutes after the last of several pushes', async () => {
    const f = fixture();
    await push(f, sha('1'));
    await f.tick(4 * MIN); await push(f, sha('2'));
    await f.tick(4 * MIN); await push(f, sha('3'));
    await f.tick(QUIET_MS - 1);
    assert.equal(f.calls.dispatches.length, 0);
    await f.tick(1);
    assert.deepEqual(f.calls.dispatches.map(({ repo, workflow, ref }) => ({ repo, workflow, ref })),
                     [{ repo: NLF, workflow: 'tests.yml', ref: 'main' }]);
    assert.equal(f.calls.dispatches[0].at, T0 + 8 * MIN + QUIET_MS);
    assert.deepEqual(f.dispatches.map((d) => [d.sha, d.outcome]), [[sha('3'), 'dispatched']]);
    assert.equal(f.timers.length, 0);
  });

  test('pushes that never pause are run once the oldest untested one is an hour old, and the next window starts fresh', async () => {
    const f = fixture();
    for (let i = 0; i < 20; i++) {
      await push(f, sha((i % 9 + 1).toString()).slice(0, 39) + String(i % 10));
      await f.tick(5 * MIN);
      if (f.calls.dispatches.length) break;
    }
    assert.equal(f.calls.dispatches.length, 1);
    assert.equal(f.calls.dispatches[0].at, T0 + CAP_MS);
    await push(f, sha('e'));
    await f.tick(QUIET_MS);
    assert.equal(f.calls.dispatches.length, 2);
  });

  test('a push to another branch, or to a repo that is not debounced, arms nothing', async () => {
    const f = fixture();
    await push(f, sha('1'), { branch: 'experiment' });
    await f.ci.recordPush({ repo: 'JJGantt/data-layer', sha: sha('2'), branch: 'main' });
    assert.equal(f.timers.length, 0);
    await f.tick(2 * CAP_MS);
    assert.equal(f.calls.dispatches.length, 0);
  });

  test('a range that changed only docs, hardware or markdown is recorded and not run', async () => {
    const history = [{ sha: sha('0'), files: [] }, { sha: sha('1'), files: ['docs/plan.html', 'hardware/frame.scad'] },
                     { sha: sha('2'), files: ['README.md', 'frame/NOTES.md'] }];
    const f = fixture({ runs: [passed(sha('0'))], history });
    await push(f, sha('1')); await push(f, sha('2'));
    await f.tick(QUIET_MS);
    assert.equal(f.calls.dispatches.length, 0);
    assert.match(f.dispatches[0].outcome, /^skipped:only docs/);
  });

  test('a range with any other file in it is run', async () => {
    const history = [{ sha: sha('0'), files: [] }, { sha: sha('1'), files: ['docs/plan.html'] }, { sha: sha('2'), files: ['frame/app.py'] }];
    const f = fixture({ runs: [passed(sha('0'))], history });
    await push(f, sha('1')); await push(f, sha('2'));
    await f.tick(QUIET_MS);
    assert.equal(f.calls.dispatches.length, 1);
    assert.deepEqual(f.calls.compares, [[sha('0'), sha('2')]]);
  });

  test('a comparison that fails runs the tests anyway, and is logged as an error', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const f = fixture({ runs: [passed(sha('9'))], history: [{ sha: sha('0'), files: [] }] });
    await push(f, sha('1'));
    await f.tick(QUIET_MS);
    assert.equal(f.calls.dispatches.length, 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /comparing .* failed; dispatching anyway/);
  });

  test('a dispatch GitHub refuses is logged as an error and leaves the pushes untested for the next start', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const f = fixture({ dispatchError: 'GitHub repos/x/dispatches -> 403' });
    await push(f, sha('1'));
    await f.tick(QUIET_MS);
    assert.match(f.dispatches[0].outcome, /^failed:GitHub .* 403/);
    assert.match(String(errors.mock.calls[0].arguments[0]), /dispatching tests\.yml on JJGantt\/non-local-frame failed/);
    assert.equal(await f.ci.rearm(), 1);
    assert.equal(f.timers.length, 1);
  });
});

describe('the debounce timers after a restart', () => {
  test('untested pushes are re-armed, due when they would have been', async () => {
    const at = (m) => new Date(T0 + m * MIN).toISOString();
    const f = fixture({
      pushes: [{ repo: NLF, sha: sha('1'), branch: 'main', pushed_at: at(-40) }, { repo: NLF, sha: sha('2'), branch: 'main', pushed_at: at(-8) },
               { repo: NLF, sha: sha('3'), branch: 'main', pushed_at: at(-5) }, { repo: NLF, sha: sha('4'), branch: 'experiment', pushed_at: at(-1) }],
      dispatches: [{ repo: NLF, sha: sha('1'), at: at(-30), outcome: 'dispatched' }],
    });
    assert.equal(await f.ci.rearm(), 1);
    await f.tick(5 * MIN - 1);
    assert.equal(f.calls.dispatches.length, 0);
    await f.tick(1);
    assert.equal(f.calls.dispatches.length, 1);
    assert.equal(f.dispatches.at(-1).sha, sha('3'));
  });

  test('a run GitHub started after the last dispatch also counts as covering the pushes before it', async () => {
    const at = (m) => new Date(T0 + m * MIN).toISOString();
    const f = fixture({ pushes: [{ repo: NLF, sha: sha('1'), branch: 'main', pushed_at: at(-20) }], runs: [passed(sha('1'), T0 - 10 * MIN)] });
    assert.equal(await f.ci.rearm(), 0);
    assert.equal(f.timers.length, 0);
  });

  test('pushes waiting longer than the cap are run straight away', async () => {
    const f = fixture({ pushes: [{ repo: NLF, sha: sha('1'), branch: 'main', pushed_at: new Date(T0 - 2 * CAP_MS).toISOString() }] });
    await f.ci.rearm();
    await f.tick(0);
    assert.equal(f.calls.dispatches.length, 1);
  });
});

describe('a failed debounced run goes to every session that pushed since the last pass', () => {
  // The default branch since the last pass at 0: conv-1 pushed 1, conv-2 pushed 2 and 3 in one push, conv-1 pushed 4.
  const history = [{ sha: sha('0'), files: [] },
                   { sha: sha('1'), message: 'Gallery: thumbnails\n\nbody', files: ['frame/gallery.qml'] },
                   { sha: sha('2'), message: 'Watcher retries', files: ['frame/watch.py'] },
                   { sha: sha('3'), message: 'Watcher docs', files: ['docs/software.md'] },
                   { sha: sha('4'), message: 'Gallery: close', files: ['frame/gallery.qml', 'tests/test_gallery.py'] }];
  const pushes = () => [{ repo: NLF, sha: sha('1'), claude_session_id: 'conv-1' }, { repo: NLF, sha: sha('3'), claude_session_id: 'conv-2' },
                        { repo: NLF, sha: sha('4'), claude_session_id: 'conv-1' }];
  const failedRun = (over = {}) => ({ action: 'completed', repository: { full_name: NLF, default_branch: 'main' },
    workflow_run: { id: 77, run_attempt: 1, name: 'tests', head_sha: sha('4'), head_branch: 'main', event: 'workflow_dispatch',
                    html_url: 'https://github.com/JJGantt/non-local-frame/actions/runs/77', conclusion: 'failure', ...over } });

  test('each conversation gets one follow-up with the log command, its own pushes, and what the others pushed', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(),
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident', label: 'Gallery work' },
                                   { id: 'pi-2', claude_session_id: 'conv-2', status: 'evicted' }] });
    const r = await f.ci.onWorkflowRun(failedRun());
    assert.equal(r.body.routed, 'session:conv-1 session:conv-2');
    assert.equal(f.calls.followUps.length, 2);
    const [one, two] = f.calls.followUps;
    assert.equal(one.row.id, 'mac-1');
    assert.equal(two.row.id, 'pi-2');
    for (const { text } of [one, two]) {
      assert.match(text, /^\[CI\]/);
      assert.match(text, /gh run view 77 -R JJGantt\/non-local-frame --log-failed/);
      assert.match(text, /0000000\.\.4444444/);
      assert.match(text, /Fix it only if the failing tests cover your own change; otherwise leave it to the session whose change they cover/);
    }
    assert.match(one.text, /Your pushes: 1111111 Gallery: thumbnails; 4444444 Gallery: close \(files frame\/gallery\.qml, tests\/test_gallery\.py\)/);
    assert.match(one.text, /The same message went to: conversation conv-2, who pushed 2222222 Watcher retries; 3333333 Watcher docs \(files frame\/watch\.py, docs\/software\.md\)/);
    assert.doesNotMatch(one.text, /thumbnails\n/);
    assert.match(two.text, /Your pushes: 2222222 Watcher retries; 3333333 Watcher docs/);
    assert.match(two.text, /the session "Gallery work" \(conv-1\), who pushed 1111111/);
    assert.equal(f.calls.fixes.length, 0);
  });

  test('pushes from an ended session or made by hand go to one new session, and the others are told so', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history,
                        pushes: [{ repo: NLF, sha: sha('1'), claude_session_id: 'conv-1' }, { repo: NLF, sha: sha('3'), claude_session_id: 'conv-2' }],
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' },
                                   { id: 'pi-2', claude_session_id: 'conv-2', status: 'ended' }] });
    const r = await f.ci.onWorkflowRun(failedRun());
    assert.equal(r.body.routed, 'session:conv-1 new:new-1');
    assert.equal(f.calls.followUps.length, 1);
    assert.match(f.calls.followUps[0].text, /conversation conv-2 \(not running; given to a new session\)/);
    assert.match(f.calls.followUps[0].text, /pushes made by hand or never recorded, who pushed 4444444/);
    const { prompt, label } = f.calls.fixes[0];
    assert.equal(label, 'Fix CI: non-local-frame 4444444');
    assert.match(prompt, /are yours now: conversation conv-2 \(not running; given to a new session\): 2222222 .*pushes made by hand or never recorded: 4444444/);
    assert.match(prompt, /The same message went to: conversation conv-1, who pushed 1111111/);
    assert.match(prompt, /Fix it only if the failing tests cover one of those changes/);
  });

  test('a follow-up refused outright moves that session\'s pushes to the new session', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(),
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }, { id: 'pi-2', claude_session_id: 'conv-2', status: 'resident' }],
                        followUp: { status: 409, body: { error: 'still opening' } } });
    const r = await f.ci.onWorkflowRun(failedRun());
    assert.equal(r.body.routed, 'new:new-1');
    assert.match(f.calls.fixes[0].prompt, /conv-1.*conv-2/s);
  });

  test('when nothing at all can take the unreached pushes, it is reported', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: [], fix: { ok: false, error: 'no machine' } });
    const r = await f.ci.onWorkflowRun(failedRun());
    assert.match(r.body.routed, /^unrouted:no machine/);
    assert.match(f.calls.reports[0], /could not be sent to any session/);
  });

  test('with no passing run on record, or a comparison that fails, the head commit\'s push gets it as before', async (t) => {
    t.mock.method(console, 'error', () => {});
    for (const over of [{ runs: [] }, { runs: [passed(sha('9'))] }]) {
      const f = fixture({ history, pushes: pushes(), sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }], ...over });
      assert.equal((await f.ci.onWorkflowRun(failedRun())).body.routed, 'session:conv-1');
      assert.equal(f.calls.followUps.length, 1);
      assert.match(f.calls.followUps[0].text, /for your push of 4444444/);
    }
  });

  test('a repo that is not debounced keeps per-commit routing: its dispatch runs are skipped, its push runs routed alone', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(), debounced: {} });
    assert.match((await f.ci.onWorkflowRun(failedRun())).body.routed, /^skipped:/);
    const g = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(), sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }] });
    assert.equal((await g.ci.onWorkflowRun(failedRun({ event: 'push' }))).body.routed, 'session:conv-1');
    assert.equal(g.calls.compares.length, 0);
  });
});
