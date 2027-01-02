# The front door

A SwitchBot Lock Ultra. The lock itself, its events and its history are data-layer's (`README.md`
§ The front door: `front_door`, `door_events`, `door_sightings`, the Bluetooth listener). This file is
what the hub and the apps do with it.

## Hub routes (`server/routes/switchbot.js`)

- `POST /api/switchbot/:token`: SwitchBot's webhook (public; the secret path segment is the auth).
- `GET /api/door`, `POST /api/door {action, reason?}`: read, lock or unlock, answered once the lock
  confirms. `reason` names the caller (`elevator`; the watch sends none and is recorded as `watch`) and
  is kept in the `command` row's `raw`. A failure is reported.
- `GET /api/door/home`: `app_settings.home_location` as `{lat, lon, radius_m}`, for the phone's geofence.
- `POST /api/elevator/rides`: one elevator-unlock window into `elevator_rides` (data-layer 00212).
- A 5-minute backstop reads the lock and records any change no source reported (reported as an error). A tick within 60 s of the last door event is skipped, because the cloud status trails the lock by up to ~20 s and would write the state before the move back as a change (`lib/door.js` `backstopMayRecord`). A failed read is an occurrence (`[switchbot] backstop failed`): the next tick retries it.

## Watch

The door sheet (`apps/Watch/DoorView.swift`), the `Hub Door` complication and the Control Center
toggle (`apps/WatchWidgets`, `DoorAPI.swift`). Failures in the sheet go through `Hub.log`; the toggle
runs in the widget extension and posts its failures to `/api/clientlog` itself. Both are reported by
`routes/voice.js`, except a 502, which the hub already reported.

## Elevator unlock (phone)

Riding the elevator up to the apartment and walking out of it unlocks the door.
`apps/Sources/ElevatorUnlock.swift` runs it, `ElevatorDetector.swift` holds the rules.

- **While near home** (a geofence on `home_location`, 500 m) the app keeps running and reads the
  barometer and the step counter without a break: low-accuracy background location updates keep it
  running (`location` in `UIBackgroundModes`). Watching goes on after an unlock, so a trip down for the
  mail and back up is another ride. Leaving the geofence stops everything; entering it wakes the app,
  even after iOS has terminated it, and a launch inside it starts watching too. Needs the phone's
  **Always** location grant. The cost is battery: `elevator-watch-start` / `-stop` lines in
  `client_log` carry `phone_battery`.
- **The rules** (`ElevatorDetector.Thresholds`): the ride looks like WALK, RISE, WALK, and a car never
  does, because nothing walks up to a car and then rises. A CLIMB is the altitude rising with no flat
  stretch (a flat stretch is under 0.5 m of rise in 10 s; the wait at the elevator, or the slow drift of a
  walk across the lot). When a climb reaches 5 m within 120 s, the app asks iOS's step history
  (`CMPedometer.queryPedometerData`) for the EXACT steps during the climb and in the 120 s before it: the
  live step feed only arrives in batches, about 8 s late when walking starts, so it cannot say when a
  step happened. At most 10 during and at least 10 before is a ride; anything else is stored as
  `not_ride`. Then 5 steps (live feed) within 90 s of the last rise unlocks the door (`POST /api/door`,
  reason `elevator`). A stop at another floor changes nothing: he is not walking, and the rise carries
  on. A ride down is recorded once it stops (`down`). These are loose first values, to be tuned from traces: `app_settings.elevator_thresholds` (any `Thresholds` key, e.g. `{"minRise":5,"rideWindow":120}`) overrides the app's defaults at runtime, sent with `GET /api/door/modes`, so tuning needs no build.
- **Every ride is stored** in `elevator_rides` a minute after it, up or down, unlocked or not
  (`no_exit`), with the thresholds it ran with and its trace: relative altitude and cumulative steps
  from four minutes before it, in seconds from `trace.t0`, when watching started.
- **What it cannot see:** an arrival iOS reports late. Entry is worked out from cell and Wi-Fi
  positions and can come a minute or more late, which the 500 m radius allows for.
- **The elevator pane** (rightmost swipe pane on the phone, `server/public/cards/elevator.js`), for
  testing: the unlock-mode switches (`/api/door/modes`), the live state the app sends while it is in
  front (`hub:elevator` from `ElevatorUnlock.publish`, on every sensor reading; the page asks for it
  through the `elevator` message handler when it mounts or regains focus): watching, area, location
  and distance from home, relative altitude, steps, the detector's phase (`ElevatorDetector.status`)
  and a log of its transitions, steps out and unlocks; then the last rides (`GET /api/elevator/rides`,
  `server/routes/elevator.js`) the Wi-Fi joins (`/api/presence/joins`) and `presence_devices`. In a browser it has no live
  state. The app reads the modes when watching starts and as each ride begins; with `elevator` off a
  ride is still detected and stored, as `disabled`, and nothing is unlocked.
- **A hub read that gets no answer** (home, the modes, the lobby setup; `RetriedRead.swift`) is counted
  (`elevator-unlock-failed`, `level: warn`) and tried again after 30, 60 and 120 s (home always, the others while he is in the
  home area); no answer on any try is an error. The pane's own read, made away from home, is tried once: the
  next focus reads again. Tests: `apps/tests/run-retried-read.sh`.
- Tests: `apps/tests/run-elevator-detector.sh` compiles the detector with its cases and runs them.

    select at, outcome, rise_m, ride_s, steps_in_ride, steps_after, unlock_ms from elevator_rides order by at desc;

## Watch reconnecting to the phone (experiment)

`apps/Sources/WatchLinkWatch.swift` logs what iOS reports about the Apple Watch's link to the phone, to
learn whether it can see him arrive with only the watch while the phone is already home. Observation
only: nothing unlocks from it yet (it becomes the phone's half of the `bluetooth` mode once it is shown
to work). Three sources, each a `watch-link` line in `client_log` (`kind` says which) and a line in the
elevator pane's log:

- CoreBluetooth connection events (`registerForConnectionEvents`), matched on Device Information,
  Battery, Apple's Continuity and Nearby services and on every peripheral already seen connected;
  `bluetooth-central` in UIBackgroundModes and a restore identifier let them arrive in the background.
  iOS answers every `registerForConnectionEvents` call with the current state of each match, so the
  handler re-registers only when a peripheral is new and logs only a change of state; re-registering
  on every event is an endless loop on the main queue that freezes the app.
- `retrieveConnectedPeripherals(withServices:)` at launch and whenever watching near home starts.
- WatchConnectivity pairing, install and reachability changes (from `WatchLink`'s delegate).
  Reachability is the watch app being reachable, not the radio link.

It does: on build 235 a connection event named his Apple Watch (`connected`, id `DEEC6331`) the
moment the manager registered, before any disconnect was seen. Whether a reconnect after he leaves and
returns fires one in the background is still to be measured.

    select at, data->>'kind', data from client_log where ev = 'watch-link' order by at desc;

## Arrival by Wi-Fi and Bluetooth (house side)

Which approaches may unlock is `app_settings.door_unlock_modes` (`elevator`, `wifi`, `bluetooth`), read
and set by `GET` / `POST /api/door/modes` and the debug page's switches, so each can be tested alone. It
and `presence_devices` are signed by the hub (HUB-INTERNALS § Signed command rows): set them through the
hub, since an edited row reads as unset. The `wifi` and `bluetooth` approaches act on `lan_joins` and
`presence_events` rows, which anything holding the Supabase service key can insert, so turning either on
lets that key open the door.

- **Wi-Fi:** data-layer `presence/listener.py` writes every DHCP message heard on the LAN to `lan_joins`.
  The hub (realtime INSERT, `lanJoined`) unlocks on a Discover or Request from a MAC listed in
  `app_settings.presence_devices` (`{"<mac>": "phone" | "watch"}`) when `wifi` is on. iOS uses a private
  MAC per network, so the list is filled from his own test joins, with `POST /api/presence/devices`.
`GET /api/presence/joins`.
- **Bluetooth:** data-layer `presence/ble.py` writes `arrive` / `leave` rows to `presence_events` for his
  phone and watch, which the Mac recognises by their real addresses. The hub (realtime INSERT,
  `presenceEvent`) unlocks on an `arrive` when `bluetooth` is on. `GET /api/presence/events`.
- **Only after he really left** (`lib/door.js` `leftAndCameBack`, tested in `test/door-arrival.test.js`): an
  arrival counts only if the door opened, after that one of his devices went unheard over Bluetooth
  (`presence_events` `leave`) or the phone rode the elevator down, and the door has not opened since. A
  phone restart or Bluetooth toggled at home has no door opening behind it. Every verdict is logged
  (`[switchbot] … an arrival / not an arrival (why)` in the hub's log), switch on or off.
- Both unlock at most once per device a minute, record the command with `reason` `wifi:<device>` /
  `bluetooth:<device>`, and report a failed unlock.

## Bluetooth commands

Every hub lock and unlock (the watch, the app, a PIN, the elevator, the automatic lock) goes through
`doorCommand` in routes/switchbot.js. While `app_settings.door_ble_commands` is `on`, it is Bluetooth
first (`lib/doorcmd.js`): the hub writes a `door_commands` row (data-layer 00226); a door listener near
the lock (data-layer `door/commander.py`, inside `door/listener.py`; running on the Mac and the Pi, each with its own copy of the key) hears the
INSERT over realtime, checks the row's `token` was signed by the hub (HUB-INTERNALS § Signed command rows;
an unsigned row is reported and never sent), claims the row, sends the command with pySwitchbot and
writes ok / ms / error. If
no listener claims it within 1.5 s, the hub claims it as `cloud` and uses the SwitchBot cloud; a
Bluetooth failure, or a claimer silent for 15 s, also falls back to the cloud. Every fallback is
reported: a command nobody claimed or a silent claimer as an error, a Bluetooth failure the listener
reported as an occurrence (default watch, 3 in 24 h), since the lock dropping a radio link now and then
is what the cloud is there for. That occurrence, like `door_commands.error`, holds what failed on its first line
and under it each step the Bluetooth libraries took (connects, drops, refusals, with their times). The Mac and the Pi are equals here, both next to the lock: whichever claims first acts.

Behind realtime, each listener's backstop (every 60 s) reports any row older than 3 s (`GRACE_S`) that
realtime never delivered to it, whoever claimed it, and acts on unclaimed rows under 10 s old. The grace
matters: a pass that lands in the fraction of a second between an INSERT and its realtime frame would
otherwise report a working socket as deaf. Rows from before the listener first joined realtime are not
reported: a machine that was off was never sent them. A row from while its socket was down (the Mac asleep or
offline) is the occurrence `door command N came while realtime was down`; the other machine or the cloud
carried it.

A subscription can disappear on the server while the socket stays open, with nothing sent to say so. So the
listener joins anew 60 s after connecting and then every 5 min (`RENEW_S`), leaving the old subscription only
once the server has confirmed the new one, and reconnects when its backstop finds a missed row, when the
server refuses or ends the subscription, and when a join goes unconfirmed for 15 s. The join's own `ok` is
not the confirmation: a subscription that failed gets it too, followed by a `system` message with the error.

Bluetooth needs the lock's key: `~/.config/switchbot/lock-key.json` on each machine, written once by
`door/fetch-lock-key.py`, which asks for the SwitchBot account password in a Terminal (the open-API
token is refused for this). Without the key a listener takes no commands, and `door_ble_commands`
stays off so the hub goes straight to the cloud instead of reporting a fallback on every command.
Turn it on only once a machine holds the key and a lock command has gone through over Bluetooth.

**No wait when nothing can take it.** Before offering a command, the hub asks the ops responder's `GET /live` (health responder README § Failover), the one readiness signal for the home machines: each machine's 5 s beat plus every service's own heartbeat. Only when some machine is live AND its `door-listener` beat is within its interval and does not say `out_of_range` (the Mac away from home, data-layer README § The front door) does the command go to the listeners; otherwise it goes through the cloud at once, with no claim wait and no report. The 1.5 s claim wait only matters in the seconds after a machine stops (until /live marks it down, 15 s), or if the listener has no key. If the responder cannot be reached, the hub assumes a listener is up and the claim wait decides.

**Measured 2026-11-28, from the Mac:** unlock 1.1 s on the lock and 2.4 s from the hub call to its answer; lock 1.0 s on the lock. The SwitchBot cloud takes about 5 s. A command for the state the lock is already in is answered by pySwitchbot without sending anything (about 1 ms), so it says nothing about Bluetooth timing.

## Automatic lock

While `door_unlock_modes.relock` is on (the Relock button on the debug page), every unlock, from any
source (the app, the watch, a PIN, an arrival, the key, the thumb-turn), is followed by a lock 60 s
later (`RELOCK_MS` in routes/switchbot.js). If the door is opened first, the lock comes 60 s after it
next closes; it never fires with the door open, since the bolt would hit the frame. A lock from anywhere
cancels it. It is driven by `door_events` rows (realtime), held in memory, and re-armed at hub start-up
when the lock is found unlocked. A failed lock is reported. The PIN by email is the way back in if it
locks him out.

## Lobby door (ButterflyMX)

The building has three ButterflyMX doors: `door` is `main`, `north` or `south` (data-layer 00220, default `main`), carried in every message so his phone's automation runs the matching shortcut ("Unlock Main Entrance", "Unlock North Entrance", "Unlock South Entrance"). `POST /api/lobby/open {door}`; the `front_door` tool's `lobby` op takes `door`.

The building's downstairs door opens only from his phone: ButterflyMX's app exposes each door as a Siri
shortcut, and iOS lets no app run another app's shortcut in the background. So opening it is a
message to the phone, whose Shortcuts automation (a Message or Mail trigger, Run Immediately) opens the
door and then reports it.

- **One message at a time.** The hub sends the email; the Mac sends the iMessage only when no email has been
  recorded as sent 5 s after the race started (data-layer `lobby.ts` `emailSent`). Each message has its own
  automation, and two landing within a second of each other run two unlock shortcuts at once. Observed: the two
  main-door arrivals whose race was timed about right (Dec 18 and 19) sent both, and he still had to let himself
  in; the first arrival that sent only the email (Dec 26, north, the Mac asleep) opened the door. That the two
  unlocks block each other is the likely reading, not a proven one; do not send both again without testing it.
- **A race** is a `lobby_races` row (data-layer 00219) with a one-time `nonce`, started by
  `POST /api/lobby/open` (`{reason}`) or the data MCP's `front_door` op `lobby`, which calls that route.
  The hub writes every race and signs it (`token`, HUB-INTERNALS § Signed command rows); the hub and the
  Mac's iMessage sender act only on a signed race, and report one that is not. Every path sends
  `open-lobby-7731 <door> <nonce> <path>`:
  - `email`: the hub, through the Gmail API (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
    `GOOGLE_REFRESH_TOKEN` on Fly), to `app_settings.lobby_icloud_email`. iCloud mail reaches Apple Mail
    at once, which the Mail trigger needs; Gmail in Apple Mail is fetched, not pushed, so it is too slow.
  - `imessage`: the fallback, from the Mac only (data-layer `lobby.ts` in the home agent, through the messages
    MCP), to `app_settings.lobby_imessage_to`. When the email went it is recorded as skipped (`the email went`).
  A path not set up is recorded as skipped (a `send` row with `skipped`), not as a failure; a failed send
  is reported.
- **The phone reports** with `GET /api/lobby/opened/<nonce>/<path>` after opening the door. It is public:
  the nonce is the authorization, good once per path for 10 minutes (`lib/lobby.js`, tested in
  `test/lobby.test.js`), and the route opens nothing. The email automation's first report came on Dec 31
  (19.6 s after the race started); on Dec 26 it opened the door without one, so a race with no report does not
  mean the door stayed shut.
- A race with a path sent and no report within 90 s is reported as a failure, with the race for the same door in the
  minute before it and when that one was reported opened (`earlierRace`).
  Its context's `phone` (`phoneDuring`) is what the phone was doing meanwhile: near-home trace chunks that arrived
  (`uploads`, above 0 means it had a network), how near the door he came and when (`nearest`), a ride up since
  (`ride_up_s`: he was already in, and the phone may have had no signal) and how long since the automation last
  reported any race (`last_report_s_before`).
- `GET /api/lobby/races`: the last 10 races (winner, each path's send result and arrival), shown in the
  elevator page's Lobby section.

A second, measurement-only report, `GET /api/lobby/started/<nonce>/<path>` (kind `start`, data-layer 00222), is sent by the automation's first step, before the unlock shortcut; with `opened` it splits a race's delay into message delivery plus automation start, and the unlock itself (`started_s` / `arrived_s` in `GET /api/lobby/races`).

## Lobby approach

The phone starts a lobby race on its own as he walks up to a lobby door, timed so the door opens as he
gets there (`apps/Sources/EntranceApproach.swift`, fed by `ElevatorUnlock` while he is inside the home
geofence; tested in `apps/tests/main.swift`).

- **Setup**, `GET /api/lobby/approach`: the door pins (`app_settings.lobby_entrances`), the blocks
  (`app_settings.lobby_blocks`: polygons he never walks through, the building first), the lead time and
  whether it is live. Pins and blocks are placed on `/entrances.html`: pick a door and tap its spot;
  Block adds corners to a new block, corners drag, tapping a block's outline deletes it; Save stores both.
- **Lead time** (`lib/lobby.js` `approachLeads`, sent as `leads`): 18 s before he reaches the door
  (`OPEN_S`). On Dec 26 the north door was open 17 s after its race started, and a door stays open about 8 s.
  The north and south pins are at their doors; the main pin is at the foot of the entrance steps, with the climb
  still to come, so main's is 10 s before the pin. It is a constant because so few races report: a median over
  recent reports drops when one leaves the window, and at 6 s the phone stopped firing at the main door (the
  Dec 26, 11:06 PM arrival). `lead_s` (14 s) is for an app build that reads one lead time for every door.
- **The rule**: the walking distance to each door is a straight line, bent only round the blocks'
  outward corners (a block may be notched: the saved one is the building and its planted border out to
  the walkway, with a corridor in to each door); its closing speed is a straight-line fit over the last 8 s. A door fires when he is walking
  (a step counted in the last 20 s), closing at 0.4 to 2.5 m/s, within 80 m, and the time left is at most
  the lead time. Each door fires on its own, so walking past north to main fires both (a side door that
  is off overnight costs nothing). A door fires again only once he has been 100 m from it or 10 minutes
  have passed. Fixes worse than 20 m, or inside a block by more than
  they can be wrong (their accuracy, at most `maxSnap` 8 m), are ignored. **Between fixes the walk is carried
  on** at its last speed for up to `maxCoast` (12 s), checked on every barometer reading: at the main door the
  fixes land inside the building's block for the last 13 m or so, and a rule that waits for the next good fix
  never fires on a short lead. Every number is
  `EntranceApproach.Tuning`, overridden key by key by `app_settings.lobby_tuning`.
- **The car** (`EntranceApproach.fromCar`, `trigger` `car`, main door only): once he has driven here (3 fixes in
  a row at 4 m/s, each good to 10 m) the walk left to the main door is estimated until he gets there. Every fix
  since he parked moves the estimate toward its own distance, weighted by its accuracy (`located`, a Kalman filter in
  one dimension), and every step shortens it by a stride (0.75 m). It fires `carLead` (20 s) before the top of the
  steps: the walk left at 1.9 strides a second, then `carClimb` (9 s). No parking spot is assumed, and a rule that
  counts a fixed number of steps must not come back: it passes every recorded arrival, since he usually parks in one
  area, and opens far too early from anywhere else. A fix inside a block counts like any other: he parks in an
  open lot beside the building (there is no garage), so one that lands inside is only wrong. Riding up ends it (`rodeUp`). Any door that fires while he walks from the car is `returning`.
- **On foot, not on the roads.** The location manager's `activityType` is `.otherNavigation`. With the default, the
  fixes from the parking lot lie on two straight lines (10 m west and 47 m north of the main pin) on nearly every
  arrival, which reads as iOS moving them onto the streets. The recorded walks all predate this setting; the accuracy is
  already `kCLLocationAccuracyBest`. Why the fixes go from 2-6 m to about 20 m as he slows to park, in the open, is
  not known.
- **The steps** (`EntranceApproach.steps`, fed every barometer reading): climbing `stepsRise` (0.8 m) within
  `stepsWindow` (8 s), no faster than `stepsMaxRate` (0.4 m/s over the last 2 s, which the elevator's 0.5-1 m/s
  exceeds as it starts) and under `stepsMaxRise` (3 m), while walking, with the last good fix (at most
  `stepsFixAge`, 15 s old) within `stepsNear` (15 m) of a door, fires the nearest such door with `trigger`
  `steps`: a second race, in case the GPS one opened too early or not at all. It rearms like the GPS fire but
  on its own. Walking down the steps (leaving) never fires it. Cases from real arrivals are in `apps/tests`.
- **Live or dry run**: each fire is `POST /api/lobby/approaches` (`trigger` `gps`, `car` or `steps`, data-layer 00370 and `lobby_car_trigger`), a `lobby_approaches` row (data-layer
  00238). With `door_unlock_modes.lobby` on (the Lobby switch in the elevator pane) the hub starts a race
  for that door (`reason` `approach`, or `steps`); off, it only records it. `GET /api/lobby/approaches` reads them.
- **Not when leaving** (`lib/lobby.js` `leavingHome`): walking out to the car passes the lobby doors
  at walking pace and fires them too. So an approach within 10 minutes of the front door opening
  (`door_events` `opened`) or of his phone or watch leaving over Bluetooth (`presence_events` `leave`)
  starts no race; its row is kept with `live` false and `error` saying why. Climbing the MAIN steps is the
  exception: leaving goes down them, so a `steps` approach there is him coming back however recently he left.
  North and south have no steps, and a `steps` fire there happens on the way out. So is an approach the phone
  sends with `returning`, which covers a run out to the car: since the last ride down he has been outside and
  `outDistance` (20 m) from every door on fixes of 10 m or better, and is now `backBy` (8 m) closer to this door
  than the furthest he got, with `backSteps` (6) counted since and one in the last `backStepAge` (7 s). Turning
  back also rearms a door that fired on the way out. The step age is what tells him from a car: the count catches
  up for some seconds after he gets in, and he then drives past the doors (Dec 21 and 22). Replayed on Dec 26,
  3:53 PM, it fires main about 21 s before the top of the steps. A failed read of either is
  reported and the race goes ahead.
  Compare each row's `at + eta_s` with when he actually reached the door in the near-home trace.
- **Only after a ride down.** The hub races an approach only when the last elevator ride before it
  (`elevator_rides`, `not_ride` aside) went `down`; any ride up since, or no ride at all, records it with
  `not raced: ...` in `error` (`lib/lobby.js` `wentDown`). A ride counts from `started_at`; its row is stored about a minute later, so the phone also sends the last ride it
  saw (`last_ride`) with each approach. Without this rule, GPS drifting indoors while he walks
  around the apartment reads as closing on a lobby door and opens it. A failed read of the rides does not race.

- **One race per door at a time.** An approach to a door whose race started under 20 s ago (`raceUnderWay`)
  starts no second one, for the reason in § Lobby door, One message at a time.
- **A miss is reported.** A ride up after a trip out of 10 minutes or more, with no approach recorded in the 10
  minutes before it, is an error (`missedApproach`, checked as each ride is stored in `routes/switchbot.js`).

### What the arrivals show (measured 2026-12-27)

The target is the door opening as he reaches the top of the steps, which the barometer dates exactly. **Every
recorded walk is a test** (`apps/tests/recorded-walks.txt`, run by `apps/tests/main.swift`): the 15 arrivals at the
main door since Nov 30, 11 departures and the one arrival at the side door. Any change to the rule has to pass them all;
add new arrivals, above all one that went wrong.

- **When the rule fires on each arrival**, in seconds before the top of the steps: 24, 17, 15, 19, 15, 15, 17, 17,
  15, 16, 17, 19, 30, 18, 24. The 30 is a walk on which he stood still for 8 s before the steps; the climb fires
  it again. No departure fires main as a return, and the side-door arrival fires only north.
- **Most of those walks start in the same area**, so passing them says little about parking elsewhere. The tests also
  simulate walks from 8 directions, 20 to 150 m out, at three strides, with good fixes and with poor ones (22 m
  wrong and 20 m to one side): all fire 16 to 24 s before the top.
- **The unlock delay is the weak number.** 17 s comes from one arrival (Dec 26, north), and a test race from
  upstairs reported in 14 to 22 s. If the door proves early or late, `carLead` moves the walk from the car
  (`app_settings.lobby_tuning`, no app build needed) and the lead times move the others.
- **The entrance steps are a clear barometer signature.** Every arrival climbs 1.4 to 1.9 m of relative
  altitude over 8 to 12 s while walking, starting within about 5 m of the `main` pin, and ends with him
  STANDING STILL at the door (the step count flat) for 7 to 16 s before walking in and riding up. The climb is
  separate from a 4-8 m drop the barometer shows while he drives in (`automotive`; the cause is not known) and from the elevator (10 m+ in
  about 15 s with no steps).
- **Both automations do run.** On Dec 20 his phone showed both "Auto Door Messages" and "Auto Door Email"
  notifications ("Received a message containing…"), iOS's banner for a personal automation starting. No race
  has a `started` report, so that step is not in either automation (the open todo "Finish auto door unlock").
- **A trip to the lot and back, in through the side** (Dec 27, 2:32 PM; `home_trace`, `lobby_approaches` 29 to 31).
  He rode down at 2:32:05, stood 42 m from main from 2:32:49 to 2:33:19, walked back past main without climbing
  its steps, and reached the south door at about 2:34:15. Main raced at 2:33:35 and south at 2:33:55, 20 s before
  he got there; the way out raced nothing. Both races sent the email, and neither was reported by the phone.
  This walk is not in `recorded-walks.txt` yet.
- **Main opened too early, and the climb raced it again** (Dec 31, 3:46 PM; `home_trace`, `lobby_approaches` 35 and 36).
  Back from a few minutes outside, the GPS race started at 3:46:55 and the phone reported it opened at 3:47:14. He stood
  at the foot of the steps from about 3:47:02 to 3:47:20, so the climb raced again at 3:47:22, and that race's email
  was never reported. Whether the door opened the second time is not known. This walk is not in `recorded-walks.txt` yet.
- **Three races in one day with no report** (Jan 2, 12:34 and 12:59 PM; `home_trace`, `lobby_approaches`). North was
  raced at 12:33:26 and reported opened 24.4 s later; the main race at 12:34:21 (trigger `car`) started as he was
  already riding up, and a phone in the elevator may have no signal. At 12:58:59 (south) and 12:59:36 (main) he was walking back
  from the lot and passed within 3 m of each pin, 21 s and 8 s after its race started, without going in. The phone was uploading its
  trace throughout, so it had a network; both emails went, and neither was reported. Whether the automation started
  is not known: that needs its `started` step. Three of the seven races from Dec 31 to Jan 2 were reported.
- **Firing on the steps alone** would mean standing at the door for the whole unlock delay (likely 15-25 s),
  since the steps end at the door. So it is the second race, behind the other two, not a replacement.

The steps trigger is in the app (`EntranceApproach.steps`); the lead times are the hub's.

## PIN by text or email

A text to his number, or an email to his Gmail, whose whole content is a PIN opens a door: the lobby
PIN starts a lobby race for the main entrance (§ Lobby door, so his phone has to be on to run the
shortcut), the front PIN unlocks the apartment door through the SwitchBot cloud (nothing of his needs to
be on). "Whole content" is `lib/doorpin.js`: a text that is only the digits, or an email whose subject and
body are each empty or those same digits, a `Sent from my ...` footer aside. Anything else is ignored.

- **The decision is the hub's** (`routes/doorpin.js`, `POST /api/door/pin`). The PINs are stored only as
  HMAC-SHA256 under the Fly secret `DOOR_PIN_PEPPER` (local copy `~/.config/door-pin/pepper`), in
  `app_settings.door_pins`, a text column holding JSON `{lobby, front}` (read through `readPins`). Change one with `bin/hub POST /api/door/pin/set
  '{"door":"front","pin":"…"}'`.
- **Every message is logged once** in `door_pin_messages` (data-layer 00224) by Gmail id or iMessage
  guid, with its outcome and never its content, and every outcome pushes to the phone (Door PIN used,
  Lobby PIN used, Wrong door PIN, … failed). `GET /api/door/pin/messages` reads it.

Where the messages come from:

| path | runs on | needs |
|---|---|---|
| email, hub's own watch (`routes/gmailpush.js`) | Fly | nothing else. Pub/Sub push subscription `gmail-watch-hub` on topic `gmail-watch` (project `status-hub-507320`) posts to `/api/gmail/push/<GMAIL_PUSH_TOKEN>` (Fly secret, local copy `~/.config/door-pin/gmail-push-token`); the hub reads history from `app_settings.hub_gmail_history` (a failed read is retried after 30 s and 2 min without waiting for the next notification) and renews `users.watch` at start and daily itself, each time also reading from the cursor: mail found by any read more than 10 minutes after Google took it in had no push, which is an error. Arrival is Google's own `Received` line (`lib/gmail.js` `arrivedAt`): `internalDate` can be the sender's Date, which is old when the sender's server held the mail. A PIN sent more than 10 minutes ago opens nothing |
| email to his iCloud address, hub's IMAP IDLE (`routes/icloudmail.js`) | Fly | `ICLOUD_EMAIL` / `ICLOUD_APP_PASSWORD` (Fly secrets); INBOX and Junk, read-only, cursor `app_settings.hub_icloud_uid`. Changing the Apple Account password revokes the app-specific one, which shows only at the next reconnect: a new one is made at account.apple.com and set with `fly secrets set`, which restarts the hub. A refused password is retried hourly |
| email, gmail-watcher `handlers/doorpin.py` | Mac, Pi | the second path if the push breaks; posts the same mail to the hub, which dedupes |
| text, data-layer `presence/textpin.py` (`com.jaredgantt.textpin`) | Mac only | the Mac awake: only it has chat.db. With the Mac off a texted PIN is not seen; email is the path for that |

A texted PIN counts only within 5 minutes of being sent (`textpin.py` `MAX_AGE_S`): Messages can write an old text into chat.db again under a new ROWID and guid during an iCloud re-sync, which neither the cursor nor the hub's guid dedupe catches. An older one is reported as an error and not sent to the hub.

The front door is unlocked by `doorCommand` (§ Bluetooth commands).

## Near-home trace (phone)

While the elevator watch runs (inside the 500 m home geofence), `apps/Sources/HomeTrace.swift` records
everything the phone senses, for picking the thresholds of a future entrance unlock (precise location,
or the stairs in front of the main entrance). Logging only: nothing acts on it.

- **Streams**, each sample a compact array with `t` in seconds from the chunk's `started_at`:
  - `alt`: `[t, relative altitude m, pressure kPa]` (every barometer sample, about 1 Hz)
  - `steps`: `[t, cumulative steps, cadence steps/s, pace s/m]` (every pedometer update)
  - `fixes`: `[t, lat, lon, horizontal accuracy m, altitude m, vertical accuracy m, speed m/s, course deg]`
  - `activity`: `[t, stationary|walking|running|automotive|cycling|unknown, confidence 0-2]`
  - `modes`: `[t, best|low]`, each accuracy switch
- **Accuracy switching** (`TracePolicy.swift`, cases in `apps/tests`): the keep-alive location manager runs
  at best accuracy (GPS, about one fix a second) while the motion activity is anything but stationary,
  and drops back to 100 m after two minutes stationary. An unknown activity keeps the current mode.
- **Battery:** best accuracy is the expensive part, so it runs only while he is moving near home (arriving,
  leaving, walking the grounds). Not yet measured: the `elevator-watch-start` / `-stop` client-log lines
  carry `phone_battery` for that.
- **Upload:** a chunk every 30 s and when watching stops, `POST /api/home-trace` → table `home_trace`
  (data-layer 00221), one row per chunk; the hub validates it (`lib/hometrace.js`, `test/hometrace.test.js`).
  A failed upload keeps the chunk and sends it again at the next cut. The first failure of a run is a counted
  occurrence (`home-trace-failed`, `ClientLog.warn`); still failing ten cuts in a row (about five minutes) it
  is raised as an error, once per run (`TraceUploadReport` in `TracePolicy.swift`, cases in `apps/tests`). The
  hub's own failed write of a chunk answers 502 (so the app keeps it) and is likewise an occurrence, not an error
  (`routes/elevator.js`, `test/hometrace-route.test.js`). `GET /api/home-trace/summary` feeds the pane's Trace section.
- **Retention:** about 60 days is enough; there is no pruning yet (todo).

    select started_at, jsonb_array_length(fixes) fixes, jsonb_array_length(alt) alt, activity, modes
      from home_trace order by started_at desc limit 20;
