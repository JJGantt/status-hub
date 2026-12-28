# Watchset

The rep counter's watch feature, as a Swift package the Status Hub watch app shows as a page
(`WatchsetPage`). One switch covers the whole workout: the watch streams device motion, recognises a
set when one starts, counts it live with a haptic and a spoken number per rep, closes it when it ends,
reports the count, uploads the raw recording, and goes back to watching for the next set.

The counter itself is the private package `JJGantt/Workset-Algorithms` (product `RepCounter`), pinned
by commit in `Package.swift` and fetched over SSH. `../SessionCore` is everything around it that has rules
(the session loop, the queues of reports and recordings, the shared hold), free of the counter so it tests
anywhere: `cd ../SessionCore && swift test`.

## What the app provides

`WatchsetHost`, installed once at launch, is everything this package needs from its app:

| | |
|---|---|
| `hold` / `release` | the workout session. watchOS lets one app hold a workout at a time and it must be an actively collecting one, or the app is suspended on wrist-down and most of a set's samples are lost. The app's workout hold provides it (`Watch/WorkoutHold.swift`) |
| `request` | the `workset` routes, authenticated as the app. Status Hub sends them to the hub (`/api/workset/*`), which forwards them to the data layer's `workset` edge function with the device token |
| `audioInUse` | true while the app holds the audio session (a recording, a spoken reply). The rep tones then play inside it, and `Feedback` neither reconfigures nor releases it |
| `log` | the app's log. `WatchsetHost.fail` sends a line with `level: error`, which the hub reports as a failure: a set report or an edit the server refused, a queue file that could not be read or written, the armed-watcher read (once per run of failures), device motion that is unavailable or that CoreMotion stopped with an error (`motion-unavailable`, `motion-failed`, once a run), a recording that could not be queued or was refused, the rep sounds. A send with no connection is a plain line, because its queue sends it again; a report that got through late is a `level: warn` line, which the hub counts |

`KeepAlive.shared.update(holding:)` is how the app tells the screens whether the session is holding;
**NOT PROTECTED** shows whenever it is not. A session lost while counting or recording is taken again when the
app comes to the front, which the app says with `Watchset.cameToFront()`.

## Behaviour

- **Capture.** `CaptureManager` reads device motion at 100 Hz in `xMagneticNorthZVertical`, so yaw is
  an absolute heading, plus CoreMotion's activity classification (recorded, gates nothing: real sets
  have logged `walking` at high confidence).
- **The session outlives the page.** The motion stream, the session and the recorder live in `WatchsetRun`,
  not in the views, so swiping to another page and back finds the count still running.
- **Every press shows at once.** Start, Stop and Discard change the screen first; the workout hold, the last
  counting pass and the file writes finish behind it.
- **A recording made with Record a set ends by itself after 10 minutes**, since its samples are held in memory.
- **Reporting.** `SetReporter` posts each finished set (reps, time, algorithm) as a report. The exercise
  and weight are not chosen on the watch: the rep watcher arms them and a database trigger attaches them.
  With nothing armed the report is kept and never becomes a logged set. The badge says what is armed,
  `not logging` when nothing is, and `can't reach server` when the question itself failed. It is read when
  the app hears on its workout stream that the watcher changed (`Watchset.watcherChanged()`), with a read
  every two minutes behind that.
- **A set is never lost to a missing connection.** `ReportQueue` (SessionCore) writes each report to
  `watchset-reports/` before sending, sends oldest first, one at a time, and keeps a report until the server
  answers with the stored row, across a relaunch. A resend cannot log the set twice: the server answers a
  report it already holds with that row. The set is logged as whatever was armed when it happened, however late
  it arrives. **+ / −** and **✕** work on a set not sent yet and travel with it. A report the server refuses
  outright is set aside as `.json.bad` and reported. The queue is retried with a growing wait, on every
  workout-stream frame and whenever the app comes to the front (`Watchset.flush()`).
- **Minimum set length.** A detected set under **6 reps** is not logged (Stop applies the same rule).
  Short real sets are entered by hand; the manual path exists so the automatic one can be strict.
- **Add** enters a count on the crown through the same path (algorithm `manual`), offered only between
  sets so one piece of lifting cannot become two logged sets. **Repeat** logs the last count again.
  **Discard** rejects the set being counted without stopping the session. **+ / −** and **✕** edit the
  report (only one from the last two hours), which edits the training log.
- **Recordings.** Every recognised set is saved as a CSV and uploaded to
  `workset-captures/workset/sensor_capture/<session>/motion.csv`. It is written to disk first
  (`watchset-pending/`) and leaves the queue only on a 2xx or a 409 (already stored); the queue is
  retried when the reports are. A refusal that may pass (a 401, a 5xx) ends the round, and nothing more is sent
  until a wait that grows from 5 s to 5 min is over; the least refused recording then goes first, so one the
  server cannot take does not hold up the others. A recording the server refuses outright is kept as
  `.csv.refused` and not sent again. A discarded or too-short set still uploads,
  marked `app_cancelled,1`, as a labelled false positive.
- **Every capture carries its verdict**: the app's count, the algorithm version and where each rep was
  counted. **Its `count` field stays 0**, because that is the field the tooling reads as ground truth.
  The CSV is all numeric (the loader floats every column).
- **Feedback.** A haptic and a pre-rendered number (`Resources/n1.wav` to `n50.wav`) per rep, the
  `locked` tone when a set locks on. Files rather than speech synthesis, because a synthesiser's first
  utterance starts late on a beat the lifter can feel.
- **Small-range movements** (shrugs, calf raises) barely move the wrist and are not counted.
