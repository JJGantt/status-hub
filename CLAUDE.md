# Working in status-hub

## Server computes, clients render

Every derived display value — pace fills, colours, labels, maintenance math, gauge geometry — is
computed in `server/lib/` (the dashboard build is `lib/dashboard.js`) and shipped in the payload. The cards
(`server/public/`) and the Swift widgets only paint. Deriving a value in a client is how two
surfaces start disagreeing about the same number.

## Errors are logged as errors

`lib/report.js` (a copy of health/responder's reporter, installed on the first lines of server.js) sends
every uncaught exception, unhandled rejection and `console.error` to the ops responder, and each new
incident there starts an agent. `console.log` is invisible to it, and so is `.catch(() => {})`. A caught
failure is logged with `console.error`, a working fallback included; only genuine noise (a temp file
already gone, a write to a socket that has closed) stays quiet. Every 5xx a route answers is reported
by the hook in `lib/httpfail.js`; a handler that caught the exception answers with `fail(res, e)` so
the stack goes with it (HUB-INTERNALS § 6f). Page errors arrive through `/api/clientlog` as `ev: 'error'` lines
(`public/shared.js`) and are reported as the client's. The hub's heartbeat rides `dueTick`.

## Pushing does not deploy

Run `server/deploy.sh` from whichever machine changed the code. It ships HEAD, exported from git, never
the working tree, so commit first: uncommitted edits (yours or another session's) do not go live. It
then polls `/healthz`,
which returns `ok <7-char sha>` from the `COMMIT` stamped in at deploy time — that check is the only
thing separating "shipped" from "silently didn't". `.github/workflows/` is iOS-only; nothing there
touches the server. `fly.toml` lives in `server/`, which is also the build context.

Deploy every push that changes anything under `server/` other than `test/` and `tools/` (not in the image), a
comment included: the Pi's drift check compares the rest of `server/` at the live commit with origin/main, and
one left undeployed opens an incident.

`Dockerfile` copies all of `server/` except what `.dockerignore` lists (dependencies, the generated
bundle, tests, dev tools, deploy files). Anything that must not ship goes there.

It also **builds the client** (`npm run build`, esbuild) before pruning dev dependencies, because
`public/dist` is generated and not committed. Nothing has to be rebuilt by hand before deploying, and
a bundle cannot be stale against the source it shipped with. Locally, `npm run build` once before
`npm start`.

    curl -s https://jared-status-hub.fly.dev/healthz     # ok <sha>

`deploy.sh` builds the image first, then **waits while any microphone is recording a command**
(`voice_muted` = 1, read with the linked `supabase` CLI) **or a clip is still uploading**
(`GET /api/voice-inflight`), up to ten minutes, and only then releases: a deploy restarts the hub,
which cuts off an upload in flight, and makes every open page reload, which loses a clip mid-sentence
on a bundle older than `safeReload`.

## A route's router is its auth

Every route is on `gated` (behind the auth gate) or `pub` (anyone), and nothing else decides it.
Public: `/healthz`, `/login`, `/privacy`, `/terms`, the Search Console verification file named by
`GSC_VERIFICATION`, the restaurant watch app's `/api/cg/*` routes (which check their own owner
token), the surf app's page, assets and `/api/surf/live|stream|history`, GitHub's CI webhook
`/api/ci/github` (authenticated by its HMAC signature, `docs/CI.md`), the webhooks authenticated by a
secret path segment (`/api/switchbot/:token`, `/api/gmail/push/:token`, `/api/withings/notify/:token`,
`/api/lobby/opened|started/:nonce/:path`), Withings' OAuth redirect `/api/withings/callback` (checked by
its signed state) and a report shared by link, `/shared/:token`. The list in `test/auth.test.js` is the
one that cannot go stale. Putting a route on `pub` fails `npm test` until its path is added to the
public list in `test/auth.test.js`, which is the point: it has to be a decision.

A WebSocket upgrade never reaches a router, so each one checks the caller itself with
`auth.upgradeRefusal(req)` before accepting (`lib/livemic.js`, `/api/live/view` in `routes/tabs.js`): the
same answer the gate gives, wrong guesses counted against the same budget.

**A write that rides the cookie must come from the hub's own pages.** The gate answers 403 to any
request other than GET/HEAD/OPTIONS that is authenticated by the cookie and says it comes from another
site (`Sec-Fetch-Site: cross-site`, or an `Origin` whose host is not the hub's). A caller with
`X-Hub-Token` is not a browser and is let through. Form bodies are parsed only on `POST /login`, so an
HTML form posted to a JSON route carries no fields.

The legal pages and the verification file are deliberately public: Google fetches them as an
anonymous crawler while verifying the domain and reviewing the OAuth app, and behind the gate it
gets the login page instead. They exist because publishing that OAuth app to production is what
stops Google revoking the Gmail refresh token every 7 days.

## The day starts at 4am, in `TZ_DISPLAY`

Use `lib/dates.js` (`localDate`, `nutritionWindow`, `dayBucketOf`) — never
`new Date().toISOString().slice(0,10)`. Every nutrition figure is scoped to a 4am-origin day
rendered in one display timezone (default America/New_York); a UTC date puts a late meal on the
wrong day.

## A wait on a voice command is approved by Jared before it is built

Anything new between the end of a recording and its upload (a location fix, a lookup, an extra request) is
proposed to Jared with what it costs, and built only once he approves. The default is to gather what a
command could use when the app opens or while the user speaks, or have the worker fetch it later. The rule
is voice-pipeline `CLAUDE.md` § Adding latency to a voice command needs Jared's approval first.

## `apps/StatusHub.xcodeproj` is generated

It is committed, but XcodeGen rewrites it from `apps/project.yml`. Edit `project.yml` and run
`xcodegen generate`; anything changed in Xcode's project editor is lost at the next generate.

## A build signed for development cannot receive push

A build signed with an Apple Development identity carries `aps-environment: development` and
registers a **sandbox** APNs token — which the hub, sending to the production gateway, answers with
`BadDeviceToken`. So a build meant to receive real notifications has to be signed for DISTRIBUTION.
The distribution certificate is in this repo's GitHub secrets (`ios-adhoc.yml`, `ios-testflight.yml`) and,
on this Mac, in `signing.keychain` (claude-config `mac/bin/signing-keychain`): `apps/tools/testflight.sh`
archives with the login keychain's development identity, and the export signs with that local distribution
identity whenever one is present, so it must be one codesign can use without a prompt.

**The build machines sign with one permanent development certificate** (secrets `IOS_DEV_P12` /
`IOS_DEV_P12_PASSWORD`),
imported beside the distribution one in both iOS workflows. Without a development identity in the
runner's keychain, automatic signing creates a new certificate on every run and the runner discards
its key; ten of those filled the account and every archive then failed with "maximum number of
certificates". It lasts a year: when it expires, make a new one and replace both secrets — never let
Xcode mint them again.

**Ship to the phone through TestFlight, and build it on the Mac.**

    apps/tools/testflight.sh        # archive, sign, upload, a few minutes

This Mac has the device platforms, a development identity in the login keychain and the App Store
Connect API key, which is all cloud distribution signing asks for, so it needs nothing from GitHub.
**A session ON the Mac runs it directly**: a background Bash task with the sandbox disabled (the script
reads the App Store Connect key from outside the repo, which the sandbox blocks). The development identity signs from the login keychain; the
distribution identity the export needs signs from `signing.keychain`, which the script unlocks itself
(claude-config `mac/bin/signing-keychain`), so nothing else is needed — never open a Terminal window for it.
**A session on the Pi moves itself to the Mac** with the data MCP's `transfer_session` (its own id is `$HUB_SESSION_ID`,
machine `mac`) and runs the script there as above; the move restarts its turn on the Mac with the whole
conversation. Over plain SSH the archive compiles and then fails at CodeSign with
`errSecInternalComponent`, because an SSH login cannot use the login keychain; do not drive Terminal
over SSH to get round it. **`ios-testflight.yml` is the fallback, for when the Mac is unavailable** —
macOS runners bill at a 10x multiplier. It builds on GitHub's `xcode-27` image (the only one with the iOS 27 SDK); this Mac's Xcode 26.6 builds with the iOS 26.5 SDK, which
App Store Connect accepts with a warning mail (ITMS-90725) until April 2027 and refuses after, so the Mac needs Xcode 27
by then.

The build number comes from TestFlight itself (`asc.mjs next-build`, one past the highest), floored by
a local mark file, because Apple does not list a build for some minutes after it is uploaded and the
API's answer alone can hand back a number that is already taken.

**Apple caps uploads per app at about 20 a day** (21 were accepted in a rolling 24 hours, and the
next was refused with `Upload limit reached. The upload limit for your
application has been reached. Please wait 1 day and try again.` (iris-code 90382)). It is a ROLLING
window, so slots come back one at a time, 24 hours after each upload — the times are in
`/v1/builds?filter[app]=…&fields[builds]=uploadedDate`. While it is closed, an Ad Hoc build installs
straight to the phone with `xcrun devicectl device install app` (that build is distribution-signed, so
push still works), which the cap does not touch.

TestFlight installs over the air; an Ad Hoc `.ipa` has to be pushed from the Mac with `devicectl`, so
it needs the phone on the Mac's network. The App Store Connect app is "JaredHub" (id `6805268657`)
and its internal group `internal_main` receives every build; without a group an upload reaches no one.

## Checking the Swift compiles, on this Mac

Xcode 26.6 here has the iOS and watchOS **device platforms**: surf-app builds for
`generic/platform=iOS` and archives for TestFlight on this Mac. Never run `xcodebuild -downloadPlatform`
— it pulls the multi-GB simulator runtime, and this disk has about 6GB free; a missing platform comes
from Xcode → Settings → Components.

When a watchOS simulator runtime is installed (`xcrun simctl list runtimes`), the watch app and its
extension build for the simulator with no signing, which proves the Info.plist, assets, embedding and
App Intents metadata as well as the code:

    cd apps
    xcodebuild -project StatusHub.xcodeproj -scheme StatusHubWatch -destination 'generic/platform=watchOS Simulator' build

Without a runtime, a watchOS build fails in `actool` on the asset catalog; type-check against the
SDKs instead, which are always installed:

    xcrun -sdk iphoneos swiftc -typecheck -target arm64-apple-ios18.0 -D HUB_APP Sources/*.swift Shared/*.swift
    P=$(ls -d ~/Library/Developer/Xcode/DerivedData/StatusHub-*/Build/Products/Debug-watchsimulator)   # the built Watchset module
    xcrun -sdk watchsimulator swiftc -typecheck -parse-as-library -swift-version 5 -target arm64-apple-watchos11.0-simulator -I $P -F $P -D WATCH_APP Watch/*.swift WatchWidgets/RecordIntent.swift WatchWidgets/HubToken.swift WatchWidgets/DoorAPI.swift Shared/Auth.swift Shared/LocationTrail.swift Controls/RingsView.swift
    xcrun -sdk watchos swiftc -typecheck -parse-as-library -swift-version 5 -target arm64-apple-watchos11.0 WatchWidgets/*.swift

The iOS app's assets, Info.plists and embedding are only proven by an archive (`apps/tools/testflight.sh`, or CI).

## A new bundle id is registered first, then archived on CI

Register a new target's bundle id with `node apps/tools/asc.mjs bundle-id <identifier> <name>`
before its first archive; the CI archive's automatic signing then makes its Ad Hoc and App Store
profiles. It does NOT register a missing id itself — it picks a profile it cannot find and the
archive fails with "Build input file cannot be found: …mobileprovision".

Still blocked by the rejected Xcode login: capabilities the ASC API cannot enable (Time Sensitive
Notifications — `docs/TODO.md` § Blocked on the account owner) and App Groups. A new iOS widget still goes into
the existing `StatusHubControls` bundle (the `WidgetBundle` at the bottom of
`apps/Controls/RecordControl.swift`); a widget and its button intents share `UserDefaults.standard`,
since they are one process already.

## Alarms: the TV and the hub page, mirrored

`docs/ALARMS.md` is the whole picture — the mirror rule, the surf scenario end to end, and what has
to be true the night before. An alarm rings on the TV (`tv-ring` on the Pi), on any open hub page and
in the watch app while it is open, and all of them apply one rule: past its moment and still in the
feed means ringing. STOP anywhere completes the item and silences every one; SNOOZE moves its moment
nine minutes on. Both are on the alarm's notification too (the `ALARM` category).
A TIMER is the gentle tier: the same ring with a STOP bar in place of the full overlay, and the hub completes
it about ten seconds after its moment (`endTimers`), which ends it everywhere at once. Whatever rings shows a STOP.

**iOS holds the alarms on the phone** (AlarmKit, `apps/Sources/AlarmSync.swift`), so an ordinary alarm rings with
the app closed; its Stop and Snooze change the item like every other. A timer and a surf alarm still to be decided
are left out, because the push that would stop or move one on a sleeping phone is rationed and refused: those ring on
the phone only while the app is open, which overnight means Guided Access. In Guided Access iOS holds none and the
page rings, so anything Guided Access suppresses is unusable there, which is why the alarm is an audio
FILE: Web Audio is silenced inside a session.

## The hub page IS the alarm clock

`public/alarmclock.js`, imported by `pages/phone-home.js`, `pages/index.js` and the four wall pages
(where it is the overlay only — the TV's sound is `tv-ring` on the Pi, `docs/ALARMS.md`). It holds a LOCAL
timer to the next `alarm`-marked item from `/api/due-widget` and plays `alarm.m4a` on a loop when it
arrives, so nothing has to be delivered at the moment itself.

A page already open needs nothing delivered at the moment itself, which is the whole reason it is the
phone's ringer whenever iOS is not holding the alarm (`docs/ALARMS.md` § The phone holds its alarms): a push to a
sleeping phone is rationed and refused.

**On the hub's own page, not a page of its own.** A standalone `/alarm` was the obvious build and the
wrong one: the iOS app loads `/`, so a separate URL is a thing to remember to open on exactly the
night it matters. `/alarm` (`public/alarm.html`, `alarmpage.js`) is for a spare device left open: a large
clock, the next alarm and a countdown around the same `alarmclock.js`, so its sound, STOP and SNOOZE are this one's.

These are load-bearing rather than decoration, and each is a way it quietly stops being an
alarm:

- **The first touch arms the sound.** iOS will not let a page make noise until a gesture has
  authorised the `AudioContext`, so it is built on the first `pointerdown`/`touchstart`/`keydown`
  the page receives. No button to press: a page that needs arming and does not say so fails exactly
  once, at 4am.
- **GUIDED ACCESS SILENCES WEB AUDIO AND ALLOWS A MEDIA ELEMENT.** Measured on the device with the
  ringer on: inside a session `<audio>` plays and an oscillator makes no sound at all. That is why
  the alarm is a FILE (`alarm.m4a`, a 2s two-tone loop) and not synthesised — an alarm built on
  oscillators flashes on screen, reports `running`, schedules its beeps and is silent. Web Audio stays only as the fallback when the element refuses to play.
- **A RUNNING AUDIOCONTEXT IS NOT AUDIBLE SOUND**, so every signal the page can see says it is
  working while nothing is heard. `media.readyState` rides in the beacon next to
  the context state, because the element having its bytes is the half that actually predicts noise.
- **`nativeAudio()`** asks the native side for a `.playback` session for the duration of the ring
  (`alarmAudio` in `StatusHubApp.swift`) and gives it back on stop — restoring the category it found,
  not just deactivating, because `.playback` cannot record
  and the voice features need the microphone. That covers the mute switch, which is a different
  failure from the Guided Access one. In a plain browser there is no session to claim and it no-ops.
- **The wake lock is the mechanism, not a nicety.** A locked phone does not run timers on any
  schedule worth betting a morning on. iOS drops the lock on every visibility change, so it is
  re-taken on `visibilitychange` rather than taken once.
- **The timer re-arms in steps.** `setTimeout` is capped and drifts across hours, so only the final
  short hop under a minute is the real one.
- **It rides `hub:stream`, not its own EventSource.** `core.js` dispatches that after every render,
  which is how a change made at 4am reaches an already-open page with no push involved. A second
  EventSource on one phone is a mistake. The two-minute reload behind it is the
  backstop for a socket gone deaf while still looking open.
- **Ringing is a state of the feed.** Past its moment and still in the feed means ringing, here and
  on the TV alike, whenever either one looks — so opening the app mid-ring joins the TV's ring, and
  its STOP silences both. There is no grace window on starting a ring; `docs/ALARMS.md` § The TV and
  the page are a mirror.
- **The ring is unbounded, and STOP completes the item.** An alarm that gives up is not an alarm.
  The feed is the state: STOP posts the completion, the item leaves the feed, and every surface
  ringing it stops together. Clearing it anywhere else ends the noise the same way, and so does a
  SNOOZE, which leaves it in the feed with its moment moved on. The overlay also reloads on
  `hub:lists`, which lands with the TV's stop where the status frame can lag it by tens of seconds. `closeExempt`
  never closes an alarm item, since that would end the ring in the minute it starts.

## An alarm notifies too, once

`dueTick` sends an alarm item's notification like any dated item's: one banner at its moment, never
repeated. The TV and the open page are what make noise; the notification is the layer under them,
and a redundant one costs a buzz where a missing one costs the morning. Repeating is the ringers' job
alone — a notification that re-fires every minute is a second alarm nobody asked for.

## Widget drawing files stay WidgetKit-free

`Controls/RingsView.swift`, `TodoView.swift` and `ReposView.swift` import no WidgetKit into their drawing (`TodoView` uses it only to nudge a redraw), so
`apps/tools/render-*.swift` compiles them standalone and writes PNGs at real device point sizes.
Importing WidgetKit there costs the whole iterate-without-a-device loop.

## A dated item with a past `due` pushes to the phone within seconds

A `list_items` write makes `dueTick` re-read within a second, and it app-pushes anything overdue. So inserting a test item with a due time
in the past does not simulate an overdue item — it **sends a real notification** to the owner's
phone with fake content, and there is no way to unsend it.

Test the scoring instead of the database. `lib/score.js` is pure — `tasksScore`, `completionValue`
and `taskDeadline` take plain objects and a `nowLocal` string, so every state (overdue, in grace,
late, drained to zero) is reachable with no rows at all. When a row genuinely is needed, give it a
**future** due and set `completed_at` or `deleted` directly rather than letting its moment pass.

Clearing up afterwards means the item AND its ledger row: `notifications.dedupe_key` keeps a
`reminder:<id>:<due>` entry per delivery, and deleting the item leaves that behind.

## Do not rename the reminder dedupe key

`reminder:<id>:<due>` in `notifications.dedupe_key`. Item ids were preserved through the
reminders→`list_items` merge precisely so already-written ledger rows still match; a new key re-fires
every item that was already delivered.

## Reports and HTML tabs are the hub's Artifacts: model-written pages, scripts and all, no deploy

A session publishes a page with the data MCP's `publish_report` (or `session_tab` html) and it is live
the moment the row is written. **A page a session made for Jared to look at goes there, never into
`public/`**: a committed static file needs a deploy and runs as the hub. The page's scripts run, from
inline or three CDNs, under `lib/untrusted.js`'s `PAGE_CSP`: a sandbox with no `allow-same-origin` (an
opaque origin, so no cookie and no reading the hub) and a `connect-src` that names no hub URL. Those
two are the only things between that markup and an origin already authenticated as the owner; never
add `allow-same-origin` or `'self'`. HUB-INTERNALS § The CSP is load-bearing.

## There are four walls, and the default is the one being molded

`public/tv-home.html` (`/tv`) is the **home wall — the default, and what the TV is showing**.
The shared frame (status strip · rings · health bar · footer · voice column) around four columns:
today's day column, the six days after it, the weekly weigh-in plot over the three heat maps stacked
with the strip that belongs to each (nutrition totals vs target, the rest/session clocks, surf), and
the shown session's last answer. `tv-home.js` + `tv-home.css` are its own; everything else on it is a shared card `core.js`
already paints, which is why the page is mostly markup. This is the one to shape.

Its grid is SIX columns, declared in `tv-home.css` — which means the spans app.css writes for its
five are wrong here and are overridden alongside it: the status strip reaches column 6, the footer
column 7, and the health bar sits in 6. Add a column and those three are what silently misplace.

`public/tv-health.html` (`/tv-health`) is the health wall — the only place nutrition, the muscle map,
the volume bars and the workout heatmap are on one screen, each with the detail panel its heatmap
fills. Too much to glance at from a couch, which is why it is not the default.

`public/tv-session-focus.html` (`/tv-session-focus`) is the sessions wall: always-on, no interaction,
stripped down around the sessions list so it reads across a room and eventually on a watch.

`public/tv-calendar.html` (`/tv-calendar`) is the calendar wall — the shared frame with the freed
middle painted by `tv-calendar.js`: a day timeline plus `calendar_months` months of grid.
Display-only. The phone's interactive calendar is the month in the home page's calendar sheet
(`cards/month.js`); the same module runs standalone at `/calendar` (`public/calendar.html`), not a wall.

Voice picks between them with `set_wall`, which writes `app_settings.wall_mode`; `wallmode.js` maps
that to a path and the kiosk navigates itself, because nothing can reach in and navigate it. Modes
are `standard` (the home wall — `home` is accepted as a second word for it and stored as `standard`),
`health`, `sessions`, `calendar`.

The weigh-in plot above the heat maps is aligned to their week columns, and that alignment is the
whole chart: `cards/weightweeks.js` insets its box by half a column at each end so x runs from the
first column's centre to the last's, all in CSS calc from `--cols` and `--hgap`, which is
also the gap `.heat` draws with (declared once in app.css, overridden on the phone). Its first column is deliberately
blank: the three axis values are written over the left end of the plot, because a gutter for them
would inset the data and being uninset is the entire point.

That is the HORIZONTAL axis. Vertically the drawing is inset by `--wpi`, half a label, at each end,
and that inset is what lets each axis value be centred on the line it names: centred on a line at the
very edge of the 68px slot, the top number would hang over the card's rule and the bottom one over the
first cells of the nutrition map. The label and its line are both placed from the server's `a.y`, so
they cannot drift apart — anchoring an EDGE of the text to the line makes a value sit under its line
and read as the label for the point above it.

It also has no height of its own to spend — the column is exactly full — so the plot's 68px comes
off the heat maps. A cell takes its height from its WIDTH, so squaring them again meant
narrowing the grid by the same proportion: `.hw-heatstack` is a fixed 403px, and the sum behind that
number is in `tv-home.css`. The 65px it frees goes to the muscle column, which is why those figures
are drawn `preserveAspectRatio="none"` — at that width a 36:93 figure no longer fills its box, and
`meet` leaves the other half of the artwork showing beside it.

**A wall drops every label a reader could infer, and this is deliberate.** No month row over the two
week heat maps (`.hmonths` is hidden in `tv-home.css`), no weekday letters over the surf grids and no
hour labels beside them (`onWall()` in `cards/surf.js`). At couch distance a 9-11px string is not
read, and what those said — which end is old, roughly where in the week a column falls — the columns
already say. The guide LINES they named all stay: the line was doing the work, not the word. Two
things keep their numbers, because no colour or placement can carry them: the water temperature and
the weigh-in plot's three values. The markup and the phone are untouched — the month row still paints
in the expanded sheet, and the phone's surf card keeps its weekday letters and its 6a / 12p / 6p
hour labels. Every phone surface carries `body.tv` for the card styling, so `onWall()` tells them
apart by `phonewall` — set by `wall.js` on a wall opened at phone size, and written into the markup
on `phone-home.html`, which is never anything else. Test for `tv` alone and the phone silently loses
its labels too.

**The heat column's bottom card is surf AND weather**, side by side: the surf plots narrowed to the
heat-map width (403px) so their day columns line up with the week columns above, and `cards/weather.js`
in the width that frees, under the muscle figures. The surf columns are not squeezed — the default
window in `/api/surf/history` is three weeks, so a day is still ~18px. On
the phone `wall.js` adopts the whole `.card`, so weather goes with it and the two stack instead
(`app.css` sizes that; `tv-home.css` re-lays them as a row).

The surf grids are ruled the same way, and the ink says what a mark MEANS. **Black is fixed
structure**: a 1px line at each Saturday -> Sunday boundary (Sunday-aligned, like the week columns
above), which is what makes a day countable now that the letters are gone. **White is the hour axis
and now**, graded so the eye always knows which line it is on: the now-line and its crossbar solid,
noon at 70%, 6a and 6p at 35%. There is no rule between the two grids at all — ratings run red
through green and size runs white (0-1 ft) then blues, so the boundary draws itself. The white
guides are invisible over a white 0-1 ft cell; that band is the one place the hour axis drops out. The rain grid beside it follows every one of these rules, because they are one
card describing one week.

**A wall is a FILE, not a mode flag**, so work on one cannot disturb another. They share `core.js` /
`tv.js` / `wall.js` / `wallmode.js` / `cards/*`, so a change to those hits ALL of them; split
whatever needs to differ at the moment it needs to differ. If you are reshaping the default into
something you cannot verify in one pass, copy it to a new file and swap `/` when it is good.

The phone's home page is a file on the same terms: it is NOT a wall and `wallmode.js` never touches
it, but it draws the same cards from the same frame, so a change to `core.js` or `cards/*` reaches
it as well as the four.

Each page loads **one** `<script src="dist/<page>.js">`, built from `public/pages/<page>.js` — which
lists the modules that page runs, in order. **That entry file is where a module is added or removed**;
a new `<script>` tag in the HTML will not load. A new *card* needs nothing, since `core.js` already
imports it and the bundler follows the graph.

**A WALL opened at phone size moves cards out of the shell into its misc pane** (`wall.js`,
`misc-litter-slot`, `misc-surf-slot`) by moving the nearest enclosing `.card`. A card sharing a
`.card` wrapper with its neighbours takes them along: surf has a `.card` of its own inside the home
wall's heat column purely so that adopting it does not carry the whole column into the pane. The
phone's own home page does none of this — it has its own markup and puts each card where it wants
it — so this is about the walls, and about keeping them openable on a phone.

## The phone's home page is not a wall, and it FITS ONE SCREEN

`public/phone-home.html` at `/` — what the iOS app loads. It carries everything the home wall
carries, in portrait, and two constraints shape all of it.

**It is not scaled.** Every other phone view of the hub is a wall: `wall.js` renders the 1920x1080
shell into a fixed 1080-wide canvas and CSS-transforms it down, so on a 393pt phone the scale is
about 0.36 and the wall's 17px label lands at 6px of glass. That is the whole readability problem,
and it is not reflowable — the wall's type is written for a room. `phone-home.css` is laid out at the
phone's own size instead, so a size in it is the size it is read at, and the cards that measure
themselves come out at the sizes their own modules chose for a phone.

**Nothing scrolls vertically** — except the conversation, which is the point of it. `.rows` is the
pane's height LESS the navbar and the home indicator, and it holds that in `height`, not in
`padding-bottom`: `overflow:hidden` clips at the PADDING box, so once the blocks add up to more than
the space, the last of them renders down into that padding and out under the bar. Every
block on it is either a declared height or sized by its own content.
Exactly one takes the leftover: the conversation at the bottom, `flex:1 1 auto`, because it is the
only block here that can spend an arbitrary amount of height — more room is simply more of the
thread. It scrolls by the thread rule below; its height is not settled when the thread first paints
into it, which the rule's resize handling covers. There are no card borders and almost no padding for the same
reason: a rule costs two pixels of height for something the black ground between blocks already says,
and where two things genuinely need separating they get a background instead, which costs nothing.

Its body carries four classes and each does a job. `tv` is the card styling the walls share (black
ground, headings off, the heat maps, the rings, the chips). `phonewall` makes every card take its
phone branch. `homewall` is the 15-week heat window (`HOME_HEAT_WEEKS`), which is the window the
weigh-in plot's columns are built on — a surface drawing that plot has to ask for it. `phonehome` is
this page: it turns the kiosk verdict off whatever the window width, and it is what the CSS hangs on.
It also beats app.css's `body.tv.wallportrait` block on equal specificity, by loading after it.

**What it does differently from the wall, and why:**

- **Today LIES DOWN** (`cards/daystrip.js`) — hours left to right, each item at its own time. The
  dial is the same day standing up, which suits a tall column read across a room; a phone in portrait
  has width and no height, so the axis turns and the day scrolls under a fixed viewport.
- **TWO SCALES ON ONE BAND.** Today is a CLOCK: every hour named, wide enough to read the time off.
  A day at a remove is not a clock — nobody asks where in Saturday something falls, only what is on
  it — so it collapses to a block the width of a few chips, one per lane, with the rest counted at
  its head. At today's scale a distant day costs six hundred pixels to say almost nothing, and
  squeezes today's hours below the width a label needs.
  **Tapping a collapsed day opens it** at today's scale, and tapping it again closes it. One at a
  time, because two full days side by side is most of the strip spent on two days, which is what the
  blocks exist to avoid. The strip runs sixty days out (`ahead=60`): a scroller that stops a week out
  is a week you can reach and nothing beyond it.
- **The RESET button on the navbar** (`hubreset`, broadcast on `window`) leaves the page as a FRESH
  LOAD leaves it, without reloading. Not just scroll: the three heat rails to the newest week, every
  list to its own end, the pane back to home, the surf plots to today, the strip to now with only
  today open, both heat maps' selected day back to today, every expanded nutrition entry closed, the
  muscle sheet and any open section sheet closed, and a session opened over the repos list back to the
  list. An event rather than a call, so whoever owns a piece of that state listens for it and the
  navbar knows none of them — which is also the trap: state added anywhere without a listener is state
  the reset silently leaves behind.
- **The RINGS FOLLOW THE SELECTED DAY.** Tapping a cell on the food heat map points all seven gauges,
  the `2699 / 3060` under each and the deviation in each hole at that day, measured against the goal
  THAT day had: the calorie target is dynamic and the macro split follows that day's bodyweight, so a
  day in July is not judged by today's numbers. `cards/nutritionlog.js` announces the day it has
  loaded (`nutday`) and `cards/nutrition.js` draws it; today is announced too, which is what returns
  the rings to the live clock. A finished day is `frac = 1` — the whole goal was expected, so the arc
  is what was eaten against it, the same math the live tick reaches at the end of the eating window
  rather than a second way of drawing a ring. A map showing today follows the 4am rollover onto the
  new day (`public/dayfollow.js`, both maps); a day picked on purpose stays picked. The mini produce rings move with them, because
  `/api/nutrition-day` rolls that day's own produce; without it three of the seven would report today
  beside a day in August.
- **THE SETS TALLY FOLLOWS THE SELECTED DAY too.** The clock strip's right-hand figure is today's
  `sets_today` until a day is picked on the training map, then that day's total; picking today hands
  it back to the live figure. It reads the count off the cell the map has already drawn
  (`heatCounts` in `cards/workouts.js`), not off the day detail's fetch, so scrubbing moves it with
  the finger instead of a beat behind. The clocks beside it stay live: they are about now. In the
  expanded sheet the total is the day heading (`2026-09-17 · 21 sets`). `#heatinfo` moves into the
  sheet with its `ph-list` class, so the small view's `.heath{display:none}` reaches it there and
  the sheet has to say `display:block` again — the small view has the strip to carry the number, the
  sheet does not.
- **THE INBOX is a dot in the conversation's corner** (`public/inbox.js`, `inbox.css`): amber
  while any flagged answer is unread, gray otherwise, always there. It opens a sheet that stops above
  the navbar, because the navbar's microphone is how a follow-up to an open answer is spoken; while one
  is open the next command from the page carries it as `about` (`setAbout` in voiceagent.js) and
  closes the inbox, so the command and its reply go in line in the thread.
  `docs/WATCH.md` § The inbox is the whole design.
- **Which day it is, is pinned to the left of the strip** and does not scroll with it (`.ds-here`).
  The day names inside the strip sit at their own midnights, so today's is off the left end whenever
  the strip is on now — leaving the page with no date on it anywhere but tomorrow's.
- **The strip keeps going past midnight**, ruled and labelled at each day boundary, which is what
  makes the look-ahead cost nothing here: scroll right and you are in tomorrow. There is no separate
  list of the next six days; one costs a third of the screen to say less.
- **No status strip.** None of the devices changes hour to hour. The litter robot and the feeder are
  the UTILITIES sheet, opened by the navbar button in the slot the calendar used (`expand.js`,
  `util` — it has no summary on the page to tap, so it opens through `openSection`). The mics and the
  routing chips are at the bottom of SETTINGS: `#voicesys` sits hidden in the page and `settings.js`
  moves it into the panel while it is open, so the cards keep rendering on every frame. The routing
  strip's phone sizes in app.css are for a wall scaled to a third, so phone-home.css resizes it there.
- **There is no camera button.** A picture goes through the chat composer's attach button. The photo
  outbox (`hub-photo-outbox`) is only drained, for anything still queued in it.
- **The session panel is the list and nothing else.** No head, no reply: a phone has nowhere to put
  a model's answer, and the wall spends a column on one because it is read word by word from a chair.
- **The voice column is the tail of the thread** (`#ph-conv`), rendered as MARKDOWN. A reply is
  written in markdown, so reading it as plain text collapses every newline and leaves `**bold**` and
  `- ` standing in the prose. `md()` in shared.js covers the part a model actually writes: headings,
  lists, emphasis, code, links, tables, bare URLs — the one renderer the chat sheet and the session
  view use too. EVERY path escapes first — the text is a model's, rendered into an
  origin already authenticated as the owner, so no tag comes from the input; the input is escaped and our
  own patterns put tags around it, and a link is rewritten only when its target is http(s).
  A reply RELAYED FROM A SESSION carries that session's name and the tint the conversation card gives
  it: it is a machine reporting back, not the hub answering. TAPPING IT OPENS THAT SESSION, from this box and from
  the chat sheet (which closes on the way): `data-sess` on the line, and a capture-phase handler beside
  `__showSession` in cards/repos.js, so it wins over this box's own tap into the chat sheet. That handler
  takes `[data-sess]` ANYWHERE on the page, so a surface that opens a session its own way (the inbox, which
  must close first) carries the id under another name, or the session opens behind it. There is no `You` / `Hub` label — THE
  USER'S WORDS ARE DIM AND ON THE RIGHT, hugging their own width, and the hub's are bright and take the
  whole of it, so a thread of short commands and long replies reads as two columns before any of it
  is read. A word in a gutter says the same thing a third time at the cost of that gutter's width on
  every line. The text inside a right-hugged block stays left-aligned: a prompt is not always one
  line, and a ragged left edge is what right-aligning a paragraph costs.
  **THE LOWEST LINE SAYS WHETHER IT IS WORKING.** `onActivity` in voiceagent.js hands every surface
  the frames the activity popup draws — a tool call, a thought between tool calls — and this box keeps the
  NEWEST ONE ONLY, on one clipped line behind a pulsing caret, cleared by the reply or by the run's
  `done`. The session view is where a whole trajectory is listed and read; a stack of tool calls here
  is the whole box. The popup itself is hidden outright on this page (`.ai-act` in phone-home.css) —
  it is a float over a surface that fits exactly, and this line is what replaces it. It never moves
  the box. The caret pulses through dimnesses rather than
  blinking off, because at 9px a hard on/off reads as something failing.
  **EVERY THREAD SCROLLS BY THREE RULES, AND NOTHING ELSE MOVES IT** — this box, the chat sheet and the
  session view, all through `threadScroll` in shared.js, and the watch's home and session pages by the
  same rules (docs/WATCH.md): (1) opening a thread lands on its newest
  message; (2) a new message lands only when the view was FOLLOWING — resting at the very end, or still
  where the page last landed it; (3) everything else — the app coming back from Safari, a resync, an
  edit, older rows loading above — leaves what is on screen where it was. LANDING puts the TOP of the
  message at the top of the box, because a reply is read from its first line; clamped, so a short one
  rests at the end. Opening the chat sheet, a tapped answer notification and the reset button land
  explicitly. While following, a resize of the box (the layout settling, the keyboard) keeps the view
  on what it showed.
  The rules hold only because **a thread is never rebuilt wholesale**: rows carry a `data-key` and are
  updated in place (`syncKeyed`, or the chat sheet's own keyed upserts), and every change runs inside
  `change()`, which puts the first row on screen back at its own height afterwards. A view that sets
  `innerHTML` over the whole thread loses the browser's scroll memory, and restoring it by hand is how
  a dozen special cases (a "came back" flag, a settling window, a reading test) accumulated before.
  A view that wants a new way to move is adding a fourth rule; that is a decision for Jared, not a fix.
  **A LIVE ROW GOES IN BY ITS `created_at`, NEVER AT THE END** (`public/threadorder.js`, the watch's
  `ThreadOrder.swift`): a command's words and its reply reach a page by separate paths in no promised
  order, so appending on arrival draws a reply above the command that asked for it. Both phone views (this
  box and the chat sheet) check what they draw after every change, and a reply above its own command is
  reported as a page error (`thread misordered: …`), once per command.
  **THE JUMP CHEVRON** is the one user-asked move on top of the three: while the newest message's top is
  still below the top of the box, a small chevron sits over the bottom of it, and a tap lands on that
  message the way opening does (following again). At or past that top there is no chevron, and it never
  goes to the very end. It lives in
  `threadScroll` as a SIBLING of the box (`syncKeyed` deletes keyless children), so every thread has it;
  the watch's home and session pages draw the same (`JumpChevron`, docs/WATCH.md).
  **A SPOKEN COMMAND APPEARS BEFORE THE REPLY DOES.** The worker writes the user bubble only
  once a run is over — deliberately, so a wake-word false positive never lands in the thread — so
  nothing in the thread itself marks the gap between speaking and answering. `onPending` in
  voiceagent.js is the conversation card's optimistic bubble for every OTHER view of the thread: three
  dots while a clip is being transcribed, then the transcript in its place, then the real row
  replacing it. Two sources, and both are needed — the upload's own answer is LOCAL (only the
  recording device knows a clip is in the air), while the worker's `working` activity carries the
  transcript to EVERY device, which is what makes a command spoken at the ESP appear here. The
  placeholder comes down on the matching user row or on the reply. A resync takes it down only on its
  user row, found ANYWHERE in the thread rather than as the newest message: with the phone asleep a
  watch command's rows arrive by resync, often behind a later command. Never on an assistant row
  replayed from history. Matching is a prefix, since `working` carries the transcript cut to 240
  characters. A run that reports nothing back drops it after five minutes. A pending frame naming a
  request whose user row is already in the thread is ignored (§ A command in flight in
  docs/HUB-INTERNALS.md), and a row the box already holds is an UPDATE (a label, a read mark) that
  changes in place, never a new line.
  **There is no chat PANE; there is a chat SHEET.** The navbar's keyboard button opens `#ph-chat`
  over the page — the same `ai-shell` markup the walls carry, wired by the same `initCard()` in
  voiceagent.js — with the whole thread, the composer, the mic, the attach tray and Reset context. A
  sheet rather than a pane because it covers whatever is open instead of taking a slot in the swipe
  order, and the whole chat rather than a bare input because composing a reply means seeing what you
  are replying to, which the tail here cannot show with a keyboard over half the screen. It lands on
  the newest line BEFORE the input takes focus: focusing first makes iOS scroll the page to the input
  and the log stays wherever that left it.
- **The two heat maps are STACKED, each a small block at the LEFT of its own section.** Above each
  is its long view (the weigh-in trend, the clocks since the last set); below it is the day itself,
  as a SCROLLING LIST — four nutrition entries, each tapping open to its ingredients, and three
  exercises with their sets. The room for those lists is what the small maps buy.
- **The maps take NO trim, and that is not an oversight.** They scroll, so the box decides what is on
  screen and everything either side is a drag away — and a trim cannot carry the archive anyway:
  `/api/heat-history` returns the weeks OLDER than the frame's own window, so prefixing it to an
  eleven-week trim drops weeks 12-20 out of the middle of the picture, silently and in the right
  colours. The cell is 12px, so the map is 90px tall whatever its width.
- **The maps land on the newest week and stay there**, held by an observer rather than pinned once:
  the cards rebuild the grids on every frame and `paintScrolled` carries the position across, so a
  single pin at the wrong moment is a wrong position that persists all day. It stops the moment the
  user drags one, which is what `paintScrolled` is for.
- **Both maps are the same width**, and the ground beside each is the same shape: the figures fill it
  on the training side and it stays empty on the food side.
- **A DRAG ON A HEAT MAP HAS TO REACH THE BROWSER.** Scrubbing a map and scrolling one want the same
  gesture, and the cards resolve it by preventDefaulting the drag wherever the grid cannot scroll.
  That test is `scrollableX(el, host)` in shared.js, which asks the DOM — and its walk STOPS AT THE
  HOST, because the phone's panes are themselves a horizontal scroller and an unbounded walk finds one
  from anywhere, which would mean no grid ever scrubs.
- **THE TWO MAPS AND THE WEIGH-IN PLOT SCROLL AS ONE, AND THEIR DAYS STAY ALIGNED.** That needs both
  halves, and the first is the one that matters: **all three SPAN THE SAME WEEKS**. `/api/heat-history`
  builds both maps over the LONGER of the two archives and ships a weigh-in plot across it, so a given
  week is the same column in each. Built to their own lengths they stop at different places — the food
  map's archive starts later, since intake logging began after the training log did — and dragging
  back runs one out of columns while the other carries on, leaving the two on different months. A week
  before the logging started is an empty column, which is what the map draws for a day with nothing on
  it anyway.
  The mirroring is in WEEKS, not pixels: `round((max - scrollLeft) / 13)`. Pixels are close and not
  equal, because the plot's drawing is inset half a cell at each end and its scroll range is a column
  narrower than a map's.
  The plot's WIDTH is resolved ON THE PLOT, from the `--cols` cards/weightweeks.js writes onto
  `#weightweeks`. A custom property resolves `var()` against the element it is DECLARED on, so the same
  span declared further up the tree takes the fallback silently and draws the plot too narrow to
  follow the maps.
  It is drawn across the whole span inside a scroller of its own, with its axis values a SIBLING of
  that scroller rather than a child — a child slides off the left end the moment it is dragged. It is
  REPLACED outright on every render where the maps repaint through `paintScrolled`, so the rebuild
  handler puts it back on the week the maps are on; left alone it returns to `now` once a minute while
  they stay where the user left them.
  Only the plot's two END values are labelled: three numbers stacked in a 22px box are crunched, and
  the middle one is the one a reader infers from the two either side. Its LINE stays — the line does
  the work.
  The mirroring flag clears a FRAME later, not on the next line: setting `scrollLeft` fires a scroll
  event of its own, so clearing it synchronously lets the mirrored rails answer back and the shortest
  of them drags everyone to its own end.
- **THE BODY OPENS**, into the same sheet the surf plots use (`expand.js`, `data-sec="body"`), and it
  brings the VOLUME BARS with it — `#volume` is in the phone's markup but `display:none`, because
  twenty-three rows do not fit a screen that already fits exactly, and the sheet is the only surface
  here with room for them. In the small view a tap does NOT pick a muscle: `#body` carries
  `data-nosel`, and `cards/muscle.js` tests `closest('.sectsheet')` rather than a fixed flag, because
  the same element is both surfaces and it is MOVED between them. Two whole figures in 133px puts a
  region at a few pixels, and the detail it opens covers half the screen; aiming at one is a thing to
  do expanded.
  The sheet gives the figures a DECLARED BOX with `flex:1 1 0` svgs inside it, not an `aspect-ratio`:
  the figure svgs carry a `width` presentation ATTRIBUTE, which beats `width:auto`, so aspect-ratio
  alone does nothing and each half takes the container's width. The volume rows are re-sized there
  too — their base styling is a desktop card's, and at 41px a row the list runs two screens under the
  figures.
- **The body figures fill the training section's height**, and their column's width is what that
  height implies (2 x 0.387 x it) rather than a number picked first — anything less leaves a band of
  black above and below them. A hair under, deliberately: each split svg holds the whole 72-unit
  artwork with a 36-unit window over it, so horizontal slack inside the box is filled by the figure
  next door and `overflow:hidden` cannot help, because the bleed is INSIDE the element.
- **Every list on the page scrolls** and is capped by a DECLARED height: the entries, the exercises,
  the sessions, the conversation. A list with no ceiling in a row that takes its height from its
  tallest child makes the row as tall as the list, which pushes everything under it off the screen.
- **The cell gap is 1px, not the wall's 2.5.** A cell is about eighteen pixels here where the wall's
  is twenty-five, so the wall's gap is a seventh of the mark instead of a tenth and the grid reads as
  black ruled by colour. It is `--hgap` on the phone's body, so the weigh-in plot's inset follows it.
- **Surf and the session list share a row**, and a session row is TAPPABLE: it opens in the session
  view one swipe LEFT (`cards/repos.js`, `window.__showSession`), with the whole conversation and a
  composer. So a title truncated in that column costs nothing — it is a way in, not the answer.
- **THE SURF PLOTS ARE TAPPABLE TOO**, into the full-screen sheet (`expand.js`, `data-sec="surf"`).
  That is the other half of the bargain the small card makes: it is thirty pixels a grid and bare on
  purpose, and everything it drops — the gutter with its hour labels, the weekday letters, the key,
  the conditions strip — returns simply by not being inside `.ph-surfcard`, since every one of those
  rules is scoped to it. The sheet says its own `--surf-grid-h` / `--surf-water-h` / `--surf-back`,
  and re-sizes the conditions strip, which `body.tv` otherwise writes at wall size (a 23px name and a
  31px value) and which at that size takes a third of the screen for three words.
  **THE EXPANDED GRIDS ARE RULED HOURLY** (`--surf-hours: 1`), and it is the only surface that asks:
  at the card's 30px a grid an hour is a pixel and a quarter, where twenty-three lines are a white
  wash over the data. Three tiers, and they FOLLOW THE GUTTER — every line the gutter names is solid,
  every line it does not is a dash:
  6a / noon / 6p solid and bright, one mark rather than graded against each other, since they are
  equally the skeleton of a day and the gutter says which one you are on · 3a 9a 3p 9p solid and dim,
  so halving a quarter of the day is a read and not a count · every other hour dashed and fainter. The
  dash is not decoration: a faint SOLID line at hourly spacing reads as a second grid competing with
  the cells, where a dash reads as a ruler.
  The gutter names every THIRD hour and no more — twenty-three labels at 9px is the same noise in
  words. The card and the wall draw only the first tier, and THERE it is graded (noon the reference,
  the sixes bracketing the daylight), because with three lines on the whole grid the grading is the
  axis.
  **A TAP HERE IS NOT A CLICK**, because the plots are a horizontal scroller and the two gestures
  start identically: `bindTap` opens only when the pointer barely moved AND the scroller under it did
  not, the second test being what catches a flick answered by momentum rather than by the finger. It
  is delegated from the card, which persists, rather than bound to the plots, which are rebuilt twice
  a minute.
- **THE WEIGH-IN PLOT OPENS THE WEIGHT PAGE** (`expand.js`, `data-sec="wt"`) — every weigh-in, the
  trend, the intake bars and the maintenance curves (`cards/maintviz.js`). The home page is meant to be
  the only screen, with everything else reached by tapping the thing that summarises it, not swiping. `#weightcard` sits hidden beside the plot so it renders on every frame and is moved
  into the sheet, like every other section. The plot scrolls with the heat maps, so it opens through
  `bindTap` with `.wp-scroll` as the scroller, not a plain click.
- **THE HEAT MAPS OPEN THE SAME WAY** (`data-sec="nut"` / `"wk"`), and a tap on a day opens the sheet
  ON that day: `bindTap` judges the tap on pointerup and opens on the click after it, so the card's own
  click on the same host — which picks the day — has already run. Open on pointerup and the sheet moves
  the map out from under the click. The food list is `#nutinfo`, BESIDE `#nutritionlog` here and inside
  it on the health wall, so the section moves both and skips whichever is already inside the other.
  No section has a corner button any more.
- **THE DAY STRIP OPENS THE CALENDAR** (`data-sec="cal"`): the month (`cards/month.js`), today as a
  timeline (`#daycard`) and every list (`#todopane`), one scrolling column. A tap on TODAY opens it, or
  on the day named at the strip's left edge; every other day on the strip is its own tap target
  (`.ds-hit`, which opens that day in place), so the section `skip`s those. The month re-reads on the
  page's one list stream, which cards/dayline.js passes on as `hub:lists`, and on `hub:sheetopen`.
- **The day's totals are ON THE RINGS**, one under each gauge — `2699 / 3060` under Cal, `134 / 178`
  under P. That is the totals line split four ways and attached to the thing each number belongs to,
  so it needs no labels and there is no separate band: `#nutinfo` carries `data-noband` and
  cards/nutritionlog.js drops it. It also settles the section's two halves against each other, which
  come out within a pixel of each other.
  The ring grid is `repeat(2, minmax(0, 1fr))`, and the `minmax(0,` is load-bearing: a grid item's
  automatic minimum is its CONTENT, so a plain `1fr` sizes each ring to its svg's intrinsic width and
  the ring column stands far taller than the one it is supposed to match.

Its panes are [sessions] [home] [guide] [music] [elevator], landing on home — index 1, which is what
`panes.clientWidth` means in `phone-home.js` and what the reset returns to. Everything else is a SHEET
opened by tapping what summarises it (the calendar and the lists, the weight page, the heat maps, surf,
the body) or from the navbar (utilities, settings). A widget's launch into the old lists pane
(`__showPane('todo')`) opens the calendar sheet instead. Driven by
`phone-home.js` rather than `wall.js`, since there is no canvas to scale and only the paging is left.
The guide pane is the bedroom TV's TV Guide (`cards/guide.js`, google-tv docs/GUIDE.md): the shelves from
`/api/tv/guide`, redrawn on the `guide` event the session stream carries (passed on as `hub:guide`), and a
tap plays the item on the TV through `POST /api/tv/guide/open`, an ordinary `open` command, answered with the
TV app's own answer (it waits through a wake; no answer is reported at the hub, `routes/tv.js` `command`).
The music pane is the HomePod queue (`cards/music.js`, `routes/music.js`): the song playing and everything
still to come, from `/api/music/queue`, redrawn on the `music` event the session stream carries whenever
`music_plays` or `music_listens` changes. Each row's ▶ jumps there (dropping everything before it), ✕
removes it, counted as a skip, and ♥ favorites it; `POST /api/music/queue` writes a `home_requests`
`music_queue` row and waits for the Pi (or the Mac) to answer it (data-layer README § Editing the queue).
Where the queue has got to is decided in `lib/musicqueue.js` by the same rule data-layer's
`musicQueueEdit.ts` checks edits against, so a change to one is a change to both.

**SESSIONS sits immediately left of home**, where the walls put their chat pane. It is the one pane
reached by swiping rather than by tapping something, and it is the answer to the home page's session
block, which is deliberately only a list. Tapping a row there lands here with that session's whole
conversation and a composer. Its list is two tabs, Sessions and Incidents: incident runs are listed
only under Incidents, whose tab carries the working sweep while any of them is mid-turn and the amber
edge while one has an unread answer. An incident row there is nothing but the summary its agent
recorded (`ops summary`, `desk_sessions.summary`; the hub ships it as that row's `say`, else the
incident's title), up to four lines, never the agent's last reply: no name and no red ground, since the
tab already says what every row on it is. **An incident that is HIS is listed under Sessions instead**
(`mine` on the row): he answered it himself, or its agent escalated a decision to him. It keeps the red
ground, the summary (`sum`) is its name, and its line is what the agent last said, like any other row.
`docs/SESSIONS.md` § 11 says how that is decided. It does not start sessions.
**The Sessions tab is headed by the ORCHESTRATOR**: the hub's own conversation, drawn as a row on a
ground of its own with no pin and no ×, because it is not a session. It carries the thread's newest line,
the working sweep while a command runs (this page's activity frames for the hub thread) and the amber edge
while an answer has landed since it was last opened. **A tap opens it in the session view itself**
(`openOrch` in cards/repos.js, on the same `mountView` as every session), so the bar, the composer, the swipe
out and the scroll are one piece of code: change the view and both change. What differs is behind it. Its
conversation is the hub thread as a session's list of events (`public/orchthread.js`: rows, commands in
flight, and a run's steps, which stay above their reply until the page reloads, since the hub does not store
them), and what is typed or said there is a command to the hub (`sendTyped`, a voice command), never a
session follow-up. There is no Stop (the hub has no way to interrupt a command); Reset context is in the
chat sheet, which the home page's conversation still opens. The hub decides unread (`orchView` in
routes/sessions.js, from the realtime voice_messages rows and `app_settings.orch_seen_at`); opening the
conversation in either view on any device stamps it (`/api/sessions/seen`, id `orchestrator`), and so does an
answer arriving while it is open. `test/orchview.test.js` holds the two views to the same layout in a real
headless Chrome.

**A session row carries marks that answer different questions.** A PIN beside the name is a session the
user pinned — pins are a set, and they head every list, most recently pinned first. `on` is the SHOWN
session (the most recently pinned, else the most recently active running one), framed white only on the
walls, because they show its answer below the list; the phone and the watch do not mark it.
`unread` is a finished answer nobody has opened: `buildSessions` sets it from `reply_at` being newer
than `seen_at`, so tool calls and thoughts never raise it and only a completed reply does. A reply
ON SCREEN in the session view is read, whether it was there at the opening or landed while the view was open
(`readOpen` in cards/repos.js, run on every paint of the thread and when the pane or the app comes into view;
`public/readmarks.js` keeps it read in the list while the hub catches up). That
stamps `seen_at` with the reply's own time (`POST /api/sessions/seen`), on the row rather than per device — and the newest
stamp on ANY row of the conversation counts, because every resume and every move writes a new row
carrying the old reply with no `seen_at`, which otherwise shows a read reply as unread again (`hidden_at`
likewise) — because
the phone and the wall are looking at one list and reading an answer on either means it has been
read. Two things stamp it: the reply shown in the hub's session view, and — on the Mac — its Terminal tab being
frontmost, which Hammerspoon reports the moment it changes (`~/.hammerspoon/session-read.lua` → the
orchestrator's `POST /session-read` → `markTtyRead`). The terminal's own BELL
cannot be read or cleared: Terminal.app sets it from a BEL character and clears it when the tab is
selected, and its AppleScript dictionary has no property for it at all (a tab offers `busy`,
`selected`, `tty` and `custom title`). So what is watched is the thing that CLEARS the bell rather
than the bell, which fires at the same moment for the same reason — and the traffic runs one way:
reading on the Mac clears the phone, reading on the phone cannot clear the Mac's bell.
The `✳` and `◐` in a tab's `custom title` are Claude Code's idle/working glyphs, not an unread mark.
An unread row takes an amber left edge. An ops-responder incident run takes a dark red GROUND and, on the phone and the watch, no outline (`incident`, decided by `isIncident` in routes/sessions.js from the responder's `Incident: ` label and sent with both the list and `/api/sessions/:id`): an outline on alternating rows draws a red rule at every gap, so the whole run reads as incidents. The walls still outline it. The open session is framed red on the phone (`.sv.incident`); on the watch it is not framed, and only its name is red. The watch keeps incident rows in its one list, red ground and all, but draws each as the phone's Incidents tab does: the summary (`say`) up to four lines in place of the name; one that is his (`mine`) is drawn as the phone's Sessions tab draws it. A session running on Codex rather than Claude gets a blue outline and ground (`codex`, `isCodex` in routes/sessions.js, from `desk_sessions.agent`), so it is plain that Claude is not the one working; an incident outranks it. The machine holding a session is a 2px bar on the row's RIGHT edge, the mirror of the unread edge, in the colour the hub ships as `machine_color` (gray Mac, green Pi, violet Fly — chosen to stay clear of amber, red, blue and white, which already mean something on this row); the watch draws the same bar, and the bar is the ONLY place the machine is shown — no row names it in words. A row whose session is mid-turn (`working`) carries a teal segment sweeping along its bottom edge, so a busy session reads as busy wherever it sits in the list; it is the one mark on the row that moves. Once the turn is over, a session that left a background agent or shell running (`background`, below) carries the same sweep fainter and at half the speed, and the watch draws its dot hollow; the open session lists what is still running under its reply, so an answer that handed the work to an agent is not read as the end of it: a shell as a line (`.sv-bg`, and `BackgroundWork` on the watch), an agent as a row that opens in place to what it said and did (`cards/agents.js`, docs/SESSIONS.md § Agents; on the watch a page of its own). The sessions pane's rows end in a × that HIDES the session (`POST /api/sessions/hide`, `desk_sessions.hidden_at`): `buildSessions` drops it from every surface's list (phone, walls, watch) while `hidden_at` is at or after its last activity, so anything new in it brings it back on its own. The pane holds a hidden row out of every list that still names it until the hub's list drops it (`public/hiding.js`): a pushed frame or fetch already on its way when the × is tapped still lists the session, and painting it put the row back for a moment. The session is untouched and the voice tools never see the mark — the orchestrator still lists and reaches it. Parked and running rows are drawn alike, because words sent
to a parked one resume it wherever it lives. **That rule is written TWICE**, in `phone-home.css` and `tv-home.css`: `.hw-row` is defined in both
and each surface loads only its own, so a rule written in one of them reaches half the surfaces that
draw this row.

**A session is typed into, so a PICTURE is sent as a PATH.** The composer's attach button shrinks the
image and uploads it to `/api/attach` — the same bucket the chat composer fills — and the follow-up
carries the object names. The machine that OWNS the session pulls the bytes down beside its stashed
prompts (`fetchAttachment`) and prepends a line naming the local files, which the session reads
itself. A picture with no words is a whole message. It reaches the hub with the machine's device token
(TV_TOKEN) in `X-Hub-Token`.

**A long message is pasted as it is, and the paste tags are hidden here.** Past Claude Code's paste
threshold the transcript holds `<pasted_content>…</pasted_content>`; `resolvePrompt` (voice-pipeline
`transcripts.js`) strips the tags, so every surface shows only the typed words. Older turns are a stub naming a file in `~/.claude-desk-prompts`, which the same function still resolves —
and `sessionWatch` still drops those sessions' verbatim echo — until the files are swept at thirty days.

**WORDS SENT FROM THIS VIEW ARE ON SCREEN TWICE UNLESS THE FRAME CONFIRMS THEM.** The composer shows
them the instant they are sent, before the Mac has typed them into the session — and the session then
records them, so the watcher sends them straight back as a `said` frame. The optimistic entry carries
`mine`, and a matching frame CONSUMES exactly one of them rather than appending: saying the same thing
twice still shows twice. This is invisible to anything that tests the frame path on its own.

**An open agent is a thread inside the thread.** Its box scrolls by the same three rules, its rows are its own (`threadScroll` counts only the rows of its own box), and opening one is the user's move: the view brings the box on screen and stops following, as if he had scrolled there, and keeps an open box where it is on screen while the conversation grows around it.

**The session view scrolls by the thread rules above.** Its newest message is whatever event came last —
a reply, a thought, a tool call, the user's words; the caret of a running turn is not a message and never
lands. Coming back to the app re-reads the open session, and that re-read moves it only if it was
following.

### Wall-sized numbers a surface can override

Each of these is a card's DEFAULT, sized for a wall, which any surface can replace with a CSS custom
property on the card's element. A surface that says nothing gets the default. A phone at arm's length
wants most of them smaller.

| what | where it is said | why |
|---|---|---|
| `--surf-grid-h` / `--surf-water-h` on `#surf` | `cards/surf.js` | its own 86px a grid plus 68px of water is a third of a phone screen for one card |
| `--surf-back` on `#surf` | `cards/surf.js` (`layout`) | the server lands the card twelve days back, which fills a wall; in a card a fifth of that area it put a day under ten pixels and showed MORE of the archive than the wall does. Seven back and everything forward. Older is still one drag away |
| `--surf-bare` on `#surf` | `cards/surf.js` (`onWall`) | the weekday letters and the hour labels. A wall drops them because nothing that small is read across a room; a small card drops them because the picture already answers them |
| `--surf-hours` on `#surf` | `cards/surf.js` (`HOURLY`) | rule every hour instead of the three. Only the expanded sheet asks: at 30px a grid an hour is a pixel and a quarter, and twenty-three lines there are a white wash over the data |
| `--wx-h0` / `--wx-h1` / `--wx-guide` on `#weather` | `cards/weather.js` | `pop` carries all 24 hours and `window` is only what the server took its peak over, so a surface can draw a narrower band. 6am to midnight here, with ONE guide at 3pm: in a 44px block the server's three graded lines are two pixels apart and say less than one does |
| `.addbtn` / `.dact-btn` / `.dex-head`'s column | app.css, under `body.tv.phonewall` | all three are written for a canvas scaled to about a third — a 110px-wide button and a name stacked over its macros. At native size that is a slab and two rows per entry, so the phone's home page flattens them |
| `--rc-base` / `--rc-min` / `--rc-name-base` on `.hw-recent` | `cards/workouts.js` (`fitRow`) | the set list starts at 16px and the exercise name at 17px, and both shrink only on overflow — so on a phone they draw half again the size of everything around them and stay there |

Two more things on that card are not knobs but are worth knowing. The left GUTTER holds the hour
labels and the water temperatures; with the hours dropped it is dead width, so the phone positions the
water's gutter canvas over the right-hand end of the plot (where the trace has run out) and hides the
grids' entirely, which is what gives the plots that width. And the water trace's scale hugs its data
rather than rounding out to whole degrees with one either side, which at this height flattens a
three-degree swing into a line across the middle of the box.

## `/surf` is the surf app's page, not the hub's

`public/surf.html` at `/surf` is what Gnarcast (the `surf-app` repo) shows in its web view: the live
readings (`wind`, `buoys`), the forecast's next hours, and the surf heat map, painted by
`surfpage.js` from `/api/surf/stream`. It loads no `core.js` and rides no status stream, so
`surfpage.js` is the only writer of `state.last` there — and it has to write it, because the surf card
re-renders itself from `state.last` when its history arrives and would draw an empty card otherwise.
The heat map sits inside the same `.sectsheet[data-sec="surf"]` wrapper as the phone's expanded surf
sheet, so it takes that sheet's full layout rather than a third one; a change to those rules reaches
both.

## The split body figures carry the WHOLE artwork, and only a viewBox hides half of it

`cards/muscle.js` splits the one 72x93 figure into a front and a back by emitting the same `<g>`
twice with `viewBox="0 0 36 93"` and `viewBox="36 0 36 93"`. Nothing is removed — each half is the
entire drawing with a window over it — so the window only holds while the svg's BOX is that 36:93
ratio, and any box wider than it paints the other figure beside the one it is supposed to show.

**Never size one with `width:auto`.** Chrome resolves it from the viewBox's ratio; **Safari resolves
it to the container's width**, so `meet` centres a 36-wide window inside a box twice that and the rest
of the artwork spills out beside it — four figures where there should be two. `.figstack svg` carries
`overflow:hidden` in app.css, and every box that holds one is pinned: `aspect-ratio:36/93` on the
phone's own, a declared box with `flex:1 1 0` svgs in the expanded sheet (where a `width` presentation
attribute on the svg beats `aspect-ratio` outright).

**The card that holds them is a DECLARED width**, not one sized by its content. A block whose width
comes from something that can go wrong takes its neighbours with it when it does: content-sized, a
spilled figure claims the whole row and leaves the sessions list beside it with no width at all.

## The day strip: the scale is what makes the lanes mean anything

Each chip goes in the first lane FREE AT ITS OWN X, so a title takes the width it needs and the next
one drops a lane. When every lane is busy, the chip already sitting in the lane that frees soonest is
CUT SHORT rather than overlapped — a title losing its tail is still readable, two titles on top of
each other are not.

**`hourW` is the number to be careful with, and it is 36px.** A chip is about three hours wide at
that scale, which is a duration — so two things at the same end of an afternoon share a lane and only
a real collision drops one. Narrow it and a titled chip spans five to ten HOURS, blocking its lane for
the rest of the day: four items an hour apart then take four lanes, one chip each, and the x of every
one of them says nothing the little `4p` written on it does not. The visible window is about ten
hours.

**Its height comes from the DAY, not from the space available.** Three lanes always, which is the
room a collision needs; a fourth only when the day wants one; nothing beyond. It must not measure its
own container: that container is sized by its content, so a first paint reads a box nothing has
squeezed yet, claims six lanes of it and keeps them.

## What is running is one module

`cards/sessions.js`, on the home wall, the phone's home page AND the sessions wall
(`/tv-session-focus`). `mountSessions` takes the elements a surface has: a list always, and a `head` +
`reply` only where there is room for an answer.
Everything else — the ordering, the highlight, the activity line under each row — is shared, and it
has to be: two copies of it are two surfaces that disagree about the same list. The rows are ordered by
the server's `n` but do not draw it; the orchestrator resolves which session is meant from context.

**A surface styles those rows; it does not build them.** The sessions wall lays the same `.hw-row`
markup out as a row of tabs (`tv-focus.css` scopes every rule to `.sf-tabs`), which is why the pin,
the unread mark and the live activity line reach it without `tv-focus.js` knowing they exist — it is
twenty lines, and all of them are the mount. A second renderer is how a wall ends up disagreeing with
the phone about which session is pinned.

## The day column is one module

`cards/dayline.js` draws it everywhere — the calendar wall beside its months, the home wall's middle
column, and the phone home page's calendar sheet (`#daycard`, which it mounts itself). `mount` also takes a NULL
column, which is the phone home page: it wants the look-ahead and no hour rows, and it still has to
be the same mount, because the look-ahead and the day are one answer to one question and a second
fetch on its own clock is a second chance to be showing a different day. Surfaces differ in CSS size
and in which endpoint feeds them (`?day=1` alone, `?wall=1` when the same payload also carries the
months, handed back through `onload`), never in markup. A second copy drifts: different class names
for the same chip, and two separate clocks.

The home wall's **look-ahead** — the six days after today — is drawn by the same module, from the
same response (`&ahead=7`) and by the same reload, into a second element handed to `mount` as
`ahead`. The response asks for SEVEN days because the first one back is today: it feeds the **dock**
and the look-ahead column draws the six after it.

**The dock** is today's items the dial cannot show yet, held at the bottom of the dial column until
it can (`paintEdges` in `cards/dayline.js`) — and today's all-day items, under a rule beneath the
timed ones, since no row will ever carry them and their deadline is the end of the day. The dial is a rolling window centred on now and it
foreshortens hard, so being inside the +-12h window is not the same as being readable — just past
midnight a noon item sits on a ONE-PIXEL row while its 4pm and 10pm siblings are outside the window
altogether. Membership is therefore
decided in the client, after `project()` measures: an item is docked when it is still ahead and not
on a row with room for words (`.thin`) that no cover reaches. A dock row is built to BECOME a dial row
without moving — same 46px hour gutter, same 10px gap, and the height of the dial's last readable
row (a full chip when no readable row has one to measure) — so the only
thing that changes when the drum reaches it is that its hour stops being greyed. The dock covers the
dial's tail rather than shortening it, and it is only as tall as it needs to be: nothing waiting, no
dock at all. One fetch and one clock for both: they are one answer to one question, and a look-ahead
re-reading on its own is two surfaces that can be showing different days at the same moment.

It is a LIST, not a timeline, and that is the whole design: today is a dial because the reader is inside it
and the question is how much of it is left, while a day at a remove only has to say what is on it.
The chips are the day column's own — same colours, same states — but they carry their time, because
no hour row underneath is saying it.

**A day's box is a grid that fills itself.** The server ships `rows` and `cols` per day and the
chips take the box between them, so four items are read at 20px, five at 15, six at 12, and seven
or more break into two columns. Nothing is a fixed size, because a fixed size in a box of unknown
fullness is a spare strip under every busy day. The table is in `docs/HUB-INTERNALS.md`.

**The overdue rows** are the dock turned over: items that went red and are still unfinished, held at
the TOP of the dial once it cannot show them — their row receded past words, left the window, or was
never in it because they were due on an earlier day. `full=1` ships every one as `overdue` (any date,
oldest first, each with a `when` label for the gutter) and the client keeps whichever are not legible,
newest four shown and the rest as `+N`. They sit ABOVE the date, because below it they would claim to
be today's. The date and these rows are one opaque block (`.cw-top`) covering the head of the dial,
so the axis stays the middle of the column. The dial gets no all-day strip (`allday` is empty for
`full=1`): an all-day item waits in the dock until its day ends, and only then, if still open, goes
red and joins these rows; under the date it would read as one of the overdue items.

**A cover counts against legibility.** A row either cover reaches, even partly, is `.covered`: blanked,
and its items not counted as shown, so an overdue item under the top cover joins it instead of
vanishing beneath it. That makes membership depend on the covers' heights and vice versa, so
`paintEdges` iterates from nothing held, painting and measuring each pass; each pass can only add, so
it settles, and on the same answer for the same geometry whatever was drawn the minute before.

## Where a fact goes

`ARCHITECTURE.md` is the ecosystem view — it covers voice-pipeline, data-layer, devices and hosting
too, and lives here because this is the most active repo. `docs/HUB-INTERNALS.md` is the map of this
server and app. `docs/SESSION-TABS.md` is the session view's tabs: content a session puts up and the live
Chrome view. `docs/WATCH.md` is the watch app. `docs/CI.md` is how a failed CI run reaches
the session that pushed it. `docs/TODO.md` is the open-work list.
