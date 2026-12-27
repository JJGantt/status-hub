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
- A stream recovered after its recorder went silent keeps growing `e.held` (:968, :1004), so the later
  upload is compared against more audio than the recovery used.
- A broken stream is marked sent before the clip's audio is in hand (:397-401; `test/voicelive.test.js:80`
  expects it).
- Recovery state lives ten minutes in memory, so a deploy mid-recording loses it.
- No timeout on the Supabase reads and writes (lib/supa.js), the ffmpeg runs or lib/speech.js:125.
- The second transcriber is awaited for up to its 30 s timeout before a command is enqueued (:522-528).
  Bounding it shortens the path; lengthening anything there needs his approval first.
- routes/conversation.js `seedLog`: when `seedSaved` throws after pushing rows, the `desk_turns` fallback
  seeds on top of them and persists the mix.
- The words said before an interruption (`x-voice-prefix`) are dropped without a line when the clip is
  untranscribed (:578).
- lib/speech.js:68 caps its cache by entries, not bytes. `heldSeconds` re-concatenates every chunk.
- `/api/voice-reset` order of writes (:1486); `/api/voice-inflight` is decremented before `keepClip` ends.
- `sweepAttachments` does not check its deletes; several fallbacks still log with `console.log`
  (:319, :449, :483, :1275, :1366).

**Lists and push**
- APNs tokens Apple answers 410 / `BadDeviceToken` for are never removed (lib/notify.js:88, badge.js:18,
  weightReminder.js:114).
- A failed ledger insert after a delivered push sends it again on the next tick; the retry runs every
  minute with no backoff.
- lib/weightReminder.js:119 claims the day when no device was reached.
- A surf alarm whose item PATCH fails makes a second item on the next decision.
- A snooze across the fall-back hour, the 4am day across a DST change (lib/dates.js), and widgets.js:86
  (`workoutDay` at midnight, not 4am).
- `syncBadge` runs can overlap and land out of order.
- `/api/list-widget` (routes/lists.js:128-141) has no reader.
- Decision for Jared: a timer or alarm put on a scored list earns points when the hub ends it.

**Phone page**
- cards/repos.js `sendWords` (:616) and `sendOrch` (:751): a send that fails after the view was left
  loses the text; a picture still uploading when Send is pressed is dropped (:620, :652, :765).
- settings.js: the panel waits on the network before it shows (:13); a failed save is swallowed and the
  control keeps the new value (:4-11).
- cards/sessions.js:85 rebuilds the list's `innerHTML` on every frame, which can swallow a tap in progress.
- Showing a session waits on the network before anything is drawn (repos.js:204, :832).
- voiceagent.js `makeRecorder` (:584) adds four document listeners per session shown and removes none.
- Two EventSources on `/api/session-stream` (cards/sessions.js:230, cards/repos.js:512).
- A page error raised offline is lost: the beacon has no outbox (shared.js:18, :29, :353).
- handoff.js:212 leaves its long poll for good on a non-200; :194 clears the typed text before it is sent.
- voiceagent.js `sendText` (:1636-1654) clears the whole attach tray, overwrites the box on restore and
  sends no `client_msg_id`; Reset context reports success when the request failed (:1657).
- A failed picture upload in the session composer is not reported (repos.js:968).
- `trace()` in voiceagent.js:338 and `/api/tapdebug` (settings.js:102) are debugging left in.

**Cards and walls**
- cards/todo.js `post()` (:135-149): taps while busy are dropped, Add clears the box before the write, the
  catch is empty, nothing is optimistic; a `pointerdown` listener is added on every `load()` (:177).
- `/alarm` (public/alarm.html) is a separate clock that synthesises its tone and whose STOP completes
  nothing; it should run `alarmclock.js`.
- cards/nutritionlog.js:240-259 commit and delete fail silently; cards/month.js:72-86 prev/next can land
  out of order; wallmode.js:17 holds a second `/api/stream`.
- The day detail is refetched on every status frame; cards/nutrition.js:35 computes pace in the client;
  cards/dayline.js:467 uses the device's date, not the server's.
- cards/music.js heart is not optimistic; cards/guide.js and cards/feeder.js swallow failures.
- cards/logins.js:12 writes `r.machine` unescaped; `esc` in shared.js:649 leaves `'` and `>`.

**Watch app**
- Hub.swift `LogOutbox` (:979-1001): a 4xx answer blocks the queue for good, and `dropFirst(count)` after
  an await can drop lines added meanwhile.
- Chat.swift:532-538: a failed mark-all-read is not retried. StayAwake.swift:93-96: a failed start leaves
  `holding` set. Remote.swift:127: play/pause waits on the hub.
- Sources/WatchWorkout.swift:31-43 posts with `URLSession.shared`, outside the failure reporting.
- No outbox survives the app being killed; `hubPatience` is defined twice; WorkoutHold builds dates in
  the device's zone.
- The alarm and stream fixes of 2026-12-27 (Alarm.swift, Hub.swift `listen`) are in the source and reach
  the watch with the next build.

**iPhone app**
- StatusHubApp.swift: the script message handlers check neither frame nor origin, capture permission is
  granted to any origin, and there is no navigation policy (:661); the cookie the app seeds has no
  `SameSite` (the hub's gate refuses cross-site writes meanwhile).
- The password is never written to the Keychain, so a changed `HUB_PASSWORD` asks again on every device.

**Server, smaller**
- `/api/surf/stream` is public with no cap on the number of connections.
- Sessions routes: findings 5-9 and 11 of the audit were not carried into this list before the session
  ended; a fresh read of routes/sessions.js for start-without-end and unbounded maps is the way back in.

**Docs that no longer match the code**
- README.md:86 and `.github/workflows/ios-check.yml`:65-67: the render-todo command needs
  `Shared/ClientLog.swift`. CLAUDE.md § Checking the Swift compiles: the watchOS widget typecheck needs
  `Shared/Auth.swift`; `TodoView.swift` imports WidgetKit.
- `beginDictation` (VOICE-ON-THE-PHONE.md:17, :29; HUB-INTERNALS:317), the Projects widget
  (HUB-INTERNALS:2143-2150), the repo picker starting a session (ARCHITECTURE:362, :420; SESSIONS.md:124),
  the phone listener (LISTENERS.md:3), `makeListener` (WATCH.md:738), `LitterCard` (HUB-INTERNALS:259),
  `SessionLaunch` (HUB-INTERNALS:1463): none exists in the code.
- CLAUDE.md: `hourW` is 36 in cards/daystrip.js:67, not 26; `.hw-heatstack` is 403px in tv-home.css:302,
  not 359; there is no `PHONE_HEAT_WEEKS` constant.
- Counts: ARCHITECTURE:202 (pages), :169 (panes); WATCH.md:5 (complications), :89; README:76 (widgets).
  ARCHITECTURE:327 (the dedupe key). NOTICE:3 (bodymap path). WATCH.md:1398, :1348.
- Files nothing references: `home.png`, `session.png`, `server/public/alarm.wav`, `server/public/pop.wav`.

**Behaviours with no test**: the 100 ms control tests exist for the session view only
(`test/orchview.test.js`, which fails on a loaded machine); the lists, the nutrition entry actions, the
settings panel, the music and guide panes and the alarm overlay's buttons have none.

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

### Prune dead APNs tokens
Nothing removes a row from `device_tokens` when APNs answers `410 Unregistered`, so a token from a
build that is no longer installed keeps being sent to. Delete a token when APNs answers 410.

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
