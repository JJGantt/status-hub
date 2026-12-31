'use strict';
// lib/ci.js: a failed CI run goes back to the session that pushed it. A wrong answer here either
// interrupts a session about nothing, or lets a red test sit unseen for a day — which is what this
// exists to stop.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createCi, verifySignature, runNotStarted, MISSING_AFTER_MS } = require('../lib/ci');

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

function fixture({ notStarted, sessions = [], fix = { ok: true, id: 'new-1' }, github, runs: seedRuns = [], startSessions = true } = {}) {
  const runs = new Map(seedRuns.map((r) => [r.run_id, r]));
  const calls = { fixes: [], reports: [] };
  let clock = T0;
  const db = {
    async upsert(table, row) {
      if (table === 'ci_runs') runs.set(row.run_id, { ...(runs.get(row.run_id) || {}), ...row });
      else throw new Error(`unexpected upsert ${table}`);
    },
    async select(path) {
      const table = path.slice(0, path.indexOf('?'));
      const rows = { desk_sessions: sessions, ci_runs: [...runs.values()] }[table];
      if (!rows) throw new Error(`unexpected select ${path}`);
      return query(rows, path);
    },
    async patch(path, body) {
      const id = Number(path.match(/run_id=eq\.(\d+)/)[1]);
      runs.set(id, { ...runs.get(id), ...body });
    },
  };
  const ci = createCi({
    db,
    startFix: async (name, prompt, label) => { calls.fixes.push({ name, prompt, label }); return fix; },
    report: (msg) => calls.reports.push(msg),
    now: () => clock,
    lookup: github ? async (repo, id) => { calls.lookups = (calls.lookups || 0) + 1; return github(repo, id); } : undefined,
    notStarted,
    startSessions,
  });
  return { ci, runs, calls, advance: (ms) => { clock += ms; }, now: () => clock };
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
    const f = fixture({ sessions: [{ id: 'mac-1', claude_session_id: 'conv-1', status: 'resident' }] });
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

  test('a run GitHub refused to start, on any branch, is recorded as refused and starts nothing', async (t) => {
    t.mock.method(console, 'log', () => {});
    for (const over of [{}, { head_branch: 'experiment' }, { event: 'pull_request' }]) {
      const f = fixture({ notStarted: async () => true });
      assert.equal((await f.ci.onWorkflowRun(completed('failure', over))).body.routed, 'refused:GitHub did not start it');
      assert.equal(f.calls.fixes.length + f.calls.reports.length, 0);
    }
  });

  test('when GitHub cannot say whether it started, it is logged and routed as an ordinary failure', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const f = fixture({ notStarted: async () => { throw new Error('GitHub 502'); } });
    assert.equal((await f.ci.onWorkflowRun(completed('failure'))).body.routed, 'new:new-1');
    assert.equal(errors.mock.callCount(), 1);
  });

  test('refused means every job has no steps and GitHub says it was not started', async () => {
    const no = 'The job was not started because the account is out of included minutes';
    const ask = (jobs, notes) => runNotStarted(async (p) => (p.endsWith('/jobs') ? { jobs } : notes[p.match(/check-runs\/(\d+)/)[1]].map((message) => ({ message }))), 'JJGantt/x', 7, { wait: 1 });
    assert.equal(await ask([{ id: 1, steps: [] }], { 1: [no] }), true);
    assert.equal(await ask([{ id: 1, steps: [{ name: 'npm test' }] }], { 1: ['Process completed with exit code 1.'] }), false);
    assert.equal(await ask([{ id: 1, steps: [] }, { id: 2, steps: [] }], { 1: [no], 2: ['The job was not acquired by Runner of type hosted'] }), false);
    assert.equal(await ask([], {}), false);
  });

  test('a refusal GitHub publishes a moment after the failure is still seen, and one it never publishes ends the asking', async () => {
    const late = (after) => { let asked = 0; return async (p) => (p.endsWith('/jobs') ? { jobs: [{ id: 1, steps: [] }] } : ++asked > after ? [{ message: 'The job was not started because of billing' }] : []); };
    assert.equal(await runNotStarted(late(2), 'JJGantt/x', 7, { wait: 1 }), true);
    assert.equal(await runNotStarted(late(99), 'JJGantt/x', 7, { wait: 1 }), false);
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
