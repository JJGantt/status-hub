# A failed CI run starts one new session

**Switched off for now:** `routes/ci.js` passes no `startSessions`, so a failure is recorded in `ci_runs`
(`routed = held:sessions off`), logged, and starts no session at all. The failure still reaches the ops
responder through GitHub's run-failed email: gmail-watcher's triage skips that mail only for a run whose
`routed` names a session, so a held one is reported as is and opens an incident. Passing `startSessions: true`
turns on what the rest of this page describes.

GitHub Actions runs each repo's tests on every push to `main`, except in the repos the hub runs debounced
(§ Debounced runs), where it starts one run a night. A failed run starts one new session in the
repo to fix it. **It never wakes a running or parked session, not even the one that pushed**: those hold
long contexts, and a turn in one costs far more than a new session that reads the commits and the repo's
docs. Sending the failure to the sessions that pushed, each told to ignore it unless it was theirs, woke
five sessions for one failure, each spending a turn to say it was not its own.

```
git push ──pre-push hook──▶ POST /api/ci/pushes ──▶ ci_pushes (repo, sha → conversation)
GitHub Actions run ──workflow_run webhook──▶ POST /api/ci/github ──▶ ci_runs
                                                   │ failed, push to the default branch
                                                   ▼
                       one new session in the repo ("Fix CI: <repo> <sha>"), once per failing streak
                       else reported to the ops responder
```

- **The record of who pushed.** Commits carry no session id (no attribution lines), so the link is
  made at push time: `claude-config/shared/git-hooks/pre-push` posts the pushed sha with
  `CLAUDE_CODE_SESSION_ID` (which is `desk_sessions.claude_session_id`) through
  `claude-config/shared/bin/ci-record-push`. It runs in the background and never blocks a push, and
  retries for about 3.5 minutes so a push made during a hub deploy (proxy 503) still lands; the hub
  upserts on (repo, sha), so a repeat is harmless. A push by hand records no conversation, and its
  failures go to a new session. The record names the pushing conversation in the new session's prompt
  (debounced repos) and drives the debounce timers; it never routes a failure to that conversation.
- **The webhook.** `POST /api/ci/github` is on `pub`: GitHub carries no hub credential, so the HMAC
  over the raw body with `GITHUB_WEBHOOK_SECRET` (a Fly secret; the Mac's copy is
  `~/.config/ci/github-webhook-secret`) is the auth. Only `workflow_run` is acted on.
- **The rules** are `lib/ci.js`, tested in `test/ci.test.js`:
  - `failure`, `timed_out` and `startup_failure` are failures. `cancelled`, `skipped` and `neutral`
    are someone's choice and send nothing.
  - Only a push to the repo's default branch is routed, or, in a debounced repo, a `workflow_dispatch`
    run on it (§ Debounced runs). A pull request or another branch is recorded with `routed = skipped:…`.
  - The new session starts on the Pi, else the Mac, else Fly; only when none takes it is it dead-lettered
    and reported.
  - **Once per failing streak.** Until a run passes, each new run on the branch fails the same way. When a
    failed run since the last pass already started a session (`new:` or `already:new` in its `routed`),
    the run starts none, records `already:new` and logs that it held back.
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
- **What the session is told** is `prompts()` (one commit) or `rangePrompts()` (a debounced range) in
  `lib/ci.js`: read the failed log, re-run it if GitHub itself failed (no runner acquired), otherwise find
  the change that broke it and fix the code or the tests. A GitHub-side failure (a macOS runner never acquired) arrives as a failure
  like any other; the session re-runs it.

`ci_runs.routed` is the record of what happened to each failure: `new:<command id>`, `already:new`,
`skipped:…` or `unrouted:…`. Rows from before every failure went to a new session also hold
`session:<conversation>` and `saved:<conversation>`, space-separated per recipient.

## Debounced runs

Many sessions push to one repo within minutes, and a full run per push mostly tests commits the next
push replaces. A repo listed in `DEBOUNCED` (`lib/ci.js`; today `JJGantt/non-local-frame`, workflow
`tests.yml`, branch `main`) is run by the hub instead:

- **The trigger is the push record** (`POST /api/ci/pushes`), not GitHub's `push` webhook. The record is
  retried for about 3.5 minutes, so it survives a hub deploy, which is when pushes cluster; GitHub's
  delivery is sent once with a 10s wait and is lost while the hub restarts. The record is already in
  `ci_pushes`, which is what re-arms the timers after a restart. A commit that reaches `main` without a
  record (the GitHub web editor, a machine without the hook) arms nothing, but the next run tests it,
  since a run tests whatever `main` is.
- **The timer**, one per repo in memory, comes due at the first 3 AM New York time (`RUN_HOUR`,
  `RUN_TZ`) after the oldest untested push, so a day's pushes are tested together in at most one run a
  night, and a day with no push runs nothing. It is a clock arrival, not a poll. Each session runs the
  tests covering its own change before it pushes, so the nightly run is the net under those. The cap
  is cost: non-local-frame is private, so its runs bill Actions minutes (2,000 a month on the plan), and
  one run of its 7 jobs bills about 27; a run per pause in pushing was about 20 runs, 500 minutes, a day. When it fires the hub calls
  `POST repos/{repo}/actions/workflows/tests.yml/dispatches` with `ref: main`, and GitHub runs the newest
  commit. The repo's workflow therefore needs `on: workflow_dispatch`, and drops `on: push`, or every
  push still runs too.
- **Docs-only ranges are not run.** At fire time the hub compares the last covered commit with the newest
  push; if every changed file is under `docs/` or `hardware/` or ends in `.md`, it records a skip. The
  push record carries no file list, so this is decided once per window, not per push. A comparison that
  fails runs the tests anyway.
- **`ci_dispatches`** (data-layer migration 00267) holds each decision: `dispatched`, `skipped:…` or
  `failed:<error>`. A failed dispatch is logged as an error (it reaches the responder) and covers
  nothing. On start the hub re-arms each repo from the pushes newer than both its last decision that is
  not a failure and the last run GitHub started on the branch, due when they would have been.
- **The new session is given the range.** A dispatched run covers every push since the last run that
  passed. The hub asks GitHub for the commits between that run's sha and the failed one (compare
  `base...head`) and gives each commit to the first recorded push tip at or after it, so a record that
  arrived late still owns its commits. It reads the failed jobs' log and takes the failing test files
  from it (`failingTests`: unittest `FAIL:`/`ERROR:` lines, a traceback through a `tests/test_*.py`, TAP
  `not ok` lines), and names the push that changed one of them as the place to start. A log that cannot be
  read is logged as an error and the prompt says no failing file is known. With no passing run on record,
  or when the comparison fails, the prompt describes the head commit alone.

## Setup

- **The hook, per machine:** `claude-config/install.sh` sets `git config --global core.hooksPath` to
  `shared/git-hooks`. The other hook names there run the repository's own `.git/hooks`, which that
  setting would otherwise silence. A repository with its own `core.hooksPath` keeps it, and records
  nothing.
- **The token:** `GH_TOKEN` on `jared-status-hub` is a `gh` OAuth token (scopes include `repo`,
  which workflow_dispatch needs). If it is ever replaced, the new one needs `repo` (a fine-grained token:
  Actions read and write, Contents read): `fly secrets set GH_TOKEN="$(gh auth token)" -a jared-status-hub`.
- **The webhook, per repo:** `bin/ci-webhooks` adds it to every JJGantt repo that has workflows, and
  updates one already there. Run it again after giving a repo its first workflow.
