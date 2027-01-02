# Handoffs: a session asks Jared to do a step on a screen

One of the capabilities in the shared `~/CLAUDE.md` § What each machine can do (claude-config `shared/CLAUDE.md`), which lists the rest.

A session can also drive a screen itself with `drive_screen` (`handoffs.driver = 'session'`): the same
rows and agents, pushed to his phone so he can watch, but nothing is asked of him (data-layer
`docs/HANDOFFS.md`, which is the home for the rules). When that session then hands him the same screen, the row is handed over in place
(`driver` cleared) and pushed again, so one screen is one handoff on his phone.

A session blocked on something only Jared can do (a sign-in, a 2FA code, a captcha, a choice that is
his) calls the data MCP's `request_handoff(target, note)`. On the Mac that puts an app or a Chrome tab in front on
the Mac's screen, and he goes to the live view of the Mac; opening it from the ask puts the same thing in front
again (`POST /api/handoffs/show`, below). For the Pi's browser, and on the watch, he gets a screenshot; where he taps is clicked on the real screen, what he types is typed there, and a fresh
screenshot follows each action until he presses Done or Cancel. The tool call returns as soon as the
screenshot is up; when he finishes, the session is sent a follow-up saying how it ended, which starts its
next turn. Nothing waits on him in between. The data side (tables, targets, the agents, the Mac's grants) is
data-layer `docs/HANDOFFS.md`.

## The path

1. `request_handoff` inserts a `handoffs` row (`session` = the caller's `HUB_SESSION_ID`).
2. The agent on the machine that owns the target screenshots it into `shared-images` and sets the row
   `open`, `seq` 1.
3. The hub (`server/routes/handoffs.js`) hears that over realtime and:
   - pushes `kind: 'handoff'` with `handoff_id` and `session_id` (titled with the session's name, the
     body the session's note);
   - puts the handoff on its session's row (`handoff` in `/api/sessions` and `/api/sessions/:id`), as a
     permission prompt is, so the session view shows it for as long as it waits. One per session: an ask of his
     before a screen the session drives, then the newest by creation (never by `updated_at`, which every
     screenshot bumps). A Mac handoff is no tab on the phone (below), so it never opens a second
     live view, which would be a second screen share from one device.
   A Mac ask: tapping its link or push, or the session's Mac button, opens the Mac view and posts
   `/api/handoffs/show` (`bringUp` in `cards/repos.js`; `{id}`, or `{session}` for that session's newest ask, open or
   queued). It inserts a `show` action and the Mac puts the ask back in front (data-layer `docs/HANDOFFS.md`). The view
   opens without waiting on it. Going back to a Mac tab already open sends it `soft`. A row that turns `open` because he
   opened it is not pushed to him.
4. He taps or types: `POST /api/handoffs/:id/act` inserts a `handoff_actions` row; the agent acts on the
   screen, clears any typed text, screenshots, and bumps `seq`.
5. Each client holds `GET /api/handoffs/:id?after=<seq>&wait=40` open; the hub answers it the moment the
   row's `seq` passes `after` or it ends. A held request answered by the agent's update, not a poll; the
   40 s only bounds one request, and the client asks again.
6. Done or Cancel ends the row, and the agent sends the session a follow-up (`[Handoff <id>] …`) saying
   how it ended; that message wakes the session. A tap or typing is acted on only while the screen still
   matches the screenshot it was made on (data-layer `docs/HANDOFFS.md`); otherwise he is sent the screen as
   it is now.

**One at a time on a screen.** A second session's ask on the Mac's screen waits as `queued` until the
open one ends, or until he opens its link; the hub shows and pushes it only when it turns `open`, titled with its session's name like
any other (data-layer `docs/HANDOFFS.md`).

## Where he sees it

| surface | what |
|---|---|
| phone, session view | a Mac handoff is no tab: he works it on the Mac view (below). A `pi-browser` one is a **Handoff tab**, beside the conversation (`cards/repos.js`, session tabs): it comes to the front when the handoff arrives while the session is open, but opening the session lands on the conversation (only the notification opens it on the handoff); he can switch to the Session tab to read something (a number to type) and back without losing either; a Handoff tab closes itself once the handoff ends |
| phone, notification | the banner opens the handoff's session on its Mac view, or its Handoff tab for the Pi (`Push.swift` → `PageLaunch.handoff` → `window.__openHandoff` → `__openHandoffTab`) |
| phone, Mac targets | `mac-screen` and `mac-chrome` open the session's **Mac** view, the same live whole screen as the session bar's monitor button (`public/screen.js`, docs/SCREEN.md). Opening it from the ask puts the ask's app or tab in front on the Mac; the handoff adds nothing else to it: no framing, no Done or Cancel, no limit on where he taps. His input there counts against the open ask (data-layer `shareInput`), which nudges the session to look, and the session closes the ask itself |
| phone, tap screen | `public/handoff.js`, drawn inside the tab: the whole screen, framed at first on the part that matters; one finger pans, never past the screenshot's edges, two pinch to zoom, a tap that did not move clicks there; the box and Type to type; Enter, Tab, Refresh, Cancel, Done |
| browser | `/handoff/:id`, the same tap screen as a page; with no sessions pane (the kiosk) a notification draws it over everything |
| watch | the session page's card (`handoffCard` in `SessionsView.swift`; the notification opens the session); full screen in `HandoffView.swift`: touching the picture aims, the Click button clicks (below) |

**He starts on the part that matters.** The agent captures the whole screen (`mac-screen` and
`mac-chrome`: the display the app is on, with the app brought to the front; `pi-browser`: the
viewport) and stores it as `full_image`, with `focus`: the session's `region` (fractions of the
screen or page) or, on the Pi, a CSS `selector`'s element, followed as the page changes, as
fractions of it. The phone draws `full_image` framed on `focus` and pinches out to the rest. The watch
has no room for that, so `image` is the focus cropped out (`cropPng`), and its expand glyph sends the
`view` action, which flips `whole` and makes `image` the whole screen.

A tap is sent as fractions (0-1) of the picture it was made on, so it lands in the same place whatever
size the picture is drawn at: the phone's carry `full` (fractions of `full_image`), the watch's do not
(fractions of `image`).

**On the watch a touch aims and a button clicks.** A fingertip covers far more of that display than a tick box does. The picture is
a still one (a new one comes only after an action), over the whole display with no bars. A tap puts a target on
it; a drag moves the target by as much as the finger moved, wherever the finger is, so the finger never covers it; the crown
zooms in on it (1-6x), and zoomed in the picture scrolls along with it, so there is no separate pan. **Click**, there only with a target
placed, clicks that spot. The `…` button opens the rest: Type, Enter, Whole screen / Crop, Refresh, Done, Cancel, and Close, which
leaves the ask waiting. Both go while the target is dragged. The geometry is `HandoffAim` (`apps/tests/run-handoff-aim.sh`);
`apps/tests/run-handoff-tap.sh` works the controls in the simulator against a stand-in hub.

The click lands on what he was looking at, or nowhere. It carries the `seq` of the picture the target was aimed on; one that replaced
it counts only after 0.7 s on screen. The agent refuses it when that picture no longer matches the screen, overall or right around
the spot (data-layer `docs/HANDOFFS.md`), and sends the screen as it is now. The hub ships the row's `taps`, which only a click that was made moves: made,
the target goes and the watch plays its success tap; refused, it plays the failure one and the target stays on the new picture.

**Where his typing will go.** With every Mac screenshot the agent reads the focused field (`typing_into`,
data-layer `docs/HANDOFFS.md`); the tap screen outlines it on the picture (blue for a password field, green
otherwise) and the Type button names it (`Type → Password`). A tap that lands a field away from where he
aimed moves the focus, and this is how he sees that before typing.

## Things that are not obvious

- **What he types never reaches the session.** It goes device → hub → `handoff_actions.text` → the agent,
  which nulls it once typed. The session is told only how many times he typed.
- **The open handoffs live in the hub's memory as a cache** of the `handoffs` table, loaded at start and
  kept by realtime. Every held request reads the row itself first, so a deaf realtime channel delays an
  answer by at most one request's 40 s, never loses one.
- **The notification is sent once**, when the row first turns `open`.
- **Done and Cancel ignore taps for 0.7 s after the keyboard closes** (the box loses focus or the visible
  area resizes). Closing the keyboard shifts the screen under the finger, and the same tap can land on a
  Done that slid beneath it, which ends the handoff and wakes the session.
- **Each action records the device that sent it** (`handoff_actions.source`, the request's user agent), so
  an action nobody remembers sending can be traced to the phone or the watch.
