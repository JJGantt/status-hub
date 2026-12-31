'use strict';
// A FAILED CI RUN STARTS ONE NEW SESSION (docs/CI.md).
//
// GitHub's workflow_run webhook reports each run as it starts and completes (`onWorkflowRun`, table
// ci_runs). A failed run on a push to the default branch starts one new session in the repo to fix it,
// once per failing streak. The incident agent is not used: it cannot edit or push, and a red test needs
// exactly that.
//
// Everything outside this file is passed in, so the routing rules are tested without the network
// (test/ci.test.js).
const crypto = require('crypto');

// A run requested this long ago with no completion is a run whose result never arrived.
const MISSING_AFTER_MS = 2 * 3600e3;
// Conclusions that need a session. cancelled, skipped and neutral are someone's choice, not a break.
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

function verifySignature(secret, raw, header) {
  if (!secret || !header || !Buffer.isBuffer(raw)) return false;
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(String(header)), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}


function prompts({ repo, sha, workflow, runId, url }) {
  const s7 = sha.slice(0, 7);
  const read = `Read it with \`gh run view ${runId} -R ${repo} --log-failed\`. If GitHub itself failed (no runner acquired, runner lost), re-run it with \`gh run rerun ${runId} -R ${repo} --failed\` and stop there.`;
  const fix = 'Otherwise fix whichever is wrong, the code or the tests, and push. Tests for behaviour changed on purpose are updated, not deleted.';
  return `[CI] The "${workflow}" run failed on ${repo} for ${s7} (${url}). ${read} ${fix} The commit's message and diff (\`git show ${s7}\`) and the repo's docs say what it was for.`;
}


/**
 * deps:
 *   db.upsert(table, row) / db.select(path) / db.patch(path, body)
 *   startFix(repoName, prompt, label) -> {ok, id?, error?}
 *   report(message, context)     the ops responder
 *   now()                        ms
 *   startSessions                false: a failure is recorded and starts no session (the default, until
 *                                the routing is settled); true: one new session per failing streak
 */
function createCi(deps) {
  // lookup(repo, runId): the run as GitHub has it now ({ status, conclusion, ...workflow_run fields,
  // default_branch }), or null. It recovers a completion whose webhook never arrived.
  // notStarted(repo, runId): true when GitHub refused to start the run's jobs (the account's included Actions
  // minutes are used up), so nothing was tested and there is nothing in the repo to fix.
  const { db, startFix, startSessions = false, report, lookup, notStarted, now = Date.now } = deps;
  const iso = (ms) => new Date(ms).toISOString();
  const enc = encodeURIComponent;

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

  // A check that fails is logged and the run is routed as an ordinary failure, so no failure is lost to it.
  async function refused(run) {
    if (!notStarted) return false;
    try { return await notStarted(run.repo, run.runId); } catch (e) {
      console.error(`[ci] asking GitHub whether run ${run.runId} on ${run.repo} ever started failed:`, e.message || e);
      return false;
    }
  }

  async function routeFailure(run) {
    const ok = await lastPass(run);
    return startFixFor(run, prompts(run), ok && ok.completed_at, `${run.workflow} ${run.url}`);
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
      // Before the branch is looked at: a refused run on any branch tested nothing, and its mail is counted by this.
      else if (await refused(run)) {
        console.log(`[ci] run ${run.runId} on ${run.repo} was refused by GitHub before it started; nothing was tested`);
        routed = 'refused:GitHub did not start it';
      } else if (run.event !== 'push' || run.branch !== repoObj.default_branch) routed = 'skipped:not a push to the default branch';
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

  return { onWorkflowRun, checkMissing, reconcile, routeFailure };
}

// GitHub's annotation on a job it refused. A job that failed to get a runner ("The job was not acquired by
// Runner") is a different thing: that one is worth running again.
const REFUSED = /^The job was not started because\b/;

// gh(path) -> GitHub's JSON. True only when every job of the run was refused.
// GitHub can send the failure a moment before it publishes why, so a run whose jobs did nothing and that has no
// reason yet is asked about again. The waits together stay under the 10 s GitHub gives a webhook.
async function runNotStarted(gh, repo, runId, { tries = 4, wait = 1500 } = {}) {
  for (let n = 1; ; n++) {
    const { jobs = [] } = await gh(`repos/${repo}/actions/runs/${runId}/jobs`);
    if (jobs.some((j) => (j.steps || []).length)) return false;
    const notes = await Promise.all(jobs.map((j) => gh(`repos/${repo}/check-runs/${j.id}/annotations`)));
    if (jobs.length && notes.every((list) => list.length)) return notes.every((list) => list.some((a) => REFUSED.test(a.message || '')));
    if (n >= tries) return false;
    await new Promise((done) => setTimeout(done, wait));
  }
}

module.exports = { createCi, verifySignature, prompts, runNotStarted, MISSING_AFTER_MS };
