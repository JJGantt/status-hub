'use strict';
// CI RESULTS GO BACK TO THE SESSION THAT PUSHED (docs/CI.md).
//
// Two inputs. The git pre-push hook on every machine (claude-config shared/git-hooks/pre-push) records
// which conversation pushed which commit (`recordPush`, table ci_pushes). GitHub's workflow_run webhook
// reports each run as it starts and completes (`onWorkflowRun`, table ci_runs). A failed run on a
// push to the default branch is typed into that conversation as a follow-up; when it cannot be reached
// (ended, never recorded, a push by hand) a new session is started in the repo to fix it. The
// incident agent is not used: it cannot edit or push, and a red test needs exactly that.
//
// For a repo in DEBOUNCED the hub starts the runs itself instead: pushes to the default branch arm a
// timer, and one run of the newest commit is dispatched at the next nightly run time (`onPush`, `fire`,
// table ci_dispatches). Its failure goes to every conversation that pushed since the last run that passed
// (`routeRange`).
//
// Everything outside this file is passed in, so the routing rules are tested without the network
// (test/ci.test.js).
const crypto = require('crypto');

// A run requested this long ago with no completion is a run whose result never arrived.
const MISSING_AFTER_MS = 2 * 3600e3;
// Conclusions that need a session. cancelled, skipped and neutral are someone's choice, not a break.
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

// Repos whose CI the hub runs itself, debounced (docs/CI.md § Debounced runs). The workflow has to accept
// workflow_dispatch; `ref` is the default branch, the only one whose pushes arm the timer.
const DEBOUNCED = { 'JJGantt/non-local-frame': { workflow: 'tests.yml', ref: 'main' } };
// At most one run a day: every push since the last run is tested together at the next RUN_HOUR in RUN_TZ.
// The suite bills about 27 Actions minutes a run against 2,000 a month; a run per pause in pushing was
// about 20 runs a day. Each session runs the tests covering its own change before it pushes.
const RUN_HOUR = 3;
const RUN_TZ = 'America/New_York';

// Milliseconds the zone is ahead of UTC at the instant `ms`.
function zoneOffset(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric',
    month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// The first moment strictly after `ms` when the wall clock in `tz` reads `hour`:00.
function nextRunAt(ms, hour = RUN_HOUR, tz = RUN_TZ) {
  const local = new Date(ms + zoneOffset(ms, tz));
  for (let d = 0; d < 3; d++) {
    const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + d, hour);
    let at = wall - zoneOffset(wall, tz);
    at = wall - zoneOffset(at, tz);
    if (at > ms) return at;
  }
  throw new Error('no run time found');
}
// A range whose every changed file is one of these needs no run.
const docsOnly = (f) => /^(docs|hardware)\//.test(f) || /\.md$/i.test(f);
// GitHub's compare lists at most 300 files; a list that long may be cut, so it never counts as docs only.
const COMPARE_FILE_CAP = 300;

function verifySignature(secret, raw, header) {
  if (!secret || !header || !Buffer.isBuffer(raw)) return false;
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(String(header)), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;

function prompts({ repo, sha, workflow, runId, url }) {
  const s7 = sha.slice(0, 7);
  const read = `Read it with \`gh run view ${runId} -R ${repo} --log-failed\`. If GitHub itself failed (no runner acquired, runner lost), re-run it with \`gh run rerun ${runId} -R ${repo} --failed\` and stop there.`;
  const fix = 'Otherwise fix whichever is wrong, the code or the tests, and push. Tests for behaviour changed on purpose are updated, not deleted.';
  return `[CI] The "${workflow}" run failed on ${repo} for ${s7} (${url}). ${read} ${fix} The commit's message and diff (\`git show ${s7}\`) and the repo's docs say what it was for.`;
}

const firstLine = (m) => String(m || '').split('\n')[0].slice(0, 100);
const FILES_SHOWN = 12;

function describeParty(p) {
  const commits = p.commits.map((c) => `${c.sha.slice(0, 7)} ${firstLine(c.message)}`).join('; ');
  let files = 'files not known';
  if (p.files) {
    const shown = p.files.slice(0, FILES_SHOWN).join(', ');
    files = `files ${shown}${p.files.length > FILES_SHOWN ? ` and ${p.files.length - FILES_SHOWN} more` : ''}`;
  }
  return `${commits} (${files})`;
}

// The test files a failed run's log names as failing: unittest's `FAIL: name (test_x.Class.name)` and
// `ERROR: ...` lines, Python tracebacks through a tests/test_*.py file (a test file that fails to import),
// and TAP `not ok` lines naming one. Runners and helpers (tests/run.py, tests/qmlharness.py) are not test
// files and never count, so a session that only touched one of those is not taken for the owner.
function failingTests(log) {
  const out = new Set();
  for (const line of String(log || '').split('\n')) {
    let m = line.match(/\b(?:FAIL|ERROR): \S+ \((test_\w+)\./);
    if (m) out.add(`tests/${m[1]}.py`);
    m = line.match(/File "[^"]*?\/(tests\/(?:[\w-]+\/)*test_\w+\.py)"/);
    if (m) out.add(m[1]);
    m = line.match(/\bnot ok\b.*?\b(tests\/[\w./-]*test[\w.-]*\.(?:m?js|py))/);
    if (m) out.add(m[1]);
  }
  return [...out].sort();
}

// The prompt for a failed debounced run. `parties` are the pushes in the range by conversation, each
// { who, owner, commits: [{sha, message}], files: [path] | null }; `failing` the failing test files ([] when
// the log named none or could not be read). `owner` marks a party whose push changed one of them.
function rangePrompts({ repo, sha, base, workflow, runId, url }, parties, failing) {
  const s7 = sha.slice(0, 7), b7 = base.slice(0, 7);
  const owners = parties.filter((p) => p.owner);
  const which = !failing.length ? 'The log names no failing test file.'
    : `The failing tests are in ${failing.join(', ')}. ${owners.length ? `The push that changed them: ${owners.map((p) => describeParty(p)).join('; ')}.` : 'No push in the range changed one.'}`;
  return `[CI] The "${workflow}" run failed on ${repo} at ${s7} (${url}). It covers every push since the last run that passed (${b7}..${s7}; \`git log --stat ${b7}..${s7}\` lists them). ${which} The pushes in the range: ${parties.map((p) => `${p.who}: ${describeParty(p)}`).join('. ')}. No session that pushed was told; work from the commits and the repo's docs. Read the log with \`gh run view ${runId} -R ${repo} --log-failed\`. If GitHub itself failed (no runner acquired, runner lost), re-run it with \`gh run rerun ${runId} -R ${repo} --failed\` and stop there. Otherwise find which change broke it (\`git show <sha>\`), fix whichever is wrong, the code or the tests, and push. Tests for behaviour changed on purpose are updated, not deleted.`;
}

/**
 * deps:
 *   db.upsert(table, row) / db.select(path) / db.patch(path, body)
 *   startFix(repoName, prompt, label) -> {ok, id?, error?}
 *   report(message, context)     the ops responder
 *   now()                        ms
 *   dispatch(repo, workflow, ref)  starts a workflow_dispatch run; throws on failure
 *   compare(repo, base, head)    -> {commits: [{sha, message}] oldest first, files: [path]}
 *   failedLog(repo, runId)       -> the failed jobs' log text; throws on failure
 *   setTimer(fn, ms) / clearTimer(handle)
 *   debounced                    the DEBOUNCED map, replaceable in tests
 *   startSessions                false: a failure is recorded and starts no session (the default, until
 *                                the routing is settled); true: one new session per failing streak
 */
function createCi(deps) {
  // lookup(repo, runId): the run as GitHub has it now ({ status, conclusion, ...workflow_run fields,
  // default_branch }), or null. It recovers a completion whose webhook never arrived.
  const { db, startFix, startSessions = false, report, lookup, now = Date.now, dispatch, compare, failedLog,
          setTimer = setTimeout, clearTimer = clearTimeout, debounced = DEBOUNCED } = deps;
  const iso = (ms) => new Date(ms).toISOString();
  const enc = encodeURIComponent;

  async function recordPush(body) {
    const b = body || {};
    const repo = String(b.repo || ''), sha = String(b.sha || '').toLowerCase();
    if (!REPO_RE.test(repo) || !SHA_RE.test(sha)) return { status: 400, body: { error: 'repo (owner/name) and a full sha required' } };
    const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
    await db.upsert('ci_pushes', {
      repo, sha, branch: str(b.branch, 200), claude_session_id: str(b.claude_session_id, 80),
      hub_session_id: str(b.hub_session_id, 80), machine: str(b.machine, 20), pushed_at: new Date(now()).toISOString(),
    });
    const cfg = debounced[repo];
    if (cfg && b.branch === cfg.ref) onPush(repo, sha, now());
    return { status: 200, body: { ok: true } };
  }

  // A failure never wakes a running session, not even the one that pushed: each holds a long context, and
  // a turn there costs far more than a new session reading the commits and the docs. One new session per
  // failing streak (the failed runs since the last pass on the branch): a run that fails again before a
  // pass starts no second one.
  async function streakHasFix(run, since) {
    const prior = await db.select(`ci_runs?repo=eq.${enc(run.repo)}&branch=eq.${enc(run.branch)}&run_id=neq.${run.runId}&completed_at=gt.${enc(since || iso(0))}&routed=not.is.null&select=routed`);
    return prior.some((r) => /(?:^| )(?:new:|already:new)/.test(r.routed));
  }

  async function startFixFor(run, prompt, since, context) {
    const { repo, sha } = run;
    if (await streakHasFix(run, since)) {
      console.log(`[ci] run ${run.runId} on ${repo} failed again before a pass; the session already started for this streak has it`);
      return 'already:new';
    }
    if (!startSessions) {
      console.log(`[ci] run ${run.runId} on ${repo} failed; recorded only, since CI failures start no session`);
      return 'held:sessions off';
    }
    const name = repo.split('/')[1];
    const s = await startFix(name, prompt, `Fix CI: ${name} ${sha.slice(0, 7)}`);
    if (s.ok) return `new:${s.id}`;
    report(`CI failure on ${repo} ${sha.slice(0, 7)} could not be sent to any session: ${s.error}`, { context });
    return `unrouted:${s.error}`.slice(0, 300);
  }

  async function lastPass(run) {
    const [ok] = await db.select(`ci_runs?repo=eq.${enc(run.repo)}&branch=eq.${enc(run.branch)}&conclusion=eq.success&sha=neq.${run.sha}&select=sha,completed_at&order=completed_at.desc&limit=1`);
    return ok || null;
  }

  async function routeFailure(run) {
    const ok = await lastPass(run);
    return startFixFor(run, prompts(run), ok && ok.completed_at, `${run.workflow} ${run.url}`);
  }

  // ---- Debounced runs ----
  // Per repo, the pushes not yet covered by a run: the oldest and newest push times, the newest sha, and
  // the one timer, which is a clock arrival (the next run time after the oldest untested push), never a poll.
  const pending = new Map();

  function onPush(repo, sha, at) {
    const p = pending.get(repo) || { oldest: at, newest: -Infinity };
    p.oldest = Math.min(p.oldest, at);
    if (at >= p.newest) { p.newest = at; p.sha = sha; }
    if (p.timer) clearTimer(p.timer);
    const due = nextRunAt(p.oldest);
    p.timer = setTimer(() => fire(repo).catch((e) => console.error(`[ci] the debounced run of ${repo} failed:`, e)),
                       Math.max(0, due - now()));
    pending.set(repo, p);
  }

  // The last decision that covered the repo's pushes (a dispatch or a skip; a failed dispatch covers
  // nothing), and the last run GitHub started on the branch. Pushes after both are untested.
  async function lastCovered(repo, cfg) {
    const [d] = await db.select(`ci_dispatches?repo=eq.${enc(repo)}&outcome=not.like.failed*&select=sha,at&order=at.desc&limit=1`);
    const [r] = await db.select(`ci_runs?repo=eq.${enc(repo)}&branch=eq.${enc(cfg.ref)}&select=sha,requested_at&order=requested_at.desc&limit=1`);
    const dAt = d ? Date.parse(d.at) : -Infinity, rAt = r ? Date.parse(r.requested_at) : -Infinity;
    if (!d && !r) return null;
    return dAt >= rAt ? { sha: d.sha, at: dAt } : { sha: r.sha, at: rAt };
  }

  // One run of the newest commit, unless the range since the last covered commit changed only docs.
  async function fire(repo) {
    const p = pending.get(repo);
    if (!p) return null;
    pending.delete(repo);
    const cfg = debounced[repo];
    const last = await lastCovered(repo, cfg);
    let outcome = 'dispatched';
    if (last && last.sha === p.sha) outcome = 'skipped:already covered';
    else if (last && last.sha && compare) {
      try {
        const { files } = await compare(repo, last.sha, p.sha);
        if (files.length && files.length < COMPARE_FILE_CAP && files.every(docsOnly)) outcome = 'skipped:only docs, hardware or markdown changed';
      } catch (e) {
        console.error(`[ci] comparing ${repo} ${last.sha.slice(0, 7)}...${p.sha.slice(0, 7)} failed; dispatching anyway:`, e.message || e);
      }
    }
    if (outcome === 'dispatched') {
      try { await dispatch(repo, cfg.workflow, cfg.ref); } catch (e) {
        console.error(`[ci] dispatching ${cfg.workflow} on ${repo} failed:`, e.message || e);
        outcome = `failed:${e.message || e}`.slice(0, 300);
      }
    }
    if (!outcome.startsWith('failed')) console.log(`[ci] ${repo} at ${p.sha.slice(0, 7)}: ${outcome}`);
    await db.upsert('ci_dispatches', { repo, sha: p.sha, at: iso(now()), outcome });
    return outcome;
  }

  // Timers live in memory, so on start the untested pushes of each debounced repo are read back and
  // their timer armed again, due when it would have been.
  async function rearm() {
    let n = 0;
    for (const [repo, cfg] of Object.entries(debounced)) {
      const last = await lastCovered(repo, cfg);
      const after = last ? `&pushed_at=gt.${iso(last.at)}` : '';
      const rows = await db.select(`ci_pushes?repo=eq.${enc(repo)}&branch=eq.${enc(cfg.ref)}${after}&select=sha,pushed_at&order=pushed_at.asc`);
      for (const r of rows) onPush(repo, r.sha, Date.parse(r.pushed_at));
      if (rows.length) { n++; console.log(`[ci] ${repo}: ${rows.length} untested push(es) re-armed`); }
    }
    return n;
  }

  // A failed debounced run: every conversation that pushed since the last run that passed is told, each
  // with what the others pushed. Commits are tied to pushes by the branch's history (compare base...head,
  // each commit belonging to the first recorded push tip at or after it), not by clock, so a push record
  // that arrived late still owns its commits. Pushes whose session cannot be reached, and commits no
  // record covers, go to one new session.
  async function routeRange(run) {
    const { repo, sha } = run;
    const ok = await lastPass(run);
    if (!ok || !ok.sha || !compare) return routeFailure(run);
    let cmp;
    try { cmp = await compare(repo, ok.sha, sha); } catch (e) {
      console.error(`[ci] comparing ${repo} ${ok.sha.slice(0, 7)}...${sha.slice(0, 7)} failed; routing to the head commit's push only:`, e.message || e);
      return routeFailure(run);
    }
    if (!cmp.commits.length) return routeFailure(run);
    const recs = await db.select(`ci_pushes?repo=eq.${enc(repo)}&sha=in.(${cmp.commits.map((c) => c.sha).join(',')})&select=sha,claude_session_id`);
    const convOf = new Map(recs.map((r) => [r.sha, r.claude_session_id || null]));
    const groups = [];
    let cur = [];
    for (const c of cmp.commits) {
      cur.push(c);
      if (convOf.has(c.sha)) { groups.push({ conv: convOf.get(c.sha), tip: c.sha, commits: cur }); cur = []; }
    }
    if (cur.length) groups.push({ conv: null, tip: cur[cur.length - 1].sha, commits: cur });
    let prev = ok.sha;
    for (const g of groups) {
      if (groups.length === 1) g.files = cmp.files;
      else {
        try { g.files = (await compare(repo, prev, g.tip)).files; } catch (e) {
          console.error(`[ci] comparing ${repo} ${prev.slice(0, 7)}...${g.tip.slice(0, 7)} failed; its files go unlisted:`, e.message || e);
          g.files = null;
        }
      }
      prev = g.tip;
    }
    // One party per conversation; every push nobody recorded a conversation for is one more.
    const parties = new Map();
    for (const g of groups) {
      const key = g.conv || '';
      const p = parties.get(key) || { conv: g.conv, commits: [], files: [] };
      p.commits.push(...g.commits);
      p.files = p.files && g.files ? [...new Set([...p.files, ...g.files])] : null;
      parties.set(key, p);
    }
    const list = [...parties.values()];
    let failing = [];
    if (failedLog) {
      try { failing = failingTests(await failedLog(repo, run.runId)); } catch (e) {
        console.error(`[ci] reading the log of run ${run.runId} on ${repo} failed; nobody's push can be named as the cause:`, e.message || e);
      }
    }
    // The push that changed a failing test file is named in the prompt, for the new session to start from.
    for (const p of list) {
      p.owner = !!(p.files && p.files.some((f) => failing.includes(f)));
      p.who = p.conv ? `conversation ${p.conv}` : 'pushes made by hand or never recorded';
    }
    return startFixFor(run, rangePrompts({ ...run, base: ok.sha }, list, failing), ok.completed_at,
                       `${run.workflow} ${run.url}; range ${ok.sha.slice(0, 7)}..${sha.slice(0, 7)}`);
  }

  // GitHub's answer for a run we hold open, applied as if its `completed` delivery had arrived.
  // Returns the routing when GitHub has it completed, undefined when it is still running or the
  // lookup failed (a failed lookup is logged; the two-hour check still covers the run).
  async function recover(r) {
    if (!lookup) return undefined;
    let wr;
    try { wr = await lookup(r.repo, r.run_id); } catch (e) {
      console.error(`[ci] looking up run ${r.run_id} on ${r.repo} failed:`, e.message || e);
      return undefined;
    }
    if (!wr || wr.status !== 'completed') return undefined;
    const res = await complete({ action: 'completed', workflow_run: wr,
                                 repository: { full_name: r.repo, default_branch: wr.default_branch } });
    return res.routed;
  }

  // Every run still open, asked of GitHub. Called when the hub starts: a deploy is the moment
  // deliveries are lost (GitHub waits 10s for an answer and never retries), so a run that finished
  // while the hub was down is routed now rather than reported missing two hours later.
  async function reconcile() {
    if (!lookup) return 0;
    const open = await db.select(`ci_runs?completed_at=is.null&requested_at=lt.${new Date(now()).toISOString()}&select=run_id,repo,workflow,sha,url`);
    let n = 0;
    for (const r of open) {
      const routed = await recover(r);
      if (routed === undefined) continue;
      n++;
      console.log(`[ci] recovered run ${r.run_id} on ${r.repo} from GitHub after a restart (routed: ${routed})`);
    }
    return n;
  }

  // Runs requested long ago that never completed: GitHub lost the run, or the hub lost its webhook
  // while it was up. Checked whenever any webhook arrives, which is the next evidence there is. GitHub
  // is asked first, so a lost delivery is still routed; either way it is reported, since a delivery
  // lost outside a restart is itself a failure.
  async function checkMissing() {
    const before = new Date(now() - MISSING_AFTER_MS).toISOString();
    const stuck = await db.select(`ci_runs?completed_at=is.null&missing_reported_at=is.null&requested_at=lt.${before}&select=run_id,repo,workflow,sha,url`);
    for (const r of stuck) {
      const routed = await recover(r);
      const what = `CI run on ${r.repo} (${r.workflow}, ${String(r.sha || '').slice(0, 7)})`;
      report(routed === undefined ? `${what} was requested and never completed`
                                  : `${what} completed but its webhook never arrived; recovered from GitHub (routed: ${routed || 'nothing to route'})`,
             { context: r.url || '' });
      await db.patch(`ci_runs?run_id=eq.${r.run_id}`, { missing_reported_at: new Date(now()).toISOString() });
    }
    return stuck.length;
  }

  async function onWorkflowRun(payload) {
    const r = await complete(payload);
    if (r.status === 200) await checkMissing();
    return r.status === 200 ? { status: 200, body: { ok: true, routed: r.routed } } : r;
  }

  // One workflow_run event, from a delivery or recovered from GitHub.
  async function complete(payload) {
    const wr = (payload || {}).workflow_run, repoObj = (payload || {}).repository;
    if (!wr || !repoObj) return { status: 400, body: { error: 'not a workflow_run' } };
    const run = {
      run_id: wr.id, attempt: wr.run_attempt || 1, repo: repoObj.full_name, workflow: wr.name,
      sha: wr.head_sha, branch: wr.head_branch, event: wr.event, url: wr.html_url, runId: wr.id,
    };
    const row = { run_id: run.run_id, attempt: run.attempt, repo: run.repo, workflow: run.workflow, sha: run.sha,
                  branch: run.branch, event: run.event, url: run.url };
    let routed = null;
    if (payload.action === 'completed') {
      const at = new Date(now()).toISOString();
      const done = { ...row, conclusion: wr.conclusion, completed_at: at };
      if (!FAILED.has(wr.conclusion)) routed = null;
      else if (debounced[run.repo] && run.event === 'workflow_dispatch' && run.branch === repoObj.default_branch) routed = await routeRange(run);
      else if (run.event !== 'push' || run.branch !== repoObj.default_branch) routed = 'skipped:not a push to the default branch';
      else routed = await routeFailure(run);
      await db.upsert('ci_runs', { ...done, routed });
    } else if (payload.action === 'requested' || payload.action === 'in_progress') {
      // The start of an attempt. A new run sends `requested`; a re-run reuses the run id with a higher
      // attempt and sends only `in_progress`, and its earlier result no longer stands. Deliveries can
      // arrive out of order, so a start for an attempt already started, or already completed, changes
      // nothing (otherwise a late `requested` would erase the result and later read as a missing run).
      const [have] = await db.select(`ci_runs?run_id=eq.${run.run_id}&select=attempt`);
      if (!have || have.attempt < run.attempt) {
        await db.upsert('ci_runs', { ...row, conclusion: null, completed_at: null, routed: null,
                                     missing_reported_at: null, requested_at: new Date(now()).toISOString() });
      }
    }
    return { status: 200, routed };
  }

  return { recordPush, onWorkflowRun, checkMissing, reconcile, routeFailure, rearm, fire };
}

module.exports = { createCi, verifySignature, prompts, rangePrompts, failingTests, MISSING_AFTER_MS, DEBOUNCED, RUN_HOUR, RUN_TZ, nextRunAt };
