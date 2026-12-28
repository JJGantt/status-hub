# Open work — notifications, reminders, surfaces

Running list so nothing gets lost between sessions. Newest context at the top of each item.
Companion to [ARCHITECTURE.md](../ARCHITECTURE.md) and [HUB-INTERNALS.md](HUB-INTERNALS.md).

---

## Proposed, waiting on Jared: a dictation's transcript can silently lose most of its clip

`whisper-large-v3-turbo` (the only model a dictation, `?dry=1`, runs) can return a few words for a clip
full of speech, deterministically, and nothing notices because the result is not empty. Dictation
`e4e290b6` (2026-12-18 04:58 UTC, 31.2 s, -19.6 dB mean, peak -1 dB, clean audio) came back as 10
words, the same on three re-runs; `whisper-large-v3` on the same file returned all ~60 words both times,
as did the Mac's local medium.en. A command is covered by the parallel second opinion (`alt_transcript`); a
dictation is not, so the fragment was typed into the session as the whole message.

**Cause, measured on that clip:** asked for `verbose_json`, turbo returns one segment at 0-3.1 s (an
opening line) and the next at 30.0-31.2 s: it emitted a timestamp jump to the end of the first 30 s
window and skipped everything between. It needs both conditions: the clip trimmed to 29.5 s (one window)
comes back whole, and so does the full clip with its opening 4.5 s removed or muted. So the trigger is a
clip just over 30 s whose first window opens with a short, separate utterance.

**Second case, same night (command `b4e9005f`, 12.2 s, web-quick):** both Groq models dropped the
middle sentence ("It's weird to me that you ran it through multiple times and got that same result",
5-8.6 s, at normal loudness), sending m4a; the same audio as WAV or FLAC came back with it, the Mac's local
medium.en got it, and turbo on that 5 s alone got it. Option C below would NOT catch this one: turbo's
segments run 0.5-7 s and 8.5-12.2 s, with no gap, the missing sentence absorbed into the first.

**Common factor:** The Lighthouse was playing on the bedroom TV for both (from 11:02 PM). The opening of
`e4e290b6` is film dialogue ("All them nuns were Catholics, I tell you", about 30 dB below his voice),
and Whisper, trained on subtitled video, latched onto it as the scene. Of 23 other dictations of 8 s or
more from 12-16 to 12-18, none lost words against a local re-transcription, so the drops cluster with
background speech rather than being routine.

**Option C (preferred for the first case, no added wait on a normal clip):** ask for `verbose_json` instead of `text`, and when
consecutive segments leave a gap of more than ~5 s inside the clip, re-run it on `whisper-large-v3` and
use that (occurrence). Same call, so a normal dictation waits no longer; a caught one waits ~0.5-0.8 s.

A and B below also add a wait to dictation, so per voice-pipeline's latency rule they need his approval:

- **A: second opinion on every dictation**, in parallel, taking the longer reading when the primary has
  under half the other's words (warned as an occurrence). Adds the gap between the two models on every
  dictation: about 0.1-0.6 s by recent `stt_ms` / `stt_alt_ms`.
- **B: only when the primary looks short**: under one word per 2 s of clip on a clip of 8 s or more, call
  `whisper-large-v3` then and use it if it has more words (occurrence). No wait on a normal dictation;
  about 0.4-0.8 s on a suspect one.

---

## Waiting on Jared: what the calorie goal does when the newest days cannot measure maintenance

After a few days without food logged, or with too few weigh-ins, `estimateMaintenance` has no measurement and
the goal drops back to the phase's seed (the maintenance recorded when the goal last changed direction, however
long ago), even with newer measurements in between. It moves today's goal by more than 100 calories, so it is
his to choose:

- **Leave it**: the seed until there are two weeks of logging again.
- **Hold the last measurement**: built and tested on the branch `hold-measured-maintenance`, not merged. The held
  number is one three-week window, and a short window that ends in a dip in weight reads far too high.
- **Hold one measured over a longer window** (proposed, not built): the same, with the held number taken over about
  two months, where one dip counts for less.

**The macros can add up to more than the calories** only when protein and fat at their bodyweight amounts already
pass the goal (`macroTargets`, and its copy `splitMacros` in data-layer `src/health.ts`): carbs stop at 0. That takes
a very deep deficit or a very low manual goal. Protein and fat following bodyweight is his rule, so it is unchanged;
nutrition-track cuts fat to its floor, then protein.

---

## Blocked on the account owner

### Xcode developer-account login is rejected
`Unable to log in with account '<the developer account>'` on any build that needs a **new or updated
provisioning profile**. Existing profiles still work from cache, so ordinary builds succeed — this
only bites when an entitlement changes. A new bundle id does not need it: register it with
`apps/tools/asc.mjs bundle-id` and the CI archive makes its profiles.

**Fix:** Xcode → Settings → Accounts → sign in again.

**What it's gating:**
- **Time Sensitive Notifications** — the only way a normal push breaks through a Focus. The
  capability is *not* available in the App Store Connect API (verified: 28 valid `capabilityType`
  values, none of them this), so it must come from the portal or Xcode. The server **already sends**
  `interruption-level: time-sensitive` on every reminder; iOS ignores it without the entitlement, so
  it starts working the moment the capability exists — no code change. The entitlement line sits in
  `apps/project.yml` as a TODO.

---

## Retire the transitional credentials

- **`X-Owner-Key` on `/api/cg/*`.** The Menu app should send `X-Owner-Token` instead (the change is
  described in HUB-INTERNALS § Auth, the cg paragraph). Once no build in use sends the Anthropic key,
  delete `CG_OWNER_KEY_SHA256` and the `x-owner-key` half of `cgOwner` in `routes/public.js`.

---

## Failed dispatches have no surface yet

The plumbing is done: anything that could not run is kept whole in `desk_dead_letters`, and
`GET /api/failures` + `POST /api/failures/:id/{retry,dismiss}` are live. Nothing renders it — a
saved prompt is currently only visible by asking the API.

What it needs: a row in the sessions pane when the list is non-empty (count + the label or first
words of each), a retry button per entry, and a dismiss. Retry re-dispatches the payload unchanged
and points follow-ups at the new session; it refuses while the machine is still down.

Worth adding at the same time: a push when one is recorded. Failing "loudly" currently means the
spoken reply says so at that moment — which is enough when someone is listening and nothing at all
when the failure comes from a machine dying later.

## Timezone — reminders still assume Eastern

**Logging is already correct** and needs nothing: commit `7672ce4` (data-layer, Jul 4) removed the
hardcoded zone from `now()`/`toEastern()`, and `voice_requests.client_now` threads the requesting
device's own wall clock through. Workouts and nutrition stamp in real local time.

**Reminders are not.** `server/lib/dates.js` has `let TZ = process.env.TZ_DISPLAY || 'America/New_York'`
and `TZ_DISPLAY` is unset on Fly, so it is hardcoded Eastern. That single constant drives:
- `etStringAt()` / `etNowString()` → reminder firing and the badge overdue check
- `lib/weightReminder.js` → the daily weigh-in time
- the 4am eating-day boundary

Consequence: travel and a 4pm reminder fires at 4pm **Eastern**, not 4pm where you are.

**Wanted semantics:** wall-clock. A reminder set for 4pm fires at 4pm *wherever the phone is*,
not at the original absolute instant.

**Approach:** same shape as `client_now` — have the phone report its IANA timezone, persist it
(`app_settings`, or alongside `device_tokens`), and have the hub compare against that instead of the
constant. Falls back to Eastern when unknown.

---

## Deployed on purpose, and meant to come out

### `/api/tapdebug` — the voice button's tap tracer

`routes/settings.js` has a route that logs whatever the client posts to it, and `voiceagent.js` posts every
pointer event and recorder state change to it. It exists because the button's behaviour was only
reproducible on one physical phone, and reading `fly logs -a jared-status-hub | grep tap` is the only way
to see what that device actually did.

The one use left is confirming the Lock Screen / Control Center Record control reaches the web
recorder in the installed build: that control fires `window.__startVoiceCommand()` rather than a
touch, so it logs `start:arming` with **no `pointerdown` in front of it**. Once that is seen, delete
the route and the `trace()` calls.

## Hub Live on the Pi: waiting for the Pi to come back

The Pi has been down since 2026-11-22, so its half of the live Chrome tab (docs/SESSION-TABS.md) is
committed but not installed. The repos arrive by the pull timer; three things do not: write the config
(`bin/chrome-live-config pi`), install the changed unit (`sudo ~/repos/pi-browser/bin/install-services.sh`)
and restart the browser once no session is using it (`sudo systemctl restart pi-browser`). Then check
the hub logs `[live] the pi's browser extension connected`, and write the extension's resident memory into
pi-browser's README.

## Found by the audit of 2026-12-27, not yet fixed

Each is a reading of the code that has not been checked line by line; check it against the code before
changing anything. File and line are as of that day.

**Voice (routes/voice.js)**
- Recovery state lives ten minutes in memory, so a deploy mid-recording loses it.

**Lists and push**
- A snooze that crosses the end of daylight saving (1-2am, once a year) lands on a wall-clock time already
  past, so an alarm rings again at once: `due` carries no offset.
- Decision for Jared: a timer or alarm put on a scored list earns points when the hub ends it.

**Phone page**
- `trace()` in voiceagent.js:338 and `/api/tapdebug` (settings.js:102) are debugging left in.

**Watch app**
- The fixes of 2026-12-27 (Alarm.swift, Hub.swift `listen` and `LogOutbox`, Chat.swift, StayAwake.swift, Remote.swift)
  are in the source and reach the watch with the next build.

**iPhone app**
- StatusHubApp.swift has no navigation policy, and the cookie it seeds has no `SameSite` (the hub's gate
  refuses cross-site writes meanwhile).
- The page-origin check (`HubOrigin.swift`) reaches the phone with the next build.
- The password is never written to the Keychain, so a changed `HUB_PASSWORD` asks again on every device.

**Server, CPU in one go** (looked for after the hub spent about 40 s of CPU between 12:37:20 and 12:38:00 on
2026-12-27, just after a release; not proven to be the cause)
- The likely one is fixed: `pushSessions` (routes/sessions.js) started a build every 150 ms however many were
  still running, each reading every `desk_sessions` row (895, 487 KB, over 0.1 s of CPU on the Mac). It is one
  at a time now. `lib/dates.js` also made a new formatter per call (0.1 ms on the Mac), which the surf
  and message lists did per row; they are kept now.

**Mail**
- imapflow went from 1.0.191 to 1.7.8 while Apple is refusing the iCloud app-specific password, so the new
  version has connected but not yet read a message. Once the password is renewed, send that address one and
  check the hub sees it.

**Watchset, the rep counter page**:
- The view layer's presses (Start, Stop, Discard, + / −, ✕) are tested at the session loop and the queues
  (`SessionCore`), not on the screen; there is no watch UI test here.
- The app killed in the middle of a set loses that set: motion is held in memory until the set closes. Stop also
  leaves out up to the last 200 ms of samples.
- Found by a reading of the code on 2026-12-27, none reproduced; the first three sit together in the watch app:
  - `apps/Watch/WorkoutHold.swift` `saw()`: a workout session lost while counting is taken again only if a set was logged
    in the last 10 minutes. When the app comes to the front with `captureHeld` and no session, call `start`.
  - `CaptureManager.swift`: CoreMotion's error is discarded and nothing notices that samples stopped, so the page
    stays on "watching" and counts nothing. Send it, and a run that drains no samples, through `WatchsetHost.fail`.
  - `WorkoutHold.swift` `stop()` and `begin()` set `holding` after an await whatever happened meanwhile, so Stop then
    Start can show NOT PROTECTED while held, or the reverse. Set it from `session != nil`. This file has no tests.
  - A crash mid-workout: nothing recovers the session (`handleActiveWorkoutRecovery` is not implemented) and nothing
    reports that counting ended without a Stop.
  - `SessionCore/UploadQueue.swift` `flush()`: after a 401 or 5xx every waiting recording is sent again on each stream
    frame. End the round and wait longer each time, as `ReportQueue` does.
  - The counter package's `SessionMachine.ingest`: samples resuming more than 4 minutes later drop the window but keep
    the count, so a finished set can be thrown away. Close the old set first; then move the pin in `Package.swift`.
- A session nobody stops holds the workout and the 100 Hz motion stream until the battery goes. Whether it should
  end by itself is a product decision.
- First real workout on a build with the report queue: a set done in airplane mode appears once, as the exercise
  armed at the time, when the connection returns.

## Not started

### Phone and watch keep working while Supabase is down (Fly carries it)
Agreed with Jared 2026-12-05 after the 4-hour database outage (health #1087): a Supabase outage
takes down session starts, voice commands and replies from the phone and watch, because every path
goes through a Supabase row. Fly is reachable from the hub without Supabase, so Fly carries all of it
until Supabase is back. The Mac and the Pi cannot be reached without Supabase rows, so they take no
work during an outage.

1. **Start and follow-up:** when the hub's `desk_commands` write fails, it wakes fly-desk (`/wake`,
   `lib/failover.js` already does) and posts the command straight to a new fly-desk endpoint, modelled
   on its `POST /incident` (voice-pipeline `fly-desk/README.md` § Incident runs), which launches the
   session without reading Supabase.
2. **Voice commands:** the voice server (`jared-voice`) whose `voice_requests` insert fails posts the
   request straight to `jared-voice-worker` over HTTPS instead of leaving it for a claim.
3. **Replies:** fly-desk and the Fly voice worker post each reply to the hub directly; the hub pushes
   it to the phone and watch over the connections they already hold (SSE), and to APNs.
4. **Writes held for later:** anything a session or the worker would write (a set, a meal, a list
   item) goes to an append-only file on the Fly volume, replayed into Supabase in order once it
   answers, each replay reported. Reads come from the newest backup (`data-layer/backup.sh`, daily, on
   the Mac and the Pi) only if a fresh copy is put on Fly; otherwise a read says the data is offline.
5. **Session history:** the conversation held on Fly is written into `desk_sessions` / `desk_turns`
   on recovery, so the session list has no gap.
6. **Tests:** each fallback with Supabase stubbed to fail (the write fails, the direct path is taken,
   the reply reaches a stub phone, the held writes replay in order once Supabase answers).

The reverse case, Fly down with Supabase up, is not covered: the hub and the voice server are Fly
apps, so the phone and watch have nothing to reach.


### Sleep: prove it on the phone, then use it (built 2026-10-30, builds 139/140)
`docs/SLEEP.md`. Nothing has run on the device yet. After installing: allow Sleep on the Health sheet,
then check `sleep_samples` fills (the first run backfills the whole history in 500-sample pages) and
that a new night arrives the morning after via background delivery, with no app open. The endpoint
has never taken a real post. Then the intended uses: history, trends, a morning summary. A live
"fell asleep" signal is dropped (see Dropped).

### Watch speak mode: first real test (built 2026-10-30, build 140)
`docs/WATCH.md` § Speak mode. Untested on the wrist. Check: the hold toggles with the haptic and the
white glyph; a reply is read wrist-down with the screen off; a reply to a session sent from the watch
is read while another page is showing; the `<speak-mode>` note never shows on the phone, wall or
watch; replies actually come back shorter; and how fast the battery goes with it on.

### Inbox ✕ and session rows: first real test (built 2026-11-05, build 180)
`docs/WATCH.md` § The inbox. Check on the watch: the ✕ on an open answer returns to the list at the
place it was left and does not start a recording; a teal row opens that session on the sessions page;
on the phone a teal row closes the sheet and opens the session view.

### Unread answers and their push: first real test (built 2026-10-29, build 138)
`docs/WATCH.md` § The inbox. Nothing has run on the devices yet; the first flagged answer is the
test. Check: the push arrives titled with the question; it is dropped unshown on the watch with home in
front and the wrist up (`answer-push` in the watch log), which is unproven for a notification the phone
forwards; a swipe on the watch reaches the app through `customDismissAction` and clears the amber dot;
a tap lands home on the answer. Reading an answer on the watch leaves its notification in Notification
Center; nothing removes it yet.

### Live mic: two-way audio (on hold)

Watch to phone as well, with a switch per direction on both devices. Both microphones are already on
during a stream, so the hub would gate what it forwards rather than either device starting the other's
mic. Open questions before building: echo when both directions play (needs voice processing on the
phone, which also thins the room sound), and whether a streamed upload from the watch works or it has to
post a chunk every quarter second.

### Live mic: hear what voice processing cuts

Before deciding whether the live mic gets a Voice mode, hear exactly what Apple's voice processing
removes. Voice mode would sit beside Room (docs/LIVE-MIC.md § Room, not voice). Record the same scene both ways
(`.default` vs `.voiceChat` / `setVoiceProcessingEnabled(true)` on the input node) on the phone and on
the watch, and play them side by side. Check first whether the input node's voice processing is
available on watchOS at all.

### Capture the surf forecast more often, and keep one capture a day old

Both come out of the backtest in `docs/ALARMS.md` that rejected the wind-upgrade rule, and both matter
whatever is built on top of the forecast.

Captures are a median **8 hours** apart (p90 16 h, max 45.7 h), so the forecast the alarm decides on at
5am is a median **14.5 hours old in June-August** — from the previous afternoon. Nothing clever
downstream recovers that; capturing on a tighter cadence is the largest single improvement available to
the alarm.

Separately, nothing here ever scores a morning against a SETTLED rating. The last capture covering an
hour lands a median 7.5 hours after it, and 26% of hours whose last capture says Fair did not say Fair
in the one before — so "Surfline revised it to Fair" can be a flip that flips back. Keeping a capture
at least 24 hours after each hour would give a stable label to measure any future rule against; today
there is exactly one such hour in 2520.

`surf-report` owns the capture schedule.

### Confirm the iPhone honours the recorder's bitrate

The phone clip that overflowed Groq's cap arrived at ~1,500 kbps; desktop WebKit records the same
setup at ~224 kbps, so something about the iPhone's recorder is different and it has not been
measured. The recorder now asks for 96 kbps (`VOICE_BPS`). Read the next phone clip's line in
`fly logs -a jared-status-hub | grep voice-command`: roughly 100-120 kbps means the setting is
honoured; ~1,500 means Safari ignores it and only the server's re-encode (`lib/transcribe.js`) is
keeping long commands working — then the cause on the phone is still open.

### Countdown on the red always-on border

The footer's red border (`cards/routing.js`, from `wake` in `routingConfig()`) means only "always-on
is off". It cannot tell the auto-brake from a manual off, and it says nothing about when the brake
releases. Wanted: the time remaining shown on it.

Once the worker persists its release time (voice-pipeline `docs/TODO.md`, "Countdown on the red
blocked state"), `routingConfig()` ships `braked` plus that time. The settings refresh already
delivers it, and `routing.js` paints the countdown. Do not compute it here from `voice_presence`:
the thresholds would drift from the worker's, and realtime on that table fires on every voice match.
Any wording beyond the bare time is the owner's to write.

### Surf grid guides vanish over the white 0-1 ft band

The noon, 6a/6p and now lines are white, so they disappear over a white 0-1 ft cell and are faint
over the pale 1-2 ft blue. The size ramp was just rebuilt (white, then OKLCH-even blues); the guide
ink over the light end has not been decided.

### Task band — tuning, and the surfaces it has not reached

The scoring itself is built and live (`lib/score.js`, data-layer `00085`-`00087`; how it works is in
[HUB-INTERNALS.md](HUB-INTERNALS.md) §4 and §6). What is left:

- **The constants have been checked against real use once.** `TASK_RATE` is 4, set from a measured
  real rate of 2.1-2.7 units/day: 8 leaves the band under 15% on ordinary days and 2.5 parks it near
  full. It wants the same check after another week. The late-completion curve and the drain rate
  are in the same block and have not been re-measured against real days at all.
- **What happens below empty is undecided.** The level floors at zero today, so a badly neglected
  week and a catastrophically neglected one look the same once the band is drained. Whether that
  should carry a further consequence — bleeding into the other bands, or a separate marker — is
  deliberately open, not overlooked.
- **`important` is score-only.** It does not change the push. Deliberate for now.
- **There is no "important appointment".** `priority` is one axis carrying important / normal /
  exempt, because it is one choice made once at scheduling time. Wanting both would mean a second
  column, not a fourth value.
- **The day timeline's spine always spans at least 7a-10p** on the calendar wall and the phone
  (`routes/lists.js`, the `loT`/`hiT` bounds; it widens for earlier or later items, and the home wall's dial
  uses a rolling window around now instead), so a day whose items span 1p-5p spends twelve rows on
  nothing. Fitting the window to the content (plus padding around now) would give every hour more
  room, but it changes what the column means and should be its own decision.
- **Completed items are kept forever.** Only deleted ones are purged (30 days). If the calendar ever
  gets heavy, the fix is to bound what the calendar QUERIES, not to start deleting history.
- **Series editing is all-or-nothing.** `remove_from_list` with `series` clears what is left; there
  is no "make it every other day instead" short of clearing and re-adding.
- **Nothing tops a series up.** A month-long daily item simply runs out, which is a re-up prompt
  rather than a failure — but if it turns out to be annoying, the fix is a horizon reminder, not a
  background job that quietly extends lists forever.

### The Pi / TV wall second mode
Partly landed as two of the walls: the sessions wall (`/tv-session-focus`) is where a long answer
can actually be read, and the calendar wall (`/tv-calendar`) puts every dated item on the TV. Still
open from the original request: *undated* lists and general text on a wall, and the **automatic**
mode entry — switching when a turn used only read tools and no write tools ("this was a question,
not an action"). Today switching is explicit voice only (`set_wall`).

Undated items include notes (data-layer 00092): list items whose `text` is a paragraph
rather than a line. So this is not a wall of one-liners, and whatever draws it has to decide what a
long body does at TV distance.

Also queued: condense the standard wall into a denser
default that includes calendar components, and slim the rings/health bar on the non-standard walls —
they stay on every wall, but smaller.

### Sounds for the other notification kinds
Only the reminder bell (`apps/Sounds/reminder.caf`) was auditioned and chosen. Weight reminders and
voice acks still use the system default. `NOTIFY_STYLE` in `server/routes/notify.js` is where a kind's sound
is declared; the file must be bundled in the app or iOS silently falls back.

---

## Dropped (deliberately, not forgotten)

- **Live "fell asleep" signal from the watch.** Apple writes a night's sleep stages only after
  waking, and the only live route is the watch app in workout mode reading heart rate all evening
  plus a Sleep Focus automation to start it. Not built unless Apple exposes it cleanly.
- **Sub-minute look-ahead scheduler.** The alarm ringers hold their own timers to the
  second, and for plain push reminders a 60s scan is fine.
- **Live Activities** — deprioritised. Worth knowing if it comes back: 8h hard cap
  (~12h with the stale period), so it can never be a permanent display; and the target phone (**iPhone 12 Pro Max**)
  **has no Dynamic Island**, so it would be Lock Screen only. Best fit is a countdown *timer*; second
  best is a single "N overdue" card. Needs push-to-start since reminders fire with the app closed.

## Failures the hub does not report yet

- **Stream handlers swallow a parse error and lose that update**: `cards/sessions.js`, `cards/repos.js`,
  `pages/tv-sidebar.js`, `cards/dayline.js`, `alarmpage.js`. An event cut off by a reset connection breaks the
  first one after it. One place to cure it: `shared.js` `openStream` opens a new EventSource on such an error, and says so.
- **A clip the phone kept is never resent when the app is not opened again**, and nothing says one is waiting.
- **A span of the watch's log that never arrives** leaves no trace. A counter on each line would show the gap.
- **The restaurant watch app's last failures** (`orders_failed`, `voice_transcribe_failed`) go only to `app_logs`,
  which nothing reads.
- **A turn doubled in a session's thread** (`routes/conversation.js`): report a prompt whose `cmd` is already there.
- **The phone page resting part way off home** (`phone-home.js`): check `scrollLeft` once the scroll settles.
