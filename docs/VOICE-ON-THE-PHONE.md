# Voice on the phone

Every microphone on the phone is a button: press to start, press to send, hold to throw away. The
phone has no always-on listening; the Mac and the ESP are the listeners (`LISTENERS.md`).

## A microphone button does not decide anything

There are six, and they are one recorder (`makeRecorder` in `voiceagent.js`) with different
destinations:

| button | where | its words go |
|---|---|---|
| navbar | every page's bottom bar | a voice command |
| navbar speaker | the phone home page's bottom bar, left of the navbar mic | a voice command whose replies are read aloud on this phone (below) |
| chat sheet | `cardRec`, `voiceagent.js` | a voice command, or the text box while pictures are pending |
| session view | `at.rec`, `cards/repos.js` | that session, as a follow-up; opened on the orchestrator, a voice command, or the text box while pictures are picked |
| `/mic` | `mic.js` | a voice command |

The recorder has no voice-activity detection and no timer: a recording ends on the second press and
everything recorded is sent. **Do not give it one.** A VAD on this path ends a recording at a
mid-sentence pause and discards any clip it judges silent, with no message — and on the phone it
judges whole spoken commands silent, so the button records, throws the words away and shows nothing.
That is why there is no `autoStop` option to turn on for one button.

**Press and hold (0.6s) on a button that is recording throws the recording away** (`bindMic`), the
same hold as the watch. Because a press on a recording button might become a hold, its send fires
when the finger lifts rather than on pointerdown; a press that starts a recording still fires on
pointerdown. A clip already on its way up cannot be thrown away. `docs/HUB-INTERNALS.md` has the
recorder's other guarantees (a recording ended underneath it — a timer, Siri, a call, the page hidden —
is paused and carried on, never sent half-said or dropped; an upload is bounded;
`cancel()` is the only way to end one without sending).

**In the app, a pressed recording is native and keeps going behind other apps**
(`apps/Sources/NativeRec.swift`, message `nativeRec`). WebKit stops a page's capture the moment the app
leaves the screen, so `makeRecorder` hands the recording to an `AVAudioEngine` tap under the app's `audio`
background mode whenever the handler exists: switching apps mid-sentence records straight through, an
interruption (a call, Siri, a timer) pauses the same file and carries on into it, and the stop tap gets the
whole clip back as base64 AAC (16 kHz mono) with its recorded seconds and its stream id, which then goes up
through the same outbox as any clip. It streams to the hub itself (`NativeChunks`) while it records, so the
stream keeps going while the app is behind another one; when it stops itself on a failure it buzzes, and
posts a notification if the app is not on screen. A page loading while the app records sends `reset`, which drops that recording (it belongs to no
recorder on the new page) and logs `nativerec-orphaned`.
The hub then recovers it from its stream a minute later, as below; the app deletes its own file, so whatever
the hub had not received by then is gone.

**What reloads a page mid-recording is usually iOS.** The page holds its own reloads off while it records
(`holdReload`, `shared.js`) and logs each as `reload`; WebKit's process for the page can still be taken while
the app is behind others, and the app's recording runs on without it. The app logs that as
`page-process-ended` with `active`, `recording` and `step` (`webViewWebContentProcessDidTerminate`,
`StatusHubApp.swift`; builds after 281): an occurrence in front or while recording, an error when the page
keeps dying in front, otherwise a plain line. A page lost behind other apps loads when the app comes back, not
before, because the loading page is what drops the recording (`apps/Sources/PageProcessRule.swift`, cases in
`apps/tests/run-page-process.sh`).

**The app holds ONE recording for the whole page**, and a `start` from any recorder replaces it, cancelled,
without telling the recorder that owned it. So the page tracks the owner (`nativeOwner` in
`voiceagent.js`) and hands the replaced recorder back to idle; otherwise its button stays live over a
recording the app no longer has and every later tap on it is lost. A `cancel` or a `reset` that
arrives while the app is still opening the microphone ends that start, so it never opens. App builds up to
274 ignore it and record on regardless, so a recording tapped off in that window is cancelled again when
it reports `rec` (`nativeAbandoned`). Each native recording logs
its end beside the app's `nativerec-start`: `nativerec-end` in `client_log` (src `phone`) with `how` —
`sent`, `held` (press and hold), `tapped-while-opening`, `replaced`, `error` — and `mic` (`quick` for the
navbar, `card` for every other button). A `tapped-while-opening` end also carries `own` (its recording's id, first eight characters) and `seen`, the last few events the app sent with their ids and page times, so a recording that never left "opening" shows whether the app's `rec` reached the page and under which id.

In a browser, or an app build without the handler, the recorder uses `getUserMedia`, and leaving the page
pauses it BEFORE the page closes the microphone: `watchMic`'s drop dispatches `hub:micdrop` first, and a
capturing recorder stops itself to hold its audio. Every pause and every
multi-part send is kept in `client_log` (src `phone`) as `voice-paused` and `voice-parts`, with each
part's size, so a command that loses its words across an app switch shows which part came up empty.

Starting a native recording, iOS can refuse to activate the audio session for several seconds even with
the app in front (`!pla`, "Session activation failed"; the refusals seen lasted 2.5 to 4.7 s), so
`NativeRec.swift` `activate` tries every 0.4 s for 6 s (`RecordLaunchRule.activateWithin`) before the start
fails with `Mic unavailable`. The button stays in its opening state meanwhile. A start that needed a retry
is logged `nativerec-activate-retried` as an occurrence, with `tries` and `waited`; one that still fails is
`nativerec-failed`, an error, with `active` (the app in front). Both carry `otherAudio` (another app
holding audio) and `sinceActive` (seconds since the app came to the front). Why iOS refuses is not known;
those two fields are there to show it.

The native recorder pauses itself on an audio interruption (a call, Siri, a timer) and carries on into
the same file when it ends (`NativeRec.swift` `interruption`). A `began` counts only once the audio has
stopped arriving: iOS posts some that stop nothing, so the recorder waits 0.6 s and pauses only if no
buffer reached the file meanwhile, logging `nativerec-interrupt-ignored` otherwise. It tells the page
`paused` and `rec` on `hub:nativerec`, and the page shows the button `armed` with `Paused` only on that,
logging `voice-paused` with `native: true`. Its `rec` takes `Paused` down again on every surface, including the
failure-only status lines (the chat sheet, the session composer). The resume logs `nativerec-resumed`,
and a recording that finishes still paused is reported as `nativerec-interrupt-unended`.

iOS does not always send the end of an interruption, so with the app in front and no call in progress the
recorder also takes the microphone back itself, trying once a second for a minute and at most three times
in one recording (`RetakeRule.swift`, `apps/tests/run-retake-rule.sh`). That is logged `nativerec-retaken`,
an occurrence. iOS never names what interrupted, so that line and the unended one carry what it does say,
at the pause (`p_`) and at the line (`n_`): `active` (the app in front), `otherAudio` (another app playing),
`silenceHint`, `calls` (calls in progress), `input` (the microphone in use) and `sinceActive`; and `tries`, `taken` and
`refusal`, the last error iOS gave a try.

App builds older than the recorder's own pauses (no `pauses` on their first
`rec`) are still read from the raw `hub:audiointerrupt`. A tap while paused sends what was recorded before the interruption.

**The page's own sound is one of the interrupters, so it is kept off while the app records.** WebKit
audio that starts under the recording's non-mixing session (the alarm clock's AudioContext resuming,
which WebKit does by itself when the app comes to the front, or the pop's media element) pauses the
recording about a second in. Every message to the app goes through one wrapper in `voiceagent.js`, which
holds `window.__nativeRec` from a `start` to that recording's `done`, `error` or `cancel` and announces
it as `hub:nativeactive`. For that span `alarmclock.js` suspends its context (a context the page
suspended stays suspended; an interrupted one does not) and resumes it after, an alarm ring still
forcing it back, and the pop is logged `played: false, held: 'recording'`. `voice-paused` carries
`page_audio`, the context's state at the pause, so an interruption the page did not cause shows as one.
The live Mac screen view is the third: WebKit starts audio as its peer connection comes up, so
`screen.js` opens no connection while `window.__nativeRec` is held, drops one still connecting when a
recording starts (`phone_stats.why` `recording`, counted by the Mac's agent), and connects when it ends.
A share already showing a picture is left alone. Coming back to the app reconnects an open screen view,
which is how a tap on the mic in that same second got interrupted.

## Every pressed recording streams to the hub

While a pressed recording runs, its audio goes to the hub about once a second (`/api/voice-chunk`,
`lib/chunkstream.js`), and the answer to each chunk is its acknowledgement. The page's recorder streams
its WebM slices (`ChunkStream` in `voiceagent.js`); the app's native recorder streams AAC itself
(`NativeRec.swift`); the Mac's double-tap-Control hub key streams its sox WAV (`~/.hammerspoon/voice.lua`,
source `mac-cmd`). The finished clip still goes up whole through the outbox and names its streams
(`streams=` on `/api/voice-command`), which marks them used.

**Dropped audio stops the recording while the user is still talking.** An acknowledgement saying
`damaged` means the capture holds under half of the time it recorded (the dropped-frames failure below,
measured from the stream's own timestamps as it arrives). That stops the recording on the spot, sends
everything recorded so far through the outbox exactly as a stop tap would, shows `Mic dropping audio`
on the button's status line, and reports it: the page as a client `error`, the hub as
`[voice-chunk] … DAMAGED`. The app also buzzes. The hub keeps at most 16 MiB of a stream (about 8.7
minutes of the Mac's 16 kHz WAV); chunks past that are acknowledged but not kept, so a stream past the cap
is never judged damaged, and only its first 16 MiB can be recovered if the device dies. The finished clip
has no cap and is still judged whole.

**A hub that stops acknowledging does NOT stop the recording.** A chunk unacknowledged for six seconds
means the hub is not receiving, which is what every deploy does for several seconds while it restarts.
Stopping there sent commands half-said, so instead the status line reads `Hub reconnecting… keep
talking` until an acknowledgement comes back, and the recording carries on: the whole of it is held on
the phone (the page's chunks, the app's file), the stream resends from the start when the restarted hub
answers 410, and the stop tap sends it through the outbox as always. Each stall is counted as an
occurrence (`voice-stream-stall` on `/api/clientlog`), not raised as an incident. A stall within a
minute of the hub's own start is counted as `… stopped acknowledging its stream during a hub restart`,
apart from the rest (`server/lib/streamstall.js`), so its watch can follow how often the hub is deployed
while the plain fingerprint keeps a tight watch for stalls the network caused.

**A stream that goes silent is used.** The app killed, the page reloaded, the phone gone from the
network for good: a stream with no chunk for a minute (thirty while it said it was paused or ended) is
LOST. Its audio is kept under `lost/` in the clips bucket, transcribed, enqueued as the command when it
was one (a dictation is only reported), and reported with what it heard. If the clip then arrives after
all, it is a duplicate unless it holds more than two seconds beyond what streamed, in which case it is
enqueued too — a command run twice is the price of never dropping the end of one.

A native recording whose stream went silent in state `rec`, with no `nativerec-end` beside its
`nativerec-start` in `client_log` and the app's launch lines (`watch-link` `activated`) soon after, is the
app process ending mid-recording. If it crashed or hung, its `app-crash` / `app-hang` line arrives when the
app next launches (`apps/Shared/CrashReport.swift`); with none, it was swiped away or killed for memory.

## The speaker button

Left of the navbar's microphone on the phone home page (`wfab-speak`, `navbar.js`). The same recorder
and the same press flow as the microphone (`quick` included), with `speak: true`: the clip goes up with
`speak=1`, and every reply to that command is read aloud on this phone in the hub's voice (`speak.js`,
`/api/tts`) — the orchestrator's own answer, and, when the command started a session, that session's
answer relayed back into the thread. Nothing else is spoken. `speakback.js` is the whole client side;
`docs/HUB-INTERNALS.md` § Spoken commands is the path end to end.

The press itself builds the page's `AudioContext` (`primeAudio`), because iOS lets a page make sound
only from a context a gesture started, and the reply lands long after the press.

## Opening the chat

Tapping the one-line prompt/reply strip on the home page (`#ph-conv`) opens the full thread sheet —
it is the conversation in miniature, so it is the obvious way into the whole of it, and it frees the
navbar slot the keyboard button held for the speaker button.

## A dead microphone is detected by the EMPTY TRANSCRIPT

An iOS capture track that loses the audio session produces zeros while still reporting
`readyState: 'live'` (see `ALARMS.md`). Nothing on the page can see that, and no recorder judges
silence itself.

So the signal is the one EVERY recorder produces: a clip with real bytes in it coming back with an
empty transcript. Whisper writes "Thank you." or a bare "." for a clip with no speech in it, and the hub
turns that phrase alone, and any transcript with no letter or digit in it, into an empty transcript
(`heard()` in `lib/transcribe.js`), so empty means the microphone reported nothing — and a dictation
that heard nothing is never typed into a session as a message.
`deliverVoice` marks the stream dirty there and the next press re-acquires. Clips under 2KB are
exempt — too short to contain anything is not evidence of a dead device.

The loud failure is covered separately: a track that ENDS announces it, so `mic()` attaches an
`ended` listener when it acquires.

## A capture that DROPS FRAMES is caught by the hub, from the clip

The phone's capture can keep one audio frame in about nine while its track reports live and unmuted:
36.7 seconds of talking arrives as 4.2 seconds of chopped fragments, at an effective 5.5kHz where a
sound clip is 48kHz — a sample-rate mismatch somewhere beneath the page. Whisper hears the fragments
as noise and writes `Thank you.`, which would otherwise be enqueued and acted on. Nothing the page can
read shows it; the clip does.

So `/api/voice-command` measures every clip that carries a `dur` of a second or more: `clipSeconds`
(`lib/transcribe.js`) reads the audio's length from an MP4's own boxes in-process (`lib/mp4.js`), and
only for any other format off its packet timestamps with an ffmpeg stream copy, and a clip holding under half its recorded time is DAMAGED. **A damaged clip is still a command**: what
survived is transcribed and acted on, the clip is kept, the hub logs `[voice-command] DAMAGED` as an
error (so the ops responder investigates), and the answer carries `capture: 'damaged'` so the page
replaces its microphone. A recorded command is never answered with "try again". A pressed recording
that comes back with no words at all is kept under `unheard/` in the clips bucket and reported the same
way. A watch recording that was streamed (`/api/voice-live`) is measured from its ADTS frame headers
instead (`adtsSeconds`, `lib/livestream.js`), which is instant. Measured over every stored clip, sound
ones hold 95-101% and damaged ones 11-12%.

The page's recovery escalates (`captureDamaged` in `voiceagent.js`). First a fresh capture: every
track stopped and the device asked for again. If a clip recorded AFTER that reset is damaged too, the fault is below the stream and
the page reloads, which discards every AudioContext, media element and capture the page owns at once.
The reload waits for the outbox to drop the clip, so it is never resent.

**The trigger is not yet known.** Every damaged clip beacons `ev: "mic-damaged"` to the hub log with
the track's settings (`sampleRate`, device label), the audio devices present, how long the page has
been up and whether Guided Access is on; every device arriving or leaving beacons `mic-devicechange`;
every acquisition beacons `mic-device` with the label it got (the capture is pinned to the built-in mic,
`acquireBuiltIn`, so AirPods are never the input — `HUB-INTERNALS.md`). A route change under the held capture (AirPods, a car) is the first suspect. Read those two side by
side the next time it happens. Fly keeps only the last hundred or so log lines, so read them soon.
