'use strict';
// lib/ci.js: a failed CI run goes back to the session that pushed it. A wrong answer here either
// interrupts a session about nothing, or lets a red test sit unseen for a day — which is what this
// exists to stop.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createCi, verifySignature, failingTests, MISSING_AFTER_MS, nextRunAt } = require('../lib/ci');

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

function fixture({ pushes = [], sessions = [], fix = { ok: true, id: 'new-1' },
                   github, runs: seedRuns = [], dispatches = [], history = null, dispatchError = null, debounced, failedLog, startSessions = true } = {}) {
  const runs = new Map(seedRuns.map((r) => [r.run_id, r]));
  const calls = { fixes: [], reports: [], dispatches: [], compares: [] };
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
    startFix: async (name, prompt, label) => { calls.fixes.push({ name, prompt, label }); return fix; },
    report: (msg) => calls.reports.push(msg),
    now: () => clock,
    lookup: github ? async (repo, id) => { calls.lookups = (calls.lookups || 0) + 1; return github(repo, id); } : undefined,
    compare,
    failedLog,
    startSessions,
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
  test('starts one new session in the repo and wakes no running session, not even the one that pushed', async () => {
    const f = fixture({ pushes: [{ repo: 'JJGantt/data-layer', sha: SHA, claude_session_id: 'conv-1' }],
                        sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }] });
    const r = await f.ci.onWorkflowRun(completed('failure'));
    assert.equal(r.body.routed, 'new:new-1');
    assert.equal(f.calls.fixes.length, 1);
    const { name, prompt, label } = f.calls.fixes[0];
    assert.equal(name, 'data-layer');
    assert.equal(label, 'Fix CI: data-layer aaaaaaa');
    assert.match(prompt, /gh run view 41740664091 -R JJGantt\/data-layer --log-failed/);
    assert.match(prompt, /git show aaaaaaa/);
    assert.equal(f.runs.get(41740664091).routed, 'new:new-1');
  });

  test('with sessions off (the default) a failure is recorded, logged and starts nothing', async (t) => {
    const logs = t.mock.method(console, 'log', () => {});
    const f = fixture({ startSessions: false });
    assert.equal((await f.ci.onWorkflowRun(completed('failure'))).body.routed, 'held:sessions off');
    assert.equal(f.calls.fixes.length + f.calls.reports.length, 0);
    assert.match(String(logs.mock.calls[0].arguments[0]), /recorded only/);
  });

  test('timed_out and startup_failure count as failures', async () => {
    for (const c of ['timed_out', 'startup_failure']) {
      const f = fixture();
      assert.equal((await f.ci.onWorkflowRun(completed(c))).body.routed, 'new:new-1');
    }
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
      assert.equal(f.calls.fixes.length + f.calls.reports.length, 0);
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

// ---- Debounced runs: the hub starts one run a night of every push to the default branch since the last ----

const NLF = 'JJGantt/non-local-frame';
const MIN = 60e3;
const sha = (c) => c.repeat(40);
const HOUR = 60 * MIN, DAY = 24 * HOUR;
// T0 is 3 PM Eastern; the first run time after it is 3 AM Eastern the next morning.
const RUN = Date.parse('2026-11-04T08:00:00Z');
const toRun = (f) => f.tick(RUN - f.now());
const push = (f, s, over = {}) => f.ci.recordPush({ repo: NLF, sha: s, branch: 'main', claude_session_id: 'conv-1', ...over });
// A run that passed at `s`, the last thing tested.
const passed = (s, at = T0 - 30 * MIN) => ({ run_id: 1, attempt: 1, repo: NLF, workflow: 'tests', sha: s, branch: 'main', event: 'push',
  conclusion: 'success', requested_at: new Date(at).toISOString(), completed_at: new Date(at + 5 * MIN).toISOString() });

describe('the nightly run time', () => {
  test('is the next 3 AM in New York, in both standard and daylight time', () => {
    assert.equal(nextRunAt(T0), RUN);
    assert.equal(nextRunAt(Date.parse('2026-07-01T06:59:00Z')), Date.parse('2026-07-01T07:00:00Z'));
    assert.equal(nextRunAt(Date.parse('2026-07-01T07:00:00Z')), Date.parse('2026-07-02T07:00:00Z'));
    assert.equal(nextRunAt(Date.parse('2026-12-10T03:30:00Z')), Date.parse('2026-12-10T08:00:00Z'));
  });

  test('across a clock change it is still 3 AM on the wall clock', () => {
    // 2026-03-08 springs forward at 2 AM: 3 AM EDT is 07:00Z. 2026-11-01 falls back at 2 AM: 3 AM EST is 08:00Z.
    assert.equal(nextRunAt(Date.parse('2026-03-08T05:00:00Z')), Date.parse('2026-03-08T07:00:00Z'));
    assert.equal(nextRunAt(Date.parse('2026-11-01T04:00:00Z')), Date.parse('2026-11-01T08:00:00Z'));
  });
});

describe('a debounced repo is run once a night', () => {
  test('one run of the newest commit at the next run time, however many pushes came before it', async () => {
    const f = fixture();
    for (let i = 1; i <= 9; i++) { await push(f, sha(String(i))); await f.tick(HOUR); }
    assert.equal(f.calls.dispatches.length, 0);
    await f.tick(RUN - f.now() - 1);
    assert.equal(f.calls.dispatches.length, 0);
    await f.tick(1);
    assert.deepEqual(f.calls.dispatches.map(({ repo, workflow, ref }) => ({ repo, workflow, ref })),
                     [{ repo: NLF, workflow: 'tests.yml', ref: 'main' }]);
    assert.equal(f.calls.dispatches[0].at, RUN);
    assert.deepEqual(f.dispatches.map((d) => [d.sha, d.outcome]), [[sha('9'), 'dispatched']]);
    assert.equal(f.timers.length, 0);
  });

  test('a push after the run waits for the next night, and a night with no push runs nothing', async () => {
    const f = fixture();
    await push(f, sha('1'));
    await toRun(f);
    await f.tick(HOUR);
    await push(f, sha('2'));
    await f.tick(DAY - HOUR - 1);
    assert.equal(f.calls.dispatches.length, 1);
    await f.tick(1);
    assert.equal(f.calls.dispatches.length, 2);
    assert.equal(f.calls.dispatches[1].at, RUN + DAY);
    await f.tick(3 * DAY);
    assert.equal(f.calls.dispatches.length, 2);
  });

  test('a push to another branch, or to a repo that is not debounced, arms nothing', async () => {
    const f = fixture();
    await push(f, sha('1'), { branch: 'experiment' });
    await f.ci.recordPush({ repo: 'JJGantt/data-layer', sha: sha('2'), branch: 'main' });
    assert.equal(f.timers.length, 0);
    await f.tick(2 * DAY);
    assert.equal(f.calls.dispatches.length, 0);
  });

  test('a range that changed only docs, hardware or markdown is recorded and not run', async () => {
    const history = [{ sha: sha('0'), files: [] }, { sha: sha('1'), files: ['docs/plan.html', 'hardware/frame.scad'] },
                     { sha: sha('2'), files: ['README.md', 'frame/NOTES.md'] }];
    const f = fixture({ runs: [passed(sha('0'))], history });
    await push(f, sha('1')); await push(f, sha('2'));
    await toRun(f);
    assert.equal(f.calls.dispatches.length, 0);
    assert.match(f.dispatches[0].outcome, /^skipped:only docs/);
  });

  test('a range with any other file in it is run', async () => {
    const history = [{ sha: sha('0'), files: [] }, { sha: sha('1'), files: ['docs/plan.html'] }, { sha: sha('2'), files: ['frame/app.py'] }];
    const f = fixture({ runs: [passed(sha('0'))], history });
    await push(f, sha('1')); await push(f, sha('2'));
    await toRun(f);
    assert.equal(f.calls.dispatches.length, 1);
    assert.deepEqual(f.calls.compares, [[sha('0'), sha('2')]]);
  });

  test('a comparison that fails runs the tests anyway, and is logged as an error', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const f = fixture({ runs: [passed(sha('9'))], history: [{ sha: sha('0'), files: [] }] });
    await push(f, sha('1'));
    await toRun(f);
    assert.equal(f.calls.dispatches.length, 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /comparing .* failed; dispatching anyway/);
  });

  test('a dispatch GitHub refuses is logged as an error and leaves the pushes untested for the next start', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const f = fixture({ dispatchError: 'GitHub repos/x/dispatches -> 403' });
    await push(f, sha('1'));
    await toRun(f);
    assert.match(f.dispatches[0].outcome, /^failed:GitHub .* 403/);
    assert.match(String(errors.mock.calls[0].arguments[0]), /dispatching tests\.yml on JJGantt\/non-local-frame failed/);
    assert.equal(await f.ci.rearm(), 1);
    assert.equal(f.timers.length, 1);
  });
});

describe('the debounce timers after a restart', () => {
  test('untested pushes are re-armed for the next run time', async () => {
    const at = (m) => new Date(T0 + m * MIN).toISOString();
    const f = fixture({
      pushes: [{ repo: NLF, sha: sha('1'), branch: 'main', pushed_at: at(-40) }, { repo: NLF, sha: sha('2'), branch: 'main', pushed_at: at(-8) },
               { repo: NLF, sha: sha('3'), branch: 'main', pushed_at: at(-5) }, { repo: NLF, sha: sha('4'), branch: 'experiment', pushed_at: at(-1) }],
      dispatches: [{ repo: NLF, sha: sha('1'), at: at(-30), outcome: 'dispatched' }],
    });
    assert.equal(await f.ci.rearm(), 1);
    await f.tick(RUN - T0 - 1);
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

  test('pushes whose run time passed while the hub was down are run straight away', async () => {
    const f = fixture({ pushes: [{ repo: NLF, sha: sha('1'), branch: 'main', pushed_at: new Date(T0 - 2 * DAY).toISOString() }] });
    await f.ci.rearm();
    await f.tick(0);
    assert.equal(f.calls.dispatches.length, 1);
  });
});

describe('the failing test files are read from the run log', () => {
  test('unittest FAIL and ERROR lines, an import that fails in a test file, and TAP not ok lines', () => {
    const log = [
      'tests\tRun bin/test all\t2026-12-05T07:03:24Z FAIL: test_swiping (test_emulator_memory.SlideshowRow.test_swiping)',
      'ERROR: test_x (test_cloud.Sync.test_x)',
      '  File "/home/runner/work/non-local-frame/non-local-frame/tests/run.py", line 40, in <module>',
      '  File "/home/runner/work/non-local-frame/non-local-frame/tests/test_tag_describe.py", line 9, in <module>',
      '  File "/home/runner/work/non-local-frame/non-local-frame/faces/tag.py", line 30, in <module>',
      'not ok 3 - tests/web/app.test.mjs',
      'FAILED (failures=2, expected failures=2)',
    ].join('\n');
    assert.deepEqual(failingTests(log), ['tests/test_cloud.py', 'tests/test_emulator_memory.py', 'tests/test_tag_describe.py', 'tests/web/app.test.mjs']);
  });

  test('a log with no failing test in it names none', () => {
    assert.deepEqual(failingTests('##[error]Process completed with exit code 1.'), []);
    assert.deepEqual(failingTests(null), []);
  });
});

describe('a failed debounced run goes to one new session, never to the sessions that pushed', () => {
  // The default branch since the last pass at 0: conv-1 pushed 1, conv-2 pushed 2 and 3 in one push, conv-1 pushed 4.
  const history = [{ sha: sha('0'), files: [] },
                   { sha: sha('1'), message: 'Gallery: thumbnails\n\nbody', files: ['frame/gallery.qml'] },
                   { sha: sha('2'), message: 'Watcher retries', files: ['frame/watch.py', 'tests/test_watch.py'] },
                   { sha: sha('3'), message: 'Watcher docs', files: ['docs/software.md'] },
                   { sha: sha('4'), message: 'Gallery: close', files: ['frame/gallery.qml', 'tests/test_gallery.py'] }];
  const pushes = () => [{ repo: NLF, sha: sha('1'), claude_session_id: 'conv-1' }, { repo: NLF, sha: sha('3'), claude_session_id: 'conv-2' },
                        { repo: NLF, sha: sha('4'), claude_session_id: 'conv-1' }];
  const both = () => [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident', label: 'Gallery work' },
                      { id: 'pi-2', claude_session_id: 'conv-2', status: 'evicted' }];
  const logFailing = (...mods) => async () => mods.map((m) => `FAIL: test_a (${m}.Case.test_a)`).join('\n');
  const failedRun = (over = {}) => ({ action: 'completed', repository: { full_name: NLF, default_branch: 'main' },
    workflow_run: { id: 77, run_attempt: 1, name: 'tests', head_sha: sha('4'), head_branch: 'main', event: 'workflow_dispatch',
                    html_url: 'https://github.com/JJGantt/non-local-frame/actions/runs/77', conclusion: 'failure', ...over } });

  test('one new session gets the range with the push that changed a failing test named; no running session is woken', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(), sessions: both(), failedLog: logFailing('test_gallery') });
    const r = await f.ci.onWorkflowRun(failedRun());
    assert.equal(r.body.routed, 'new:new-1');
    const { prompt, label } = f.calls.fixes[0];
    assert.equal(label, 'Fix CI: non-local-frame 4444444');
    assert.match(prompt, /^\[CI\]/);
    assert.match(prompt, /gh run view 77 -R JJGantt\/non-local-frame --log-failed/);
    assert.match(prompt, /0000000\.\.4444444/);
    assert.match(prompt, /The failing tests are in tests\/test_gallery\.py\. The push that changed them: 1111111 Gallery: thumbnails; 4444444 Gallery: close/);
    assert.match(prompt, /conversation conv-1: 1111111 .*conversation conv-2: 2222222/);
    assert.match(prompt, /No session that pushed was told/);
    assert.doesNotMatch(prompt, /thumbnails\n/);
  });

  test('a failing test no push changed, or a log that cannot be read (logged as an error), still goes to one new session', async (t) => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(), sessions: both(), failedLog: logFailing('test_other') });
    assert.equal((await f.ci.onWorkflowRun(failedRun())).body.routed, 'new:new-1');
    assert.match(f.calls.fixes[0].prompt, /tests\/test_other\.py\. No push in the range changed one/);
    const errors = t.mock.method(console, 'error', () => {});
    const g = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(), sessions: both(),
                        failedLog: async () => { throw new Error('GitHub logs -> 410'); } });
    assert.equal((await g.ci.onWorkflowRun(failedRun())).body.routed, 'new:new-1');
    assert.match(g.calls.fixes[0].prompt, /The log names no failing test file/);
    assert.match(String(errors.mock.calls[0].arguments[0]), /reading the log of run 77 .* failed/);
  });

  test('a run that fails again before a pass starts no second session', async (t) => {
    const logs = t.mock.method(console, 'log', () => {});
    const earlier = (routed, at = T0 - 10 * MIN) => ({ run_id: 70, attempt: 1, repo: NLF, workflow: 'tests', sha: sha('3'), branch: 'main',
      event: 'workflow_dispatch', conclusion: 'failure', requested_at: new Date(at - 10 * MIN).toISOString(), completed_at: new Date(at).toISOString(), routed });
    for (const routed of ['new:cmd-9', 'already:new', 'session:conv-1 new:cmd-9']) {
      const f = fixture({ runs: [passed(sha('0')), earlier(routed)], history, pushes: pushes(), failedLog: logFailing('test_gallery') });
      assert.equal((await f.ci.onWorkflowRun(failedRun())).body.routed, 'already:new');
      assert.equal(f.calls.fixes.length, 0);
    }
    assert.match(String(logs.mock.calls[0].arguments[0]), /failed again before a pass/);
    // A failure before the last pass belongs to another streak, and one routed only to sessions started none.
    for (const run of [earlier('new:cmd-9', T0 - 60 * MIN), earlier('session:conv-1')]) {
      const f = fixture({ runs: [run, passed(sha('0'))], history, pushes: pushes(), failedLog: logFailing('test_gallery') });
      assert.equal((await f.ci.onWorkflowRun(failedRun())).body.routed, 'new:new-1');
    }
  });

  test('when nothing at all can take the unreached pushes, it is reported', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: [], fix: { ok: false, error: 'no machine' } });
    const r = await f.ci.onWorkflowRun(failedRun());
    assert.match(r.body.routed, /^unrouted:no machine/);
    assert.match(f.calls.reports[0], /could not be sent to any session/);
  });

  test('with no passing run on record, or a comparison that fails, the head commit alone is described to the new session', async (t) => {
    t.mock.method(console, 'error', () => {});
    for (const over of [{ runs: [] }, { runs: [passed(sha('9'))] }]) {
      const f = fixture({ history, pushes: pushes(), sessions: both(), ...over });
      assert.equal((await f.ci.onWorkflowRun(failedRun())).body.routed, 'new:new-1');
      assert.match(f.calls.fixes[0].prompt, /for 4444444/);
    }
  });

  test('a repo that is not debounced: its dispatch runs are skipped, its push runs go to a new session without a comparison', async () => {
    const f = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(), debounced: {} });
    assert.match((await f.ci.onWorkflowRun(failedRun())).body.routed, /^skipped:/);
    const g = fixture({ runs: [passed(sha('0'))], history, pushes: pushes(), sessions: both() });
    assert.equal((await g.ci.onWorkflowRun(failedRun({ event: 'push' }))).body.routed, 'new:new-1');
    assert.equal(g.calls.compares.length, 0);
  });
});
