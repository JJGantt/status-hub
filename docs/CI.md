# A failed CI run starts one new session

**Switched off for now:** `routes/ci.js` passes no `startSessions`, so a failure is recorded in `ci_runs`
(`routed = held:sessions off`), logged, and starts no session at all. The failure still reaches the ops
responder through GitHub's run-failed email: gmail-watcher's triage skips that mail only for a run whose
`routed` names a session, so a held one is reported as is and opens an incident. A failed run started by hand
(`workflow_dispatch`) is left to whoever started it: its mail is counted as an occurrence, not raised. Passing `startSessions: true`
turns on what the rest of this page describes.

GitHub Actions runs each repo's tests on every push to `main`. A failed run starts one new session in the
repo to fix it. non-local-frame is the exception: it is private, so its runs would bill Actions minutes, and
its whole suite runs on the Mac once a night instead (non-local-frame README § Tests); its GitHub workflow
runs only when started by hand. **It never wakes a running or parked session, not even the one that pushed**: those hold
long contexts, and a turn in one costs far more than a new session that reads the commits and the repo's
docs. Sending the failure to the sessions that pushed, each told to ignore it unless it was theirs, woke
five sessions for one failure, each spending a turn to say it was not its own.

```
GitHub Actions run ──workflow_run webhook──▶ POST /api/ci/github ──▶ ci_runs
                                                   │ failed, push to the default branch
                                                   ▼
                       one new session in the repo ("Fix CI: <repo> <sha>"), once per failing streak
                       else reported to the ops responder
```

- **The webhook.** `POST /api/ci/github` is on `pub`: GitHub carries no hub credential, so the HMAC
  over the raw body with `GITHUB_WEBHOOK_SECRET` (a Fly secret; the Mac's copy is
  `~/.config/ci/github-webhook-secret`) is the auth. Only `workflow_run` is acted on.
- **The rules** are `lib/ci.js`, tested in `test/ci.test.js`:
  - `failure`, `timed_out` and `startup_failure` are failures. `cancelled`, `skipped` and `neutral`
    are someone's choice and send nothing.
  - Only a push to the repo's default branch is routed. A pull request, another branch or a run started
    by hand is recorded with `routed = skipped:…`.
  - The new session starts on the Pi, else the Mac, else Fly; only when none takes it is it dead-lettered
    and reported.
  - **Once per failing streak.** Until a run passes, each new run on the branch fails the same way. When a
    failed run since the last pass already started a session (`new:` or `already:new` in its `routed`),
    the run starts none, records `already:new` and logs that it held back.
  - **A run GitHub refused to start** (every job has no steps and the annotation `The job was not started because …`,
    which is what a used-up monthly allowance of Actions minutes looks like; private repos only) tested nothing, so on
    any branch it is recorded as `refused:…` and starts no session. Its mail is counted as an occurrence, not raised.
    GitHub can send the failure before it publishes that annotation, so a job with neither steps nor a reason is asked
    about again for a few seconds (`runNotStarted`).
  - A run is started by `requested` (a new run) or `in_progress` (a re-run, which keeps the run id with a
    higher attempt and sends no `requested`). Deliveries can arrive out of order, so a start for an
    attempt already recorded changes nothing.
  - GitHub waits 10s for each delivery and never retries, so a `completed` sent while the hub is
    deploying is lost. When the hub starts it asks GitHub (`GH_TOKEN`) about every run
    still open and applies any that finished, routing a failure as if the delivery had come
    (`reconcile`).
  - A run started and not completed after two hours is reported to the responder once. It is checked
    whenever any webhook arrives, which is the next evidence there is. GitHub is asked first: a run it
    has completed is routed, and reported as a lost delivery; one it does not is reported as never
    completed. Without `GH_TOKEN` only the report happens, and the hub logs an error at start.
- **Not the incident agent.** It cannot edit or push (health/responder README § permissions), and a
  red test needs both. The responder hears only when no session could be given the failure.
- **What the session is told** is `prompts()` in `lib/ci.js`: read the failed log, re-run it if GitHub itself failed (no runner acquired), otherwise find
  the change that broke it and fix the code or the tests. A GitHub-side failure (a macOS runner never acquired) arrives as a failure
  like any other; the session re-runs it.

`ci_runs.routed` is the record of what happened to each failure: `new:<command id>`, `already:new`,
`skipped:…`, `refused:…` or `unrouted:…`. Rows from before every failure went to a new session also hold
`session:<conversation>` and `saved:<conversation>`, space-separated per recipient.

## Setup

- **The token:** `GH_TOKEN` on `jared-status-hub` is a `gh` OAuth token (scopes include `repo`,
  which reading a private repo's runs needs). If it is ever replaced, the new one needs `repo` (a
  fine-grained token: Actions read, Contents read): `fly secrets set GH_TOKEN="$(gh auth token)" -a jared-status-hub`.
- **The webhook, per repo:** `bin/ci-webhooks` adds it to every JJGantt repo that has workflows, and
  updates one already there. Run it again after giving a repo its first workflow. Until
  then the hub records none of its runs, and a failure's mail says the hub has no record of it.

The tables `ci_pushes` and `ci_dispatches` are inert: nothing writes or reads them any more.
