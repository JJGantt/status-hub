// Leaf module: shared singletons + pure utils used across core.js and the card modules.
// Imports only leaf modules (handoff.js) so it fully initializes before any card module evaluates (avoids the
// circular-import temporal-dead-zone that bites a shared `const` imported from core.js).
import { openHandoff } from './handoff.js';
import { handoffLink } from './handofflink.js';
import { openImage } from './imgview.js';
import { requestFailureVerdict } from './reqfail.js';
import { watchMoment, describeMoment, noteStep } from './errmoment.js';

// One line for the hub's client log. A beacon the phone has no network for is gone without a word, so while the
// phone is offline the line waits on the device and goes up when the network is back or the page next loads.
const HELD = 'hub-log-outbox', HELD_MAX = 50;
function logLine(line) {
  const send = (o) => navigator.sendBeacon('/api/clientlog', new Blob([JSON.stringify(o)], { type: 'application/json' }));
  if (navigator.onLine !== false && send(line)) return;
  try {
    const held = JSON.parse(localStorage.getItem(HELD) || '[]');
    localStorage.setItem(HELD, JSON.stringify([...held, line].slice(-HELD_MAX)));
  } catch (_) { /* no storage to hold it in */ }
}
function sendHeld() {
  try {
    const held = JSON.parse(localStorage.getItem(HELD) || '[]');
    if (!held.length || navigator.onLine === false) return;
    localStorage.removeItem(HELD);
    for (const l of held) logLine(l);
  } catch (_) { localStorage.removeItem(HELD); }
}
addEventListener('online', sendHeld);
sendHeld();

// Every page's uncaught error reaches the hub as a client-log line with `ev: 'error'`, and the hub hands
// it to the ops responder (health/responder). Here, in the first module every page evaluates, so it is
// listening before anything else can throw; a beacon, so a page on its way out still gets it sent.
// `page` names a different page when the error is a framed one's (public/pageframe.js).
// `build` is the bundle's id, which the hub needs to read a minified stack back to its lines (lib/webstack.js).
const BUILD = typeof HUB_BUILD === 'string' ? HUB_BUILD : 'source';
export function reportPageError(message, stack, page = location.pathname, detail = describeMoment()) {
  try {
    logLine({ src: 'web', ev: 'error', page, msg: String(message).slice(0, 500),
      stack: String(stack || '').slice(0, 12000), build: BUILD, ...(detail ? { detail } : {}), t: new Date().toISOString() });
  } catch (_) { /* nothing left to report it with */ }
}
// A failure the page handles by itself, or one a frozen page causes: counted by the responder, raised only
// when its watch rate is crossed (routes/voice.js `/api/clientlog`, `ev: 'occurrence'`).
// `detail` is kept with the line in client_log (lib/clientkeep.js) and stays out of the fingerprint, which is the
// message alone.
export function reportPageOccurrence(message, detail) {
  try {
    logLine({ src: 'web', ev: 'occurrence', page: location.pathname, msg: String(message).slice(0, 500),
      ...(detail ? { detail: String(detail).slice(0, 300) } : {}), t: new Date().toISOString() });
  } catch (_) { /* nothing left to report it with */ }
}

// A page iOS froze while it stayed `visible` (no visibilitychange, no pagehide) wakes with every request it
// had in flight already dead, each rejected as "Load failed" at once. A module that sees its own timer fire
// late marks the wake here, and request failures within three seconds of it are counted, not raised.
let wokeAt = 0, frozeFor = 0;
export function noteWake(frozenMs) { wokeAt = Date.now(); frozeFor = frozenMs; }
watchMoment();
// The handler's own file and line stand in for a stack when the error has none.
addEventListener('error', (e) => reportPageError(e.message || 'error',
  (e.error && e.error.stack) || (e.filename ? `at ${e.filename}:${e.lineno}:${e.colno}` : '')));
addEventListener('unhandledrejection', (e) => reportPageError((e.reason && e.reason.message) || String(e.reason), e.reason && e.reason.stack));

// A caught failure is reported too: `console.error` is how every module here says one, so it reaches
// the hub as well as the console. This is the page's equivalent of the server's reporter.
// A failed request is reported once, by the fetch wrapper below; the call site's own console.error for
// the same failure within three seconds is left to the console.
let lastRequestFailure = null;   // { why, at }
const consoleError = console.error.bind(console);
console.error = (...args) => {
  consoleError(...args);
  const err = args.find((a) => a instanceof Error);
  const text = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch (_) { return String(a); } })())).join(' ');
  if (lastRequestFailure && Date.now() - lastRequestFailure.at < 3000 && text.includes(lastRequestFailure.why)) return;
  reportPageError(text, err && err.stack);
};

// EVERY REQUEST TO THE HUB THAT FAILS IS REPORTED, here at the one place every call passes through, so a
// `.catch(() => {})` at a call site (a STOP, a snooze, a setting) cannot hide one. Not the log's own post,
// not an abort (the caller gave it up), not a 5xx (the hub reported its own when it answered it), not
// while the page is hidden: iOS kills a suspended page's requests, which is the OS, not the system failing,
// and not once the page is unloading: a reload cancels every request still in flight and WebKit rejects
// each as "Load failed". That is the common case, not a rare one: a phone returning to the hub after a
// deploy reloads (safeReload, from core.js's visibilitychange) at the same instant it refetches its cards.
// A request in flight when the page went hidden is cut by the suspend, and its failure lands only once the
// page is back in front; `hiddenAt` is what tells it apart from a failure the page met while visible.
let leaving = false, hiddenAt = 0;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') hiddenAt = Date.now(); });
addEventListener('pagehide', () => { leaving = true; });
addEventListener('pageshow', () => { leaving = false; });   // back from the back-forward cache
const pageFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
  const method = (init && init.method) || (input instanceof Request ? input.method : 'GET');
  const watched = url.origin === location.origin && url.pathname !== '/api/clientlog';
  // `noAnswer`: the request was rejected with no HTTP response at all ("Load failed", "Failed to fetch").
  // The hub never answered, so this is the connection: the phone's network dropping every request in
  // flight at once while the hub keeps serving. A card refetches on its next update, so it is counted
  // under one fingerprint, raised past its watch; a hub that is really down is caught by its own beat.
  const startedAt = Date.now(), from = new Error('sent from');
  const say = (why, noAnswer, status) => {
    if (!watched) return;
    lastRequestFailure = { why, at: Date.now() };
    const verdict = requestFailureVerdict({ hidden: document.visibilityState === 'hidden', leaving, now: Date.now(),
      startedAt, hiddenAt, wokeAt, noAnswer, status });
    if (verdict === 'suspended') reportPageOccurrence(`request cut by the page being suspended: ${why}`, `${method} ${url.pathname}`);
    else if (verdict === 'frozen') reportPageOccurrence(`request failed after the page was frozen ${Math.round(frozeFor / 1000)}s: ${method} ${url.pathname}: ${why}`);
    else if (verdict === 'server') reportPageOccurrence(`reading a ${status} answer failed: ${why}`, `${method} ${url.pathname}`);
    else if (verdict === 'noanswer') reportPageOccurrence(`request got no answer from the network: ${why}`, `${method} ${url.pathname}`);
    else if (verdict === 'error') reportPageError(`request failed: ${method} ${url.pathname}: ${why}`, from.stack);
  };
  let r;
  try { r = await pageFetch(input, init); } catch (e) {
    if (watched) noteStep(`${method} ${url.pathname} ${e && e.name === 'AbortError' ? 'given up' : 'failed'}`);
    if (!(e && e.name === 'AbortError')) say(e && e.message || String(e), e instanceof TypeError);
    throw e;
  }
  if (watched) noteStep(`${method} ${url.pathname} ${r.status}`);
  // Reading the answer fails too: a body cut mid-stream by a suspend parses as truncated JSON ("The string did
  // not match the expected pattern"). It goes through the same rule as the request's own failure, and the
  // call site's console.error for it is then held to the console like any other.
  if (watched) for (const m of ['json', 'text']) {
    const read = r[m].bind(r);
    r[m] = async () => {
      try { return await read(); } catch (e) {
        if (!(e && e.name === 'AbortError')) say(e && e.message || String(e), false, r.status);
        throw e;
      }
    };
  }
  if (!r.ok && r.status < 500) say(`HTTP ${r.status}`);
  // A 5xx is the hub's to report (it did, when it answered it), or Fly's proxy answering while the hub
  // restarts for a deploy, which the hub's heartbeat covers if it never comes back. The call site's own
  // console.error for it ("… voice-inbox 502") is held to the console like any other request failure's.
  if (r.status >= 500 && watched) lastRequestFailure = { why: String(r.status), at: Date.now() };
  return r;
};

export const TOUCH = matchMedia('(pointer: coarse)').matches; // phone/tablet: tap-only, no hover previews

// Mac app view (?mode=mac): the landscape TV wall rendered INTERACTIVELY — chat as a docked VS-Code-style
// side panel, clickable cards, the phone's navbar + settings — instead of the display-only kiosk. Set the
// body class HERE (the first-loaded, dependency-free module) so voiceagent/core/wall all see `body.mac`
// before their import-time boot/mount checks run (they gate the same way the ≥1400 kiosk does).
export const MAC = new URLSearchParams(location.search).get('mode') === 'mac';
if (MAC && document.body) document.body.classList.add('mac');

// The big-screen kiosk: display-only, no input, its own voice layer (tv.js). Everything else — the page
// view, the PHONE wall, the Mac app's side panel — boots the interactive client in voiceagent.js instead.
// It lives here, in the first-loaded dependency-free module, because two modules decide opposite halves of
// the same question with it and they must not be able to disagree. body.phonewall is not set yet at import
// time (wall.js loads after core.js's import graph), so this is the viewport predicate wall.js uses;
// body.mac is set just above.
// `phonehome` is the phone's own home page. It carries `tv` for the wall cards' styling but it is
// never the kiosk, however wide the window it is opened in — it has a composer, a navbar and taps.
export const KIOSK = document.body.classList.contains('tv')
  && !document.body.classList.contains('mac') && !document.body.classList.contains('phonehome')
  && window.innerWidth >= 1400;

// WHICH HEAT WINDOW this surface draws. The frame carries the full span plus a trim for the surfaces
// that want a shorter one, rather than letting a surface slice its own: the weigh-in plot's columns
// are built to match, so a client-side slice would have to re-derive that too.
//
// A SCROLLING map asks for neither — the phone's home page takes the full window and lets its box
// decide what is on screen. It also cannot take a trim: `/api/heat-history` returns the weeks OLDER
// than the frame's own window, so prefixing that archive to a trim leaves the weeks between them
// missing out of the middle of the picture, silently and in the right colours.
export const heatPick = (s, key) =>
  (document.body.classList.contains('homewall') && s[key + '_home']) || {};

// HOW EVERY CONVERSATION ON THE PAGE SCROLLS. Three rules, and nothing else moves a thread:
//   1. A thread opened for the first time lands on its newest message.
//   2. A new message lands only when the view was FOLLOWING: resting at the very end, or still where the
//      page last landed it. Scrolled anywhere else, nothing that arrives moves it.
//   3. Everything else (the app coming back, a resync, a rebuild, an edit, older rows loading above) leaves
//      what is on screen exactly where it was.
// Landing puts the TOP of the message at the top of the box, because a reply is read from its first line.
//
// The page only ever changes a thread inside `change(fn)`. Before fn runs it notes the first item on
// screen, and afterwards puts that item back at the same height, which is what "stays put" needs once
// rows are inserted, edited or removed above it. Items are elements carrying `data-key`; `lands(el)` says
// which of them are messages (a rule or a "working" line is an item but never lands). Rows are updated in
// place by key (`syncKeyed`), never rebuilt wholesale, so a stable key is what makes an update an update.
//
// THE JUMP CHEVRON sits over the bottom of the box while the newest message's top is still below the top
// of the box, and a tap lands on that message (rule 1's landing, so the view is following again). At or
// past that top it is gone: there is nothing for it to do, and it never goes to the very end. It is a
// sibling of the box, not a child, because `syncKeyed` removes every child without a key. None on the
// kiosk, which nobody touches.
export function threadScroll(el, { lands = () => true } = {}) {
  let following = true, own = null, depth = 0, end = true, seen = el.scrollTop;
  // A row can hold a thread of its own (an open agent), whose rows are not this one's.
  el.dataset.thread = '';
  const rowsOf = () => [...el.querySelectorAll('[data-key]')].filter((n) => n.parentElement.closest('[data-thread]') === el);
  const atEnd = () => el.scrollHeight - el.scrollTop - el.clientHeight < 8;
  const jump = KIOSK || !el.parentElement ? null : document.createElement('button');
  const showJump = () => {
    if (!jump) return;
    const n = end ? null : newest();
    const want = !!n && n.getBoundingClientRect().top - el.getBoundingClientRect().top > 2;
    if (want) {
      jump.style.top = (el.offsetTop + el.offsetHeight - 38) + 'px';
      jump.style.left = (el.offsetLeft + el.offsetWidth / 2) + 'px';
    }
    if (jump.hidden === want) jump.hidden = !want;
  };
  // Where the view was scrolled to. Read again before a change too: the scroll event comes a frame after the scroll,
  // and a message landing in between must see the view where it is.
  const moved = () => {
    if (el.scrollTop === seen) return;
    seen = el.scrollTop;
    end = atEnd();
    if (own !== null && Math.abs(el.scrollTop - own) < 2) return;   // the page's own move, not the user's
    own = null;
    following = end;
  };
  el.addEventListener('scroll', () => { moved(); end = atEnd(); showJump(); }, { passive: true });
  const set = (top) => {
    el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, Math.round(top)));
    own = seen = el.scrollTop;
    end = atEnd();
    showJump();
  };
  if (jump) {
    const host = el.parentElement;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    jump.type = 'button';
    jump.className = 'ts-jump';
    jump.hidden = true;
    jump.setAttribute('aria-label', 'Latest');
    jump.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"></path></svg>';
    // The box under it may open something on a tap (the home page's conversation opens the chat sheet).
    jump.addEventListener('click', (e) => {
      e.stopPropagation();
      land();
    });
    jump.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.after(jump);
  }
  // The box's own height can change under it (the page's layout settling, the keyboard). Following, the
  // view stays on what it was showing: the end if it was at the end, otherwise the newest message.
  try {
    new ResizeObserver(() => {
      if (following) { if (end) set(el.scrollHeight); else land(); }
      else { end = atEnd(); showJump(); }
    }).observe(el);
  } catch (_) { /* no ResizeObserver: a resize leaves the scroll where it was */ }
  const newest = () => {
    const all = rowsOf();
    for (let i = all.length - 1; i >= 0; i--) if (lands(all[i])) return all[i];
    return null;
  };
  function land(node = newest()) {
    following = true;
    if (!node) { set(el.scrollHeight); return; }
    set(el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top);
  }
  // `stay`: rows that are not messages come and go under the last one (a running agent's), so a view resting at
  // the end keeps to it, and one of them taking the newest message's place is not a new message.
  function change(fn, { land: force = false, stay = false } = {}) {
    if (depth) return fn();
    moved();
    const rested = stay && following && atEnd(), had = stay && new Set(rowsOf().map((n) => n.dataset.key));
    const { top, bottom } = el.getBoundingClientRect();
    // The first row on screen, or the open thread among them: that is what is being read.
    let anchor = null, was = 0;
    for (const n of rowsOf()) {
      const r = n.getBoundingClientRect();
      if (r.top >= bottom) break;
      if (r.bottom <= top) continue;
      const open = !!n.querySelector('[data-thread]');
      if (anchor == null || open) { anchor = n.dataset.key; was = r.top; }
      if (open) break;
    }
    const before = newest(), beforeKey = before && before.dataset.key;
    let out;
    depth++;
    try { out = fn(); } finally { depth--; }
    const after = newest();
    const back = stay && after && had.has(after.dataset.key) && !rowsOf().some((n) => n.dataset.key === beforeKey);
    if (force || (following && after && after.dataset.key !== beforeKey && !back)) { land(after); return out; }
    if (rested) { set(el.scrollHeight); return out; }
    const now = anchor != null && rowsOf().find((n) => n.dataset.key === anchor);
    if (now) { const d = now.getBoundingClientRect().top - was; if (Math.abs(d) >= 1) set(el.scrollTop + d); }
    end = atEnd();
    showJump();
    return out;
  }
  // A row the user opened, brought wholly on screen. From then on the view is his, as if he had scrolled there.
  function show(node) {
    const r = node.getBoundingClientRect(), b = el.getBoundingClientRect();
    const by = r.bottom > b.bottom ? Math.min(r.bottom - b.bottom, r.top - b.top) : r.top < b.top ? r.top - b.top : 0;
    if (by) set(el.scrollTop + by);
    following = false;
  }
  return { change, land, show };
}

// Makes `el`'s children exactly `items` ([{key, html}], html one element each), in order, touching only
// what differs: a row whose html is unchanged keeps its node.
export function syncKeyed(el, items) {
  const have = new Map();
  for (const n of [...el.children]) { if (n.dataset.key != null) have.set(n.dataset.key, n); else n.remove(); }
  // Gone first: a row left in the way would have the ones after it moved, and a box that moves loses its scroll.
  const keys = new Set(items.map((it) => it.key));
  for (const [k, n] of have) if (!keys.has(k)) { n.remove(); have.delete(k); }
  let prev = null;
  for (const it of items) {
    let n = have.get(it.key);
    if (!n || n._html !== it.html) {
      const t = document.createElement('template');
      t.innerHTML = it.html;
      const m = t.content.firstElementChild;
      m.dataset.key = it.key;
      m._html = it.html;
      if (n) n.replaceWith(m);
      n = m;
    }
    const want = prev ? prev.nextSibling : el.firstChild;
    if (n !== want) el.insertBefore(n, want);
    prev = n;
  }
}

// CAN A DRAG STARTING HERE SCROLL SOMETHING? Scrubbing a heat map and scrolling one want the same
// gesture and the grid can only have one of them: where it scrolls, the drag belongs to the browser
// and the tap arrives afterwards as a click; where it cannot, the drag is a scrub and the handler
// preventDefaults so it does not become a card-drag instead.
//
// Asked of the DOM rather than of the page. It used to be `closest('.sectsheet.open')` — true only
// inside the expanded sheet, which was the only place a grid scrolled — and the moment another
// surface scrolled its maps, every drag on them was still being swallowed as a scrub.
//
// The walk STOPS AT THE HOST, and that bound is load-bearing: the phone's panes are themselves a
// horizontal scroller, so an unbounded walk finds one from anywhere and no grid would ever scrub.
export function scrollableX(el, host) {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (n !== el && n.scrollWidth > n.clientWidth + 1
        && getComputedStyle(n).overflowX !== 'visible') return true;
    if (n === host) break;
  }
  return false;
}

// latest status frame — one writer (core's render). Held on an object so importers see updates
// (you can't reassign another module's exported binding, but you can mutate a shared object).
export const state = { last: null };

// ---------------------------------------------------------------- reloads wait for the microphone
//
// THE PAGE RELOADS ITSELF on its own initiative — a deploy made it stale (core.js, the build check
// below), or its stream went deaf — and a reload kills a recording mid-sentence: the clip is still in
// the MediaRecorder's memory and only reaches the voice outbox when the user taps stop. A deploy landing
// during a long spoken command threw the whole command away. So every self-initiated reload goes
// through `safeReload`, and a recorder holds it off (`holdReload`) from the tap that arms it until its
// clip has been handed on; the reload that was wanted then happens a few seconds later, which gives a
// dictation's own follow-up post (the session composer's) time to leave.
let reloadHolds = 0, reloadWanted = false;
export function holdReload(on) {
  reloadHolds = Math.max(0, reloadHolds + (on ? 1 : -1));
  if (!reloadHolds && reloadWanted) setTimeout(safeReload, 3000);
}
/** The page is on its way out: anything started on it now is lost with it. */
export const pageLeaving = () => leaving;
export function safeReload() {
  if (reloadHolds) { reloadWanted = true; return; }
  reloadWanted = false;
  leaving = true;   // set before the reload, which rejects in-flight requests ahead of pagehide
  location.reload();
}

// A RELOAD THE PAGE WANTS BUT THE READER DID NOT ASK FOR waits until nobody is using it. A deploy made
// the page stale, or a stream went deaf: either way a reload under someone mid-read throws away where
// they were, and the thread rules then land them on the newest message. So it is taken at one of three
// moments: at once when nobody can be looking (a kiosk, a hidden page); on the next visibilitychange
// (going hidden is invisible; coming back is a moment the user has just arrived and typed nothing);
// or after IDLE_RELOAD_MS with no touch, key, wheel or scroll anywhere on the page. That last one is
// what reaches a phone that never goes hidden (the alarm clock in Guided Access), and scrolling counts
// as use because scrolling is what reading on a phone is.
const IDLE_RELOAD_MS = 300000;
let idleReloadArmed = false;
export function reloadWhenIdle(why) {
  if (idleReloadArmed) return;
  idleReloadArmed = true;
  const go = (how) => { reportReload(`${why} (${how})`); safeReload(); };
  if (KIOSK || document.hidden) return go('nobody looking');
  document.addEventListener('visibilitychange', () => go(document.hidden ? 'hidden' : 'shown'));
  let t = null;
  const typing = () => { const a = document.activeElement;
    return a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable); };
  const arm = () => { clearTimeout(t); t = setTimeout(() => (typing() ? arm() : go('idle')), IDLE_RELOAD_MS); };
  ['pointerdown', 'keydown', 'touchstart', 'wheel', 'scroll'].forEach((e) =>
    document.addEventListener(e, arm, { passive: true, capture: true }));
  arm();
}
// Every self-initiated reload says why, as a client-log line, so "the page reloaded on me" can be
// answered from the hub's log instead of guessed at.
function reportReload(why) {
  try {
    const body = JSON.stringify({ src: 'web', ev: 'reload', page: location.pathname, msg: why, t: new Date().toISOString() });
    navigator.sendBeacon('/api/clientlog', new Blob([body], { type: 'application/json' }));
  } catch (_) { /* the reload goes ahead either way */ }
}

// ---------------------------------------------------------------- live streams
//
// An EventSource that notices when it has gone deaf.
//
// The failure this exists for: a stream can go HALF-OPEN — `readyState` stays OPEN, no `error` ever
// fires, and nothing arrives again. The browser only retries a connection it saw CLOSE, so a socket
// that merely stops delivering is never reconnected. On 2026-09-02 the TV wall sat on a ten-minute-old
// frame exactly that way while the server pushed every 30s, and it looked perfectly alive because the
// rest clock is a local interval. Nothing in the page could tell.
//
// So liveness is judged the only way it can be — by whether frames actually ARRIVE. Every stream is
// kept audible by a server-side `ping` event every 25s (see PING in lib/streams.js), so silence past three
// of those is a fault rather than a quiet house. That is what makes this work on the voice and list
// streams too, where hours can legitimately pass with no data of their own.
//
// On silence the socket is rebuilt. If the REBUILT one is deaf as well, the page itself is wedged and
// only a reload cures it.
//
// `listeners` is {eventName: fn}. `onOpen` fires on every (re)connect, including the first.
const SILENT_MS = 75000;          // 3 missed pings — the socket is not delivering
const streams = new Set();        // every stream on the page, for the staleness bar below

//
// ONE SOCKET PER URL ON A PAGE: a second caller for a stream already open joins it. One that joins after the
// open is told of it at once, so every caller sees the first `onOpen` as the first.
const byUrl = new Map();
export function liveStream(url, listeners, { onOpen } = {}) {
  let s = byUrl.get(url);
  if (!s) { s = openStream(url); byUrl.set(url, s); }
  return s.join({ listeners, onOpen });
}
function openStream(url) {
  // TWO clocks, deliberately. `seenAt` is the last frame from anywhere and never resets on its own —
  // it is what the staleness bar and the kiosk watchdog read, so "nothing has arrived in five minutes"
  // stays true across a rebuild. `windowAt` restarts with each socket, giving a fresh one a full window
  // to prove itself. Sharing one clock would have let every rebuild wipe the evidence, so a page that
  // never recovers would have looked freshly connected forever.
  let es = null, seenAt = Date.now(), windowAt = Date.now(), rebuilt = false, reloading = false;
  const callers = new Set(), names = new Set();
  const self = { age: () => Date.now() - seenAt, join };
  function hear(name) {
    es.addEventListener(name, (e) => {
      seen();
      for (const c of [...callers]) if (c.listeners[name]) { try { c.listeners[name](e); } catch (err) { console.error(`stream ${url} ${name}:`, err); } }
    });
  }
  function join(c) {
    callers.add(c);
    for (const name of Object.keys(c.listeners)) if (!names.has(name)) { names.add(name); hear(name); }
    if (c.onOpen && es.readyState === 1) queueMicrotask(c.onOpen);
    return { age: self.age, close() {
      callers.delete(c);
      if (callers.size) return;
      clearInterval(clock); streams.delete(self); byUrl.delete(url);
      try { es.close(); } catch (_) {}
    } };
  }
  const seen = () => { seenAt = windowAt = Date.now(); rebuilt = false; };
  function open(){
    es = new EventSource(url);
    es.addEventListener('ping', seen);
    es.addEventListener('open', () => { seen(); for (const c of [...callers]) if (c.onOpen) c.onOpen(); });
    for (const name of names) hear(name);
    windowAt = Date.now();
  }
  open();
  streams.add(self);
  const clock = setInterval(() => {
    if (Date.now() - windowAt < SILENT_MS) return;
    if (!rebuilt) { rebuilt = true; try{ es.close(); }catch(_){} open(); return; }
    // The rebuild is deaf too, so the page itself is the problem and only a reload clears it. Three
    // things have to hold first. A backgrounded tab is SUPPOSED to be suspended. Reloading out from
    // under something being typed throws the text away. And a reload into an unreachable hub lands on
    // the browser's error page, where there is no JS left to ever come back — the same trap .xinitrc
    // gates the kiosk launch against. Stale data under a red bar beats an error page, so reload only
    // once the server has answered.
    if (document.hidden || reloading) return;
    const a = document.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return;
    reloading = true;
    fetch('/healthz', { cache: 'no-store' })
      .then((r) => { if (r.ok) reloadWhenIdle(`stream ${url} deaf`); else reloading = false; })
      .catch(() => { reloading = false; });
  }, 5000);
  return self;
}

// The staleness hairline: 3px along the top edge of the viewport, on every page that opens a stream.
//
// Painted from a LOCAL timer and never from a render, because a render is precisely what stops
// happening — anything drawn off the status frame can only ever report that things were fine when it
// was last drawn. Invisible while frames arrive (no pixels, no layout shift, nothing to tune out).
// Amber once a stream has been silent long enough that the watchdog is rebuilding it; red once the
// rebuild has failed too, which means the hub is genuinely unreachable rather than merely quiet.
(function staleBar(){
  const bar = document.createElement('div');
  bar.className = 'stalebar';
  const mount = () => document.body.appendChild(bar);
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  // Also the number the Pi's kiosk watchdog reads over CDP. It can already see a renderer that won't
  // run JS; this is the case it cannot see — JS running fine over data that stopped arriving.
  const worstAge = () => { let w = 0; for (const s of streams) w = Math.max(w, s.age()); return w; };
  window.__hubStreamAge = () => (streams.size ? worstAge() : 0);
  setInterval(() => {
    const worst = worstAge();
    bar.classList.toggle('stale', streams.size > 0 && worst >= SILENT_MS);
    bar.classList.toggle('dead',  streams.size > 0 && worst >= SILENT_MS * 2);
  }, 1000);
})();

// Repaint a host whose content scrolls sideways, without throwing away where it is scrolled to.
// Cards rebuild their innerHTML on every SSE frame; without this, a frame arriving while the user is
// reading back through June would snap the user to whatever end the fresh markup starts at.
// `sel` finds the scroller inside the host when it isn't the host itself; `stick` keeps a view that
// was already at the newest edge pinned there as new days arrive.
export function paintScrolled(host, html, { sel = null, stick = false } = {}) {
  const find = (h) => (sel ? h.querySelector(sel) : h);
  const before = find(host);
  const left = before ? before.scrollLeft : 0;
  const wasAtEnd = before ? before.scrollWidth - left - before.clientWidth < 2 : true;
  host.innerHTML = html;
  const after = find(host);
  if (after) after.scrollLeft = (stick && wasAtEnd) ? after.scrollWidth : left;
  return after;
}

// A tool event's text is the tool's name and then its arguments as JSON, cut at 400 characters
// (routes/conversation.js). Split for display: `head` is the name (the MCP server prefix dropped) and
// the call's description, `args` the rest on one line — a lone argument as its bare value, several as
// `key: value`. The JSON is whole when it fits in 400 characters; past that it is cut, and only tidied
// as text.
export function toolParts(t) {
  const s = String(t || ''), sp = s.indexOf(' ');
  const name = (sp < 0 ? s : s.slice(0, sp)).replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  const raw = sp < 0 ? '' : s.slice(sp + 1);
  const m = raw.match(/"description":"((?:[^"\\]|\\.)*)/);
  const what = m ? m[1].replace(/\\(.)/g, '$1') : '';
  // The arguments without the description already shown beside the name: a lone argument as its bare
  // value, several as `key: value`. The JSON is whole when it fits in 400 characters; past that it is
  // cut, and only tidied as text.
  let args = '';
  try {
    const o = JSON.parse(raw); delete o.description;
    const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
    const keys = Object.keys(o);
    args = keys.length === 1 ? show(o[keys[0]]) : keys.map((k) => `${k}: ${show(o[k])}`).join(', ');
  } catch (_) {
    args = raw.replace(/,?"description":"(?:[^"\\]|\\.)*"?/, '').replace(/^\{"[a-z_]+":"?/i, '')
      .replace(/\\n/g, ' ').replace(/\\(.)/g, '$1');
  }
  args = args.replace(/\s+/g, ' ').trim();
  return { head: what ? `${name} · ${what}` : name, args };
}

// ---- markdown -------------------------------------------------------------------------------
//
// Every reply is written in markdown, and every surface that shows one renders it here: the phone's
// conversation tail, the chat sheet, the session view. One renderer, so a reply reads the same on each
// (the watch's `Markdown.swift` covers the same blocks). Headings, lists (nested by indent), fenced
// code, quotes, rules, tables; inside them code, links, bare URLs, bold and italics.
//
// EVERY PATH ESCAPES FIRST. The text is a model's, rendered into an origin already authenticated as
// the user, so no tag here ever comes from the input: the input is escaped and then OUR OWN patterns
// introduce tags around it. Code and links are lifted out before the emphasis rules run, or a `*`
// inside one would be read as emphasis.
//
// A link ALWAYS asks for a new window. Followed in place it would navigate the app's one web view away
// from the hub, with nothing on screen to come back by; `target=_blank` reaches the app's
// `createWebViewWith`, which hands the address to Safari. Only http(s) becomes a link, which keeps
// `javascript:` out of an href; anything else keeps its words and loses its target.
//
// IN THE iOS APP A TAP DOES NOT RELY ON THAT. A tap on one of these links in the app opened nothing,
// with nothing in the page stopping the click, so inside the app the click is caught here and the
// address handed to the native `openURL` handler, which opens it in Safari directly. A browser has no
// such handler and follows `target=_blank` as usual.
document.addEventListener('click', (e) => {
  const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.openURL;
  const a = h && e.target.closest && e.target.closest('a[target="_blank"][href^="http"]');
  if (!a) return;
  e.preventDefault();
  h.postMessage(a.href);
});
// A handoff's tap screen, from the app's notification tap (Push.swift). Where the sessions pane exists
// it opens the handoff's session on its handoff tab (`__openHandoffTab`, cards/repos.js); anywhere else
// it is drawn over everything.
window.__openHandoff = (id) => (window.__openHandoffTab ? window.__openHandoffTab(id) : openHandoff(id));
// A link to one in a reply does the same. In the capture phase, before the handler above sends it to Safari.
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href]');
  const id = a && handoffLink(a.href, location.origin);
  if (!id) return;
  e.preventDefault();
  e.stopPropagation();
  window.__openHandoff(id);
}, true);

// A tap on an inline image, one in a reply or one the user sent (`sentImg`), opens it in the full-screen viewer
// (imgview.js). Caught in the capture phase so the card it sits in never also takes the tap as its own.
document.addEventListener('click', (e) => {
  const fig = e.target.closest && e.target.closest('[data-img]');
  if (!fig) return;
  e.preventDefault();
  e.stopPropagation();
  openImage(fig.dataset.img);
}, true);
// A picture the user sent, as a thumbnail that opens: `src` is the hub's `/api/attachment` or the page's own blob.
export const sentImg = (src) => `<span class="sent-img" role="button" data-img="${esc(src)}"><img src="${esc(src)}" alt=""></span>`;
export const attachmentUrl = (name) => '/api/attachment?path=' + encodeURIComponent(name);
// A tap on an inline player plays it; the card the reply sits in never also takes the tap as its own.
document.addEventListener('click', (e) => {
  if (e.target.closest && e.target.closest('.md-audio')) e.stopPropagation();
}, true);
const MD_MARK = '';                                // a private-use character: where a lifted span goes back
const MD_HELD = new RegExp(MD_MARK + '(\\d+)' + MD_MARK, 'g');
export function mdInline(text) {
  const held = [];
  const lift = (html) => { held.push(html); return MD_MARK + (held.length - 1) + MD_MARK; };
  const link = (url, words) => lift(`<a href="${url}" target="_blank" rel="noopener noreferrer">${words}</a>`);
  return esc(String(text == null ? '' : text).split(MD_MARK).join(''))
    .replace(/`([^`\n]+)`/g, (_, c) => lift('<code>' + c + '</code>'))
    // An image the hub holds (data-layer share_image → /img/<name>) is drawn in place; any other image
    // keeps its words as a link, the way it did before images were drawn. The src is always rebuilt as
    // this origin's /img/<name>, so a reply can only ever point an <img> at the hub's own route.
    .replace(/!\[([^\]\n]*)\]\((?:https?:\/\/[^\/\s)]+)?\/img\/([\w-]+\.(?:jpe?g|png|webp|gif))\)/gi,
      (_, alt, name) => lift(`<span class=md-img role=button data-img="/img/${name}"><img src="/img/${name}" alt="${alt}" loading=lazy>`
        + (alt ? `<span class=md-imgcap>${alt}</span>` : '') + '</span>'))
    // A recording saved on a list item (data-layer get_lists prints its link) is a player in place: the
    // route is gated, so followed out to Safari it would meet no sign-in and play nothing. As with images,
    // the src is rebuilt as this origin's route from the object path alone.
    .replace(/\[([^\]\n]*)\]\((?:https?:\/\/[^\/\s)]+)?\/api\/list-recordings\/([\w-]+\/[0-9a-f-]{36}\.(?:m4a|webm|ogg|mp3|wav))\)/gi,
      (_, words, p) => lift(`<span class=md-audio>${words ? `<span class=md-audiocap>${words}</span>` : ''}`
        + `<audio controls preload=metadata src="/api/list-recordings/${p}"></audio></span>`))
    .replace(/!\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g, (_, words, url) => link(url, words || url))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, words, url) => link(url, words))
    .replace(/\[([^\]\n]+)\]\([^)\s]*\)/g, '$1')
    // A bare address, as a model usually writes one. It stops at an escaped quote and gives back the
    // punctuation that ends its sentence; a closing `)` stays only when the URL opened one
    // (Wikipedia's `Foo_(bar)`).
    .replace(/https?:\/\/(?:(?!&quot;|&gt;|&#39;)[^\s<])+/g, (m) => {
      let url = m;
      for (;;) {
        const t = url.match(/[.,;:!?'\]]$|\)$/);
        if (!t || (t[0] === ')' && (url.match(/\(/g) || []).length >= (url.match(/\)/g) || []).length)) break;
        url = url.slice(0, -1);
      }
      return link(url, url) + m.slice(url.length);
    })
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(MD_HELD, (_, i) => held[+i]);
}

const mdCells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const mdAlign = (row) => {
  const cells = mdCells(row);
  if (!cells.length || !cells.every((c) => /^:?-+:?$/.test(c))) return null;
  return cells.map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'));
};

export function md(src) {
  const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
  let html = '', para = [], quote = [], code = null;
  // Open lists, innermost last, each with the indent its items sit at.
  const lists = [];
  const closeLists = (to = 0) => { while (lists.length > to) html += `</li></${lists.pop().tag}>`; };
  const flush = () => {
    if (para.length) { html += `<p class=md-p>${para.map(mdInline).join('<br>')}</p>`; para = []; }
    if (quote.length) { html += `<blockquote class=md-q>${quote.map(mdInline).join('<br>')}</blockquote>`; quote = []; }
    closeLists();
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i], line = raw.trim();
    if (/^```/.test(line)) {
      if (code === null) { flush(); code = []; } else { html += `<pre class=md-pre>${esc(code.join('\n'))}</pre>`; code = null; }
      continue;
    }
    if (code !== null) { code.push(raw); continue; }
    if (!line) { flush(); continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flush(); html += `<div class="md-h md-h${h[1].length}">${mdInline(h[2])}</div>`; continue; }
    if (/^((\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/.test(line)) { flush(); html += '<hr class=md-hr>'; continue; }
    // A table is a pipe row with a separator row under it; without the separator it is prose.
    const align = line.startsWith('|') && i + 1 < lines.length ? mdAlign(lines[i + 1]) : null;
    if (align) {
      flush();
      const row = (cells, tag) => '<tr>' + align.map((a, k) =>
        `<${tag}${a === 'left' ? '' : ` style="text-align:${a}"`}>${mdInline(cells[k] || '')}</${tag}>`).join('') + '</tr>';
      let t = `<div class=md-tbl><table><thead>${row(mdCells(line), 'th')}</thead><tbody>`;
      for (i += 2; i < lines.length && lines[i].trim().startsWith('|'); i++) t += row(mdCells(lines[i]), 'td');
      i--;
      html += t + '</tbody></table></div>';
      continue;
    }
    const li = raw.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      if (para.length || quote.length) flush();
      const indent = li[1].length, tag = /\d/.test(li[2]) ? 'ol' : 'ul';
      while (lists.length && lists[lists.length - 1].indent > indent) closeLists(lists.length - 1);
      const top = lists[lists.length - 1];
      if (top && top.indent === indent && top.tag === tag) html += '</li><li>';
      else {
        if (top && top.indent === indent) closeLists(lists.length - 1);
        lists.push({ indent, tag });
        const n = parseInt(li[2], 10);
        html += `<${tag} class=md-l${tag === 'ol' && n !== 1 ? ` start="${n}"` : ''}><li>`;
      }
      html += mdInline(li[3]);
      continue;
    }
    const q = line.match(/^>\s?(.*)$/);
    if (q) { if (para.length || lists.length) flush(); quote.push(q[1]); continue; }
    // A line under a list item that is not itself an item continues it.
    if (lists.length && /^\s/.test(raw)) { html += '<br>' + mdInline(line); continue; }
    if (lists.length || quote.length) flush();
    para.push(line);
  }
  if (code !== null) html += `<pre class=md-pre>${esc(code.join('\n'))}</pre>`;
  flush();
  return html;
}

export function esc(s){return String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/'/g,'&#39;');}

// The mark on a PINNED session — focus the user set by name, which stays put while other sessions take
// turns — so it never reads as automatic focus, which follows whichever session is most recent. One
// glyph, drawn in the surrounding text colour, on every surface that shows focus.
export const PIN_SVG = '<svg class="pin-mark" viewBox="0 0 16 16" width="0.85em" height="0.85em" fill="currentColor"'
  + ' role="img" aria-label="pinned" style="vertical-align:-0.1em;margin-right:0.3em">'
  + '<path d="M5.5 1h5a1 1 0 0 1 0 2h-5a1 1 0 0 1 0-2z M5.6 3.4h4.8l.9 4.6H4.7z'
  + ' M3.8 8h8.4a.8.8 0 0 1 0 1.6H3.8a.8.8 0 0 1 0-1.6z M7.4 9.6h1.2v4.8a.6.6 0 0 1-1.2 0z"/></svg>';
// This device's own current wall clock, naive (no offset) — "YYYY-MM-DDTHH:MM:SS", matching exactly
// how sets/nutrition_entries.occurred_at is stored. Sent with every write so the logged time is
// whatever the clock reads on the device doing the logging, wherever that is — never converted to a
// fixed home zone. A stationary kiosk/TV has no user device to ask, so writes from there fall back
// to the server's own naive-local (see lib/dates.js nowNaiveLocal); this is only for phone/browser writes.
export function localNowNaive(){const d=new Date(),p=n=>String(n).padStart(2,'0');
 return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());}
export function ago(iso){if(!iso)return'—';const s=(Date.now()-new Date(iso))/1000;
 if(s<90)return Math.round(s)+'s ago';if(s<5400)return Math.round(s/60)+'m ago';return Math.round(s/3600)+'h ago';}
// hue gradient: t=0 green -> t=1 red, through real yellow at t=0.5
export function hueColor(t){const h=120*(1-Math.max(0,Math.min(1,t)));return 'hsl('+h+',85%,55%)';}

// Combined dual-axis time plot: shared x = date, left y = calories, right y = weight.
// calPts/wPts: [{date,v}]. maint: dashed reference value on the calorie (left) axis.
// Returns inline SVG sized via viewBox (full card width × ~120px). Null/sparse-safe.
const CAL_COLOR='#3b82f6', W_COLOR='#a78bfa';
export function dualPlot(calPts,wPts,maintPts,targetPts){
 const W=600,H=120,L=46,R=46,T=10,B=18; // margins leave room for axis tick labels
 const px0=L,px1=W-R,py0=T,py1=H-B;
 const cv=calPts.filter(p=>isFinite(p.v)),wv=wPts.filter(p=>isFinite(p.v));
 const mv=(maintPts||[]).filter(p=>isFinite(p.v)),tv=(targetPts||[]).filter(p=>isFinite(p.v));
 if(cv.length<1&&wv.length<1)return '<div class=nplot-empty>no data yet</div>';
 // shared x domain over all dates present (cal, weight, and the maintenance/target curves)
 const all=[...cv,...wv,...mv,...tv].map(p=>p.date).filter(Boolean).sort();
 const xMin=all[0],xMax=all[all.length-1];
 const dms=d=>Date.parse(d+'T12:00:00Z');
 const xspan=(dms(xMax)-dms(xMin))||1;
 const X=d=>cv.length+wv.length<2?(px0+px1)/2:px0+(px1-px0)*((dms(d)-dms(xMin))/xspan);
 // left (cal) axis domain — include the maintenance & target curves so they stay on-canvas
 const calVals=[...cv,...mv,...tv].map(p=>p.v);
 let cMin=calVals.length?Math.min(...calVals):0,cMax=calVals.length?Math.max(...calVals):1;
 const cspan=(cMax-cMin)||1; const YC=v=>py1-(py1-py0)*((v-cMin)/cspan);
 // right (weight) axis domain
 let wMin=wv.length?Math.min(...wv.map(p=>p.v)):0,wMax=wv.length?Math.max(...wv.map(p=>p.v)):1;
 const wspan=(wMax-wMin)||1; const YW=v=>py1-(py1-py0)*((v-wMin)/wspan);
 const path=(pts,Y)=>{let d='',started=false;pts.forEach(p=>{if(!isFinite(p.v))return;d+=(started?'L':'M')+X(p.date).toFixed(1)+' '+Y(p.v).toFixed(1)+' ';started=true;});return d.trim();};
 let s='<svg class=nplot viewBox="0 0 '+W+' '+H+'" preserveAspectRatio=none>';
 // axes frame
 s+='<line x1='+px0+' y1='+py0+' x2='+px0+' y2='+py1+' stroke="#2a313a" stroke-width=1 />';
 s+='<line x1='+px1+' y1='+py0+' x2='+px1+' y2='+py1+' stroke="#2a313a" stroke-width=1 />';
 s+='<line x1='+px0+' y1='+py1+' x2='+px1+' y2='+py1+' stroke="#2a313a" stroke-width=1 />';
 // dashed reference CURVES (left/cal axis): maintenance (neutral warm-gray — kept clear of the
 // violet weight line) and target/goal (green). Each is per-day, so they bend over time instead of
 // being flat — maintenance is the scientific truth, target is the actual daily goal that was set.
 if(mv.length>=2)s+='<path d="'+path(mv,YC)+'" fill=none stroke="#9a948a" stroke-width=1.2 stroke-dasharray="5 4" stroke-linejoin=round stroke-linecap=round />';
 else if(mv.length===1)s+='<circle cx='+X(mv[0].date).toFixed(1)+' cy='+YC(mv[0].v).toFixed(1)+' r=1.6 fill="#9a948a" />';
 if(tv.length>=2)s+='<path d="'+path(tv,YC)+'" fill=none stroke="#22c55e" stroke-width=1.2 stroke-dasharray="4 3" stroke-linejoin=round stroke-linecap=round />';
 else if(tv.length===1)s+='<circle cx='+X(tv[0].date).toFixed(1)+' cy='+YC(tv[0].v).toFixed(1)+' r=1.6 fill="#22c55e" />';
 // weight line first (behind), then cal line
 if(wv.length>=2)s+='<path d="'+path(wv,YW)+'" fill=none stroke="'+W_COLOR+'" stroke-width=1.6 stroke-linejoin=round stroke-linecap=round />';
 else if(wv.length===1)s+='<circle cx='+X(wv[0].date).toFixed(1)+' cy='+YW(wv[0].v).toFixed(1)+' r=2 fill="'+W_COLOR+'" />';
 if(cv.length>=2)s+='<path d="'+path(cv,YC)+'" fill=none stroke="'+CAL_COLOR+'" stroke-width=1.8 stroke-linejoin=round stroke-linecap=round />';
 else if(cv.length===1)s+='<circle cx='+X(cv[0].date).toFixed(1)+' cy='+YC(cv[0].v).toFixed(1)+' r=2 fill="'+CAL_COLOR+'" />';
 s+='</svg>';
 // axis tick min/max as HTML overlay (avoids preserveAspectRatio=none stretching text). Positioned
 // as a percentage of the plot box so it tracks the SVG's L/R/T/B margins.
 const pct=(v,a,b)=>(((v-a)/((b-a)||1))*100);
 const lblL=px0/W*100,lblR=R/W*100,lblT=py0/H*100,lblBpx=B; // bottom margin
 let ov='<div class=nplot-ov>';
 if(cv.length){
  ov+='<span class=nplot-t style="left:0;top:'+lblT+'%;color:'+CAL_COLOR+';text-align:right;width:'+(L-4)+'px">'+Math.round(cMax)+'</span>';
  ov+='<span class=nplot-t style="left:0;bottom:'+lblBpx+'px;color:'+CAL_COLOR+';text-align:right;width:'+(L-4)+'px">'+Math.round(cMin)+'</span>';
 }
 if(wv.length){
  ov+='<span class=nplot-t style="right:0;top:'+lblT+'%;color:'+W_COLOR+';text-align:left;width:'+(R-4)+'px">'+(Math.round(wMax*10)/10)+'</span>';
  ov+='<span class=nplot-t style="right:0;bottom:'+lblBpx+'px;color:'+W_COLOR+';text-align:left;width:'+(R-4)+'px">'+(Math.round(wMin*10)/10)+'</span>';
 }
 // X-AXIS time ticks along the bottom: month/date marks at min, max, and ~evenly spaced interior
 // dates so the period is obvious. Positioned as % of the plot box (tracks the L/R margins).
 if(all.length){
  const fmt=ms=>{const d=new Date(ms);return (d.getUTCMonth()+1)+'/'+d.getUTCDate();};
  const xPct=d=>(X(d)/W*100);
  const ticks=[xMin]; // always show the range ends
  const N=Math.min(3,Math.max(0,all.length-2)); // up to 3 interior ticks
  for(let i=1;i<=N;i++){const t=dms(xMin)+xspan*(i/(N+1));ticks.push(new Date(t).toISOString().slice(0,10));}
  if(xMax!==xMin)ticks.push(xMax);
  ticks.forEach((d,i)=>{
   const align=i===0?'left':(i===ticks.length-1?'right':'center');
   const tx=i===0?'translateX(0)':(i===ticks.length-1?'translateX(-100%)':'translateX(-50%)');
   ov+='<span class=nplot-t style="left:'+xPct(d).toFixed(1)+'%;bottom:1px;color:#8b96a5;text-align:'+align+';transform:'+tx+'">'+fmt(dms(d))+'</span>';
  });
  // tick marks on the bottom axis
 }
 ov+='</div>';
 return '<div class=nplot-wrap>'+s+ov+'</div>';
}

// ---- pick up a new deploy without being asked ----
//
// Nothing reloaded a page when the server shipped a new version. The wall and the phone kept running
// whatever JS and CSS they loaded, sometimes for days, so a fix looked like it had not landed and the
// only cure was reloading by hand — which on the wall means a voice command and on the phone means
// force-quitting the app.
//
// `/healthz` already reports the commit the server is running, so the page remembers what it started
// against and reloads when that changes. It is a text response with no database behind it, so the
// poll is cheap enough to be boring.
//
// A change of commit does not reload on the spot: `reloadWhenIdle` waits until nobody is reading. A
// deploy lands every few minutes on a busy day, and a reload on each one is a page that throws its
// reader back to the newest message every time.
const BUILD_POLL_MS = 120000;
if (typeof window !== 'undefined' && typeof fetch === 'function') {
  let seen = null;
  const check = async () => {
    let now;
    try { now = (await (await fetch('/healthz', { cache: 'no-store' })).text()).trim(); }
    catch (_) { return; }
    if (!now.startsWith('ok ')) return;
    if (seen === null) { seen = now; return; }
    if (now === seen) return;
    reloadWhenIdle(`deployed ${now.slice(3)}`);
  };
  setInterval(check, BUILD_POLL_MS);
  check();
}
