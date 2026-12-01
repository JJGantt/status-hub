# Handoffs: a session hands Jared the screen it is stuck on

One of the capabilities in the shared `~/CLAUDE.md` § What each machine can do (claude-config `shared/CLAUDE.md`), which lists the rest.

A session can also drive a screen itself with `drive_screen` (`handoffs.driver = 'session'`): the same
rows and agents, pushed to his phone so he can watch, but nothing is asked of him (data-layer
`docs/HANDOFFS.md`, which is the home for the rules). When that session then hands him the same screen, the row is handed over in place
(`driver` cleared) and pushed again, so one screen is one handoff on his phone.

A session blocked on something only Jared can do (a sign-in, a 2FA code, a captcha, a choice that is
his) calls the data MCP's `request_handoff(target, note)`. He gets the screenshot on his phone and
watch; where he taps is clicked on the real screen, what he types is typed there, and a fresh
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
     screenshot bumps). The phone reopens its one Mac tab on a newer Mac handoff, so it never holds two
     live views, which are two screen shares from one device.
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
open one ends; the hub shows and pushes it only when it turns `open`, titled with its session's name like
any other (data-layer `docs/HANDOFFS.md`).

## Where he sees it

| surface | what |
|---|---|
| phone, session view | a Mac handoff is the session's one **Mac tab** (below); a `pi-browser` one is a **Handoff tab**, beside the conversation (`cards/repos.js`, session tabs): it comes to the front when the handoff arrives while the session is open, but opening the session lands on the conversation (only the notification opens it on the handoff); he can switch to the Session tab to read something (a number to type) and back without losing either; a Handoff tab closes itself once the handoff ends |
| phone, notification | the banner opens the handoff's session on its Mac tab, or its Handoff tab for the Pi (`Push.swift` → `PageLaunch.handoff` → `window.__openHandoff` → `__openHandoffTab`) |
| phone, Mac targets | `mac-screen` and `mac-chrome` are never a tab of their own: they open the session view's one **Mac** tab, the Mac's whole screen LIVE (`public/screen.js`, docs/SCREEN.md), framed on `focus`, with Cancel and Done ending the handoff. Only his own Done or Cancel closes the view: a handoff the session ends leaves him on the live screen as a plain view of the Mac (Fit, Close), because he may be mid-way through more on it than the session's step. A share that shows no picture is asked again: at once when iOS froze the page (the freeze is the phone's, not the Mac's), otherwise twice more a few seconds apart; only a third failure with the page running, or a share replaced by a newer one from the same device, falls back to the tap screen |
| phone, tap screen | `public/handoff.js`, drawn inside the tab: the whole screen, framed at first on the part that matters; one finger pans, never past the screenshot's edges, two pinch to zoom, a tap that did not move clicks there; the session's suggested values as buttons that fill the box; the box and Type to type; Enter, Tab, Refresh, Cancel, Done |
| browser | `/handoff/:id`, the same tap screen as a page; with no sessions pane (the kiosk) a notification draws it over everything |
| watch | the session page's card (`handoffCard` in `SessionsView.swift`; the notification opens the session); full screen in `HandoffView.swift`: tap to click, the crown zooms, a drag pans, a double tap fits, buttons for keyboard, Enter, Refresh, Cancel, Done |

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

**Where his typing will go.** With every Mac screenshot the agent reads the focused field (`typing_into`,
data-layer `docs/HANDOFFS.md`); the tap screen outlines it on the picture (blue for a password field, green
otherwise) and the Type button names it (`Type → Password`). A tap that lands a field away from where he
aimed moves the focus, and this is how he sees that before typing.

**Suggested values.** The session passes `suggest` ([{label, text}]: his email, a card number he gave
it) with the request; the phone shows each as a button that fills the text box, and he presses Type
himself. Never a password or a one-time code. The agent clears `suggest` when the handoff ends. The session chooses them from what the screen asks for. In the live Mac view
(`screen.js`) the same values are buttons above the keys, and one tap types the value on the Mac.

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
