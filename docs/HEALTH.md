# Apple Health

Everything Apple Health holds reaches Supabase through the iPhone app, because Health has no
cloud API: the only reader is an app on the phone. Sleep has its own table and its own doc
(`docs/SLEEP.md`); this is everything else.

    watch / phone ─(Apple's sync)─▶ Health on the iPhone ─▶ HealthSync.swift ─▶ POST /api/health/samples ─▶ health_samples

- `apps/Sources/HealthSync.swift` asks for read access to every quantity type in its list (heart,
  vitals, body, activity, workout metrics, mobility, audio, nutrition other apps write), the event
  categories (stand hours, mindful minutes, heart-rate and rhythm alerts, ...) and workouts. ONE
  observer and ONE anchored query cover all of them, posted 2000 samples a page; the anchor commits
  only after the hub answers 200. It asks for sleep in the same Health sheet and starts `SleepSync`
  once that is answered, so there is one sheet rather than two.
- **A delivery while the phone is locked cannot read Health.** Its store is encrypted then, and the
  query fails with `errorDatabaseInaccessible` (code 6). Both syncs send that as `ClientLog.warn`, an
  occurrence the responder counts rather than raises, and run again on
  `protectedDataDidBecomeAvailable`. Any other query error is `ClientLog.fail`.
- **Adding a type to the lists is not enough on its own.** The single anchor is a position in
  Health's whole history, so a type added later is read only from that position forward. Change
  `anchorKey` in the same commit to re-read everything; the UUID upsert absorbs the resend, except for
  merged energy (below), whose merged rows must be deleted first or they are counted twice.
- Values are in the unit Health itself displays for the type (`preferredUnits`): count/min for heart
  rate, ms for HRV, kcal, count, %, degC. A quantity whose unit Health will not name, or whose value
  is not finite, is skipped — one NaN in a page fails its JSON, and an unpostable page stalls the anchor.
- `POST /api/health/samples` (routes/healthdata.js, behind the auth gate) upserts by HealthKit UUID and deletes
  the UUIDs Health removed. It accepts any `type`, so the server needs no change for a new one.
- **The hub paces it.** A page of N rows earns the next page a gap of N / 100 seconds (`HEALTH_ROWS_PER_S`),
  stretched to ten times the write's own duration when the database is slow and to a minute after a
  failed write (logged as a warning; three failures in a row are logged as an error and reach the ops
  responder); a page inside the gap gets `503` + `Retry-After` before Supabase is touched, and the
  phone waits exactly that long and resumes from the same anchor. Live deliveries are a few rows and
  never wait. The full-history read is millions of rows: unpaced it wrote ~1.3M in twenty minutes and
  starved the database's disk until Postgres stopped answering, because each random-UUID insert dirties
  its own index page. Raising the rate, or changing `anchorKey` to re-read everything, is a load on the
  database to size first.
- **Active and basal energy are merged to the minute.** While a workout session runs the watch writes
  both every ~3 seconds, all day if the session is left running, and held raw they were 2.1M of 2.3M
  rows and outgrew the database's memory. After each page that carries them, the hub calls
  `merge_recent_energy_samples()` (data-layer 00169), which sums samples shorter than a minute and two
  to thirty days old into one row per type, source and minute (`metadata.merged` = how many). Every
  minute, hour and day total is unchanged; the individual sample UUIDs are gone, so a deletion in
  Health of one of them changes nothing here. The two-day wait is past the phone's resend of a failed
  page, which would otherwise be counted again.

## The table

`health_samples` (data-layer 00136): `type` is the HealthKit identifier with its prefix dropped
(`heartRate`, `restingHeartRate`, `heartRateVariabilitySDNN`, `stepCount`, `activeEnergyBurned`).
Quantities carry `value` + `unit`; categories carry the raw HKCategoryValue in `value` and no unit;
workouts are `type = 'workout'` with the activity in `label`, duration seconds in `value`, and the
workout's per-type statistics in `metadata.stats` (avg/min/max/sum per type).

Heart rate is the bulk: a reading every few minutes at rest, every few seconds in a workout.

## Reading it

The data MCP's `get_health_data` is the way in for voice and sessions — no type lists what exists,
then per-day rollups, `sleep` per night, `workout` per workout, `readings: true` for raw samples in a
window. It reads three SQL functions from data-layer 00137 (`health_types` replaced by 00200): `health_types()`, `health_daily(type,
from, to)` and `sleep_nights(from, to)`. Days are New York calendar days, not the hub's 4am day.

## What it is not

**Not live.** iOS decides when to wake the app for a background delivery — roughly hourly for most
types, and sleep only after waking — so nothing here can react to heart rate as it happens.

## Prerequisites

The same as sleep: the App ID's `HEALTHKIT` capability, and the user's grant on the Health sheet the app
shows at the first launch after an update that asks for new types. Denied, queries return nothing
and nothing errors; Health → Sharing → Apps → Status Hub is where it is changed. HealthKit never says
whether read access was granted, so what is reported (`ClientLog.fail`) is the request itself failing
(`health-auth-failed`, `sleep-auth-failed`), an observer query's error (`health-sync-failed` /
`sleep-sync-failed`, step `observer`), and every type whose background delivery was refused, in one line
(`health-background-delivery-failed`, `sleep-background-delivery-failed`).
A page the hub does not accept is `health-sync-failed` step `post`, with `error` saying why: `status N`
(the hub's own 502 is also reported by the hub), `no token` or `encode`. The anchor is not committed, so the
next delivery sends the same page again. A transport error (no answer reached the phone: a timeout or a lost
connection, typically iOS suspending the app mid-request in a background delivery) is the same event at
`level: warn`, counted rather than raised, and the sync runs again 60 s later as well as on the next delivery.

## Checking it

    curl -s "$SUPABASE_URL/rest/v1/rpc/health_types" -X POST -H "apikey: $KEY" -H "Authorization: Bearer $KEY"

The hub logs `[health] +N -M (sent K) <ms>` per post (`fly logs -a jared-status-hub`).

# Withings scale

Weigh-ins from the Withings scale are meant to land in `weight_log` by themselves:

    scale ─(Wi-Fi)─▶ Withings cloud ─(notify, appli 1)─▶ POST /api/withings/notify/:token ─▶ getmeas ─▶ weight_log

- `routes/withings.js` holds the webhook (authenticated by the secret path segment
  `WITHINGS_WEBHOOK_TOKEN`), the OAuth connect (`GET /api/withings/connect` answers the authorize URL with
  a state signed by the client secret; `GET /api/withings/callback` exchanges the code) and an hourly
  backstop. `lib/withings.js` is the client and `weightRows`, the rule from measure groups to rows.
- Rows carry `source = 'withings'` and `external_id` = the Withings measure-group id, unique, so the
  webhook and the backstop can both write a reading and it lands once. A reading Withings marks
  ambiguous (attrib 1, it could not tell whose weight it was) is not stored and is logged as a warning.
- Nothing taken before the account was connected is imported: the first sync only sets the cursor, and
  every group older than `withings_auth.connected_at` is dropped, also when Withings later reports it as
  changed.
- The backstop re-creates a missing notify subscription and reports it, and reports any reading more
  than 15 minutes old that only it found (the webhook missed it).
- Tokens live in `withings_auth` (one row, service role only). Withings rotates the refresh token on
  every refresh; `store.write` PATCHes the row so the cursor and `connected_at` survive.
- The developer app is "Status Hub" in the "Jared Gantt Personal" organization on the Withings
  developer dashboard (Public Cloud, Development environment), with the callback URL as its one
  registered URL. Fly secrets: `WITHINGS_CLIENT_ID`, `WITHINGS_CLIENT_SECRET`, `WITHINGS_WEBHOOK_TOKEN`.

**Not connected: Withings+ is required.** Withings now gates sending measurements to any connected app,
and to Apple Health, behind its paid Withings+ membership for accounts or devices from 13 October 2026
on; the authorize page shows a paywall instead of Allow. With no `withings_auth` row everything above
is idle. Once he is a member, the connect is `bin/hub GET /api/withings/connect`, open the URL in a
browser signed in to Withings, and Allow.

## What the trend counts

`weight_log` keeps every reading. The trend, the maintenance estimate and the macro split read the view
`weight_trend` (data-layer migration 00414): one weigh-in per day, the first of the day, and a scale
reading only when taken from 4am to 2pm; after midnight it is still the evening's weight. Manual entries
are exempt from those hours because their
`logged_at` is when the number was said, not when he stepped on the scale.
