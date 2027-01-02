# The Mac's screen, live, on the phone

One of the capabilities in the shared `~/CLAUDE.md` § What each machine can do (claude-config `shared/CLAUDE.md`), which lists the rest.

The whole Mac display streamed to the phone's session view and driven from it: a tap clicks, a long
press right-clicks or drags, one finger dragging scrolls, typing goes straight to the Mac. It is a
session tab (`cards/repos.js`, kind `screen`), opened by the monitor button in the session bar or by a
`mac-screen` / `mac-chrome` handoff's push (docs/HANDOFFS.md). It is the only view of the Mac. Opening
it from a handoff, or from a session with one waiting, puts that handoff's app or tab in front on the Mac
(docs/HANDOFFS.md); a handoff adds nothing else to it: no framing, no Done or Cancel, nothing that limits where he taps. The session
sees his input pause (data-layer `shareInput` counts it against the open ask and nudges the session) and
closes the ask itself.

## The path

1. The phone (`public/screen.js`) fetches ICE servers (`GET /api/screen/ice`), builds a receive-only
   video offer with a data channel `input`, waits for its relay candidate (at most 2 s; no trickle), and posts it
   (`POST /api/screen`) with an id it chose, so it can report on a share whose start it never heard back about.
2. The hub (`routes/screenshare.js`) inserts a `screen_shares` row carrying the offer and the Mac's own
   TURN credentials, and the hub's signature over its id and offer (`token`, HUB-INTERNALS § Signed command
   rows).
3. The Mac's screen agent (data-layer `src/screenAgent.ts`, inside the handoff agent's process) refuses a
   row whose token does not verify (marked `failed`, reported), then claims the row and starts `hands/bin/screenshare` (data-layer `hands/screenshare.swift`), which answers as soon as its own relay candidate is in (at most 2.5 s).
   The agent writes the answer back; the phone's held `GET /api/screen/:id?wait=20` is woken by the
   row's realtime update and returns it.
4. Media flows peer to peer, or through the TURN relay. Input comes back on the data channel and the
   helper posts it as CGEvents at the display's coordinates: input is screen-wide, not tied to a tab
   or window, so a popup, a new tab or a system sheet takes his taps like anything else on screen.
   The phone still draws a tap's mark when the channel is not open and the tap goes nowhere, so the
   first input it cannot send is reported (`console.error`, to `/api/clientlog`). Every input it does
   send is counted (`inputs_sent`), and so is every one the helper receives (`stats.inputs`). Three
   minutes after the end, the agent reports any shortfall (data-layer `screenAgent.ts` `inputsLost`).
5. It ends when the phone closes the tab (it sends `bye`), when the connection fails or stays
   disconnected for 10 s, or if nothing connects within 30 s of the answer. The phone then posts its
   receiving counters (`POST /api/screen/:id/stats` → `phone_stats`); the agent records the Mac's
   sending counters (`stats`), the path, and why it ended.

## The Mac side

- **Capture**: ScreenCaptureKit, the main display, at its framebuffer's pixel size, up to 30 fps, cursor
  included. A still screen produces no frames, so the helper hands the newest frame over again after a
  second of stillness: without it the encoder has nothing to answer a key-frame request with, and the
  phone stays frozen after a lost packet.
- **Encode**: H.264 on VideoToolbox, through libwebrtc's default encoder factory. Browsers offer H.264
  at level 3.1, which caps a frame at 1280x720, and libwebrtc then sends **no video at all** for a
  larger display rather than a smaller one. The helper reads the offer's H.264 lines as level 5.2
  before applying it; every phone decodes that in hardware, and `level-asymmetry-allowed` makes the
  receiver's level the one that bounds the sender.
- **Degradation**: `maintainResolution`, so a tight link costs frame rate, not legibility.
- **Grants**: the helper runs as a descendant of `hands-launch`, which holds Screen Recording and
  Accessibility (data-layer `docs/HANDOFFS.md`); nothing new is granted. Without Accessibility the
  picture still comes and every touch is dropped, logged once.
- **WebRTC framework**: Google's libwebrtc, the macOS slice of stasel/WebRTC, pinned in
  `hands/build.sh`, fetched into `hands/vendor` (gitignored) and copied beside the binary.
- **The firewall**: macOS asks once per build whether `screenshare` may accept incoming connections.
  Denying it still works in practice (every connection starts with an outgoing check from the Mac),
  but Allow keeps the direct path on the home network.

## The relay: `jared-turn` on Fly

coturn (`status-hub/turn/`), one shared-cpu machine in `iad`, dedicated IPv4 `169.155.63.221`. On the
same wifi the share goes direct (`host`); on cellular the phone usually cannot reach the Mac's NAT and
it goes through the relay. Listens on UDP and TCP 3478 and TCP 443; relay ports UDP 50000-50099.

- **Fly delivers UDP only to sockets bound to `fly-global-services`**, and replies must leave from
  that address, so `entrypoint.sh` binds the listener and every relay socket there and announces the
  public IP as its external address. Binding `0.0.0.0` starts cleanly and relays nothing.
- **Credentials** are coturn's REST scheme: username `<expiry>:<who>`, password its HMAC-SHA1 under
  `TURN_SECRET`, set on both `jared-turn` and `jared-status-hub` (and kept in `~/.config/turn/secret` on
  the Mac). The hub mints them per request, valid 12 hours; the relay keeps no user list.
- **The relay refuses private peer addresses**, so it cannot be used to reach Fly's own network.
- **Fly's TCP proxy connects to the machine's primary eth0 address**, not `fly-global-services` (a
  secondary address on the same interface), so the TCP listener is bound there as well; without it every
  TURN-over-TCP connection is refused.
- Deploy: `fly deploy` from `turn/`.

## Phone gestures

**One finger acts on the Mac, two move the picture**, at every zoom. So a scroll never depends on how far in
he is, and is never taken for a zoom.

| gesture | on the Mac |
|---|---|
| tap | left click; two taps close together are a double click |
| held still 0.55 s (the mark turns orange) | right click as it lifts; moved first, a mouse drag, let go at its last point on the picture |
| one finger drag | scrolls whatever it started on, up and down or sideways as it set off |
| two fingers | zoom and pan the picture, never past its own edges (smaller than the stage, it stays wholly inside). **Fit**, there only once he has done this, frames it again |
| typing | each character as typed; the phone's delete and return as keys (§ The controls) |
| **Paste** | the phone's clipboard, typed into whatever has focus on the Mac, without a trailing line break; the app reads it (`apps/Sources/ClipboardRead.swift`, message `clipboard`; `public/paste.js`) and iOS asks to allow the paste. The page's own `navigator.clipboard.readText()` was refused on all three tries logged from his iPhone, so it is used only in a browser or an app build without the handler |

Every step of a scroll carries the point where the finger STARTED. The Mac scrolls what is under its pointer,
and a finger scrolling a dropdown soon leaves it, so sending the finger's current point hands the rest of the
swipe to the page behind. A finger that starts off the picture scrolls what the pointer is already on, the last
thing he tapped. `test/screengestures.test.js` drives all of this by touch, with a stand-in for the Mac.

## The controls

**One row, about 45 px, and nothing the phone's own keyboard already has.** The keyboard button, Paste, Fit (only
once the picture has been moved), a word when the share fails, and × to close. While typing, ⋯ takes ×'s place
and swaps the row for the keys a phone keyboard lacks: ⌘ (then a key or letter), esc, tab and the arrows. Keep
it at one row: with the keyboard up, every other row comes off the picture.

- **There is no text box to see.** The keyboard types into an invisible input, which is reset after each
  character to one invisible character, never to empty, because iOS sends nothing for delete in an empty box.
- **The keyboard covers the page rather than resizing it**, so while it is up the view is padded to the part
  `visualViewport` says is still showing, and a fitted picture refits into that. A zoomed one keeps its zoom and
  is moved only if the last thing he tapped would be hidden. The session's own bar and tabs are hidden meanwhile.
- The input sits at the TOP of the view: iOS pans the page to bring a focused input above the keyboard, which
  would push the picture off the top.
- **A tap on the Mac or on a control keeps the keyboard up** (the touch's default, which moves the focus, is
  prevented), so he can go from field to field. The keyboard button closes it.
- If less than 100 px of the picture is left a second after the keyboard is asked for, that is reported.

`test/screengestures.test.js` drives this with a stand-in for the keyboard; headless Chrome has none, so how iOS
itself pans and what its own bar above the keyboard takes are seen only on the phone.

A drag that starts on the picture never swipes back out of the session: the session view's swipe-back
(`swipeBack` in `cards/repos.js`) ignores any touch that starts inside `.ho-stage`, which the handoff tap
screen and the live Chrome tab share. The picture's own `preventDefault` stops only the browser's
scrolling, not that handler.

## Measured

Through the live hub, Mac and browser on one network, 1280x800 display: the agent hears the row about
0.4 s after it is asked, answers at 1.2 s, connects at 1.8 s; the picture is on glass under 3 s after
the session opens. Encode about 4.5 ms a frame on VideoToolbox. Forced through the relay from the same
network: about 136 ms round trip, since both ends relay through `iad`; TURN over TCP 443 alone also
connects.

**The first share after a rebuild takes several seconds longer** (about 6.5 s to answer, measured):
macOS checks the newly signed binary and framework on their first launch. Every share after it is fast.

## Ending

A page torn down without Close (a deploy's reload, the app closing) sends `bye` on `pagehide`, so the
helper ends the share as `bye` rather than waiting ten seconds on a dead connection and reporting it failed.
The app going to the background ends the share the same way, on `visibilitychange` to hidden, because
iOS freezes the page without firing `pagehide`; coming back opens a new share.
A `bye` lost on the way is resent only while the connection is open, so a closed view keeps its connection
until the Mac ends its side, at most 2 s (`BYE_MS` in `screen.js`).
A device that opens a new share (its page reloaded) has its earlier one ended by the screen agent as `stopped`,
matched by the request's user agent, so two shares of one device never overlap. A capture macOS stops on its own ("Stream was stopped by the system", which one share's helper tearing
down its capture can cause in another's) is started again; three stops within a minute end the share.

When the screen agent starts, every share this machine claimed that is still `new`, `answered` or
`live` is ended as `agent restarted` (its helper died with the agent); one that was `live` is reported,
since its viewer was cut off.

## Failures

- A share the Mac does not answer in 20 s is reported by the hub (the Mac asleep, its agent down, or
  its realtime channel deaf look alike).
- The agent reports any end that is not `bye`, `stopped`, `disconnected` or `closed`, and a helper that
  exits without saying why. A `failed` end waits 3 min for the phone's `phone_stats` first: a page iOS
  froze stops answering, so the Mac sees a dead peer, and when the phone's stats carry `frozen_ms` the
  end is the occurrence `… share ended: failed: the phone's page was frozen Ns` (the phone has counted
  the freeze itself, below). A viewer closed or sent to the background before the connection is up
  cannot send `bye` (the data channel is not open yet), so that also ends `failed`; stats with `why`
  `closed`, `hidden` or `recording` (dropped because the app began recording, which a connecting share
  would interrupt) make it the occurrence `… share ended: failed: the phone left before it connected
  (<why>)`. Stats with a `first_picture_ms` did connect, so `closed` there is the error: the link died and
  the phone did not see it. A viewer torn down while its start request is still in flight (iOS suspending the page cuts the
  reply) reports that share as it goes, and again once the request ends, in case the row was not there yet; a
  start that ends after its connection was replaced touches nothing of the newer one. No stats by then, or stats with any other `why` and no freeze, and it is the error.
- The phone reports a share that never showed a picture (`console.error`, reported through
  `/api/clientlog`). When its 25 s timer fires more than 2 s late, iOS froze the page while it stayed
  `visible` (no `visibilitychange`, so no `bye`), the viewer could not connect, and the end is an
  occurrence instead, `… the page was frozen Ns`; the page's request failures in the next 3 s are
  occurrences too (`shared.js` `noteWake`). A share the screen agent ended `stopped` for a newer one from the
  same device is the occurrence `… replaced by a newer share from this device`, whether the phone sees the
  `stopped` while waiting for the answer or reads it from the row when its connection fails. A share
  replaced after it was showing is the occurrence `… a live share was replaced by a newer share from this
  device`. The screen agent posts no answer for a share it has already replaced.
- The hub reports a share whose time to first picture is over three times the median of the last
  twenty. Its second line says where the time went (`phone_stats.steps`, ms from the ask to each of asked, answered and
  connected) and what had arrived by the first picture (`phone_stats.at_first`): one or two frames decoded means the
  first was slow to arrive (the network), many that they came and were not drawn (the phone). The phone times it from the ask or from its pane first showing, whichever is later: a share
  that reconnects on a return from the background while its pane sits behind the conversation draws
  nothing until that tab is opened, and that wait is `phone_stats.unshown_ms`, not the share's speed.
  A share asked for within 30s of the hub process starting is an occurrence, not an error: its time
  includes the restart (sockets reconnecting, ffmpeg warming), and a deploy mid-share is not a slow share.
- **A gesture that does nothing** is seen by no other check, since every message was sent and received. The
  phone judges each scroll by the Mac's picture around the finger, before it and 0.9 s after (`differs` in
  `screen.js`: a scroll changes the picture all the way down, the pointer and a lit-up row only a strip or
  two), and two fingers by whether the picture moved. One is ordinary, the end of a list, so all are counted
  (`phone_stats.gestures`) and three in a row are reported, once per share, with how
  far each scrolled, where it started and what was under it there (a page that fits the screen, such as a sign-in form, has
  nothing to scroll, nor has an open dropdown whose list fits). The Mac answers a scroll's first step with the app
  whose window is there and whether it is an open menu, never the window's title. A scroll that only lights up
  rows without moving them can still pass as working.
- A screen exists on one machine, so there is no fallback machine.

## When the picture fails

- **The Mac says when it ends a share.** The helper sends `{"t":"end","why"}` on the data channel as it
  ends, `why` `replaced` when the agent stopped it for a newer share from the same device, so the phone
  drops a dead share at once instead of showing its last picture until the connection times out (about
  15 s), during which every tap goes nowhere.
- **A connection that goes down is covered at once.** On the connection's `disconnected` the picture gets the
  spinner and no tap is sent (the channel still reads `open`, and would deliver them late if it came back). A
  blip mends on the same share. Still down after 2.5 s, usually the phone moving to another network, which
  the old share has no path to, it is given up as `why` `disconnected` and a new share is opened. The Mac then
  counts the old share's end, and any taps sent in the seconds before the drop showed, as occurrences
  (`… the connection dropped and the phone reconnected`). `phone_stats.link_drops` is how often the
  connection went down.
- **A share that was showing and drops** (the Mac's agent restarted, the network changed) reconnects by
  itself, up to three times a few seconds apart, before the Retry button appears; a try that gets no picture
  is an occurrence, the last one an error. One that was
  **replaced** by a newer share from the same device does not: it shows Retry. Two viewers on one phone
  that both reconnected took the share from each other every 18 s or so, each losing the taps sent to it
  in between.
- **A black picture is answered with a fresh share.** Frames can arrive and be drawn black (on iOS, a video
  started while its pane was hidden draws black once shown), which every other check reads as working. So
  a frame is sampled every 2 s, and a picture black for 6 s while visible gets a new share; a fresh share
  that is black too shows Retry. A stage going
  from no size to a size also re-attaches and plays the stream, which is the fix for the hidden-pane case.
