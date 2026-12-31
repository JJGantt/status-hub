// The sessions pane: every session running or parked, and a row of it opens that session in place of
// the list: its conversation, the turn in flight, and a composer that answers it (openSession, below).
//
// Incident runs (the ops responder's agents) are their own tab, so the list he works from is only his
// own sessions; one he answered, or that needs his decision (`mine`), is among his own, drawn red. The Incidents tab carries the working sweep while any of them is mid-turn.
//
// Self-fetching (NOT part of the status stream), like the todo pane. No-ops where #repospane is
// absent (/page). Every wall's markup carries it, hidden on the kiosk, so it mounts there too.
import { esc, md, mdInline, PIN_SVG, liveStream, threadScroll, syncKeyed, reportPageError } from '../shared.js';
import { makeRecorder, bindMic, onActivity, onPending, onThread, sendTyped } from '../voiceagent.js';
import { speak, stopSpeaking, speaking, paused, pauseSpeaking, resumeSpeaking } from '../speak.js';
import { openHandoff } from '../handoff.js';
import { openScreen } from '../screen.js';
import { mountContent, mountLive } from '../sessiontabs.js';
import { placeholderStore } from '../placeholders.js';
import { hidingStore } from '../hiding.js';
import { readMarks, newestReply } from '../readmarks.js';
import { mergeList, markOrchRead } from '../sessionlist.js';
import { orchThread } from '../orchthread.js';
import { agentRows, hear } from './agents.js';
import { placeAt, checkOrder } from '../threadorder.js';

let mounted = false;
let rows = [];            // every row of the last /api/sessions payload, running and parked
let last = null;          // { sessions } — the list as it stands, so showList can paint before refetching
let lastFrame = null;     // the newest pushed `sessions` frame, as it came
let frames = 0;           // counts adopted frames, so a fetch that a frame overtook knows it
let cur = null;           // the session open in place of the list (openSession), or null for the list
let opening = 0;          // counts openSession calls, so only the latest one paints
let tab = 'main';        // which tab of the list is showing: 'main', or 'inc' for incident runs
let allParked = false;    // the list was scrolled to its end, so it lists every parked session, not the recent ones
// Pictures queued for the next message, as {url, name, up}: a local object URL to show, the hub's
// object name once it has landed, and the upload itself. Cleared when they go, so a failed send keeps them.
let shots = [];
// A message whose send failed after its view was left, by conversation: { text, msg, pics }. Opening that
// conversation again puts it back in the box, since nothing else holds the words.
const unsent = new Map();

// 'now' / '20m' / '3h' / '5d' — how long ago a session was last active.
function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return 'now';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

// Live and parked sessions, split into two tabs: his own and the incident runs.
//
// Running and parked rows are drawn alike: words sent to a parked session resume it wherever it
// lives (`/api/sessions/followup`), and moving one is asked of the session itself, so neither state
// needs a control of its own.
function sessionsHtml(s) {
  const res = s.resident || [], ev = s.evicted || [];

  // The machine is the bar on the row's right edge (`--mc`), so the name carries only the repo.
  // The × HIDES the row from every surface's list (`/api/sessions/hide`); the session itself is
  // untouched and the orchestrator still sees it, and anything new in it brings the row back.
  const at = (x) => (x.at ? `<span class="sess-at">${esc(ago(x.at))}</span>` : '');
  // An incident row is only the summary of what broke (the hub's `say` for it): it sits under the
  // Incidents tab, so a name or a colour saying "incident" would repeat the tab on every row.
  // One that is his (`mine`) sits among his sessions: the summary as its name, then what the agent last said.
  const run = (x) => x.incident && !x.mine;
  const main = (x) => run(x)
    ? `<span class="sess-sum">${(x.pinned ? PIN_SVG : '') + at(x)}${esc(x.prompt ? x.prompt.line : (x.say || ''))}</span>`
    : `<span class="sess-repo">` +
        (x.pinned ? PIN_SVG : '') + `${esc(x.mine ? x.sum : x.label || x.repo)}` +
        (!x.mine && x.label && x.repo && x.label !== x.repo ? `<span class="sess-in">${esc(x.repo)}</span>` : '') +
      `</span>` +
      `<span class="sess-say">${at(x)}${esc((x.prompt ? x.prompt.line : (x.say || '')).slice(0, 90))}</span>`;
  const line = (x, live) =>
    `<li class="sess${live ? ' live' : ''}${x.unread ? ' unread' : ''}${x.working ? ' working' : ''}${!x.working && x.background ? ' bg' : ''}${x.mine ? ' incident' : ''}${x.codex ? ' codex' : ''}${x.prompt ? ' asking' : ''}" data-id="${esc(x.id)}"${x.machine_color ? ` style="--mc:${esc(x.machine_color)}"` : ''}>` +
      `<div class="sess-main">${main(x)}</div>` +
      `<button class="sess-x" data-act="hide" aria-label="Hide">\u00d7</button>` +
    '</li>';

  // In the server's `n` order, running and parked interleaved: pins first, then by activity alone
  // (buildSessions), the same order every other surface lists them in.
  const all = [...res, ...ev].sort((a, b) => (a.n || 1e9) - (b.n || 1e9));
  const inc = all.filter(run), own = all.filter((x) => !run(x));
  const busy = inc.some((x) => x.working), unread = inc.some((x) => x.unread);
  const tabBtn = (key, label, cls) =>
    `<button class="sess-tab${tab === key ? ' on' : ''}${cls}" data-tab="${key}">${label}</button>`;
  const shownRows = tab === 'inc' ? inc : own;
  // THE ORCHESTRATOR heads the Sessions tab: the hub's own conversation, not a session, so no pin, no ×
  // and a ground of its own. Unread is the hub's (routes/sessions.js orchView); working is this page's
  // own activity frames for the hub thread, the same ones the conversation box's caret reads.
  const o = s.orchestrator;
  const orchLine = o ? [{ key: 'orchestrator', html:
    `<li class="sess orch${o.unread ? ' unread' : ''}${orchWorking ? ' working' : ''}" data-orch="1">` +
      `<div class="sess-main"><span class="sess-repo">Orchestrator</span>` +
      `<span class="sess-say">${at(o)}${esc((o.say || '').slice(0, 90))}</span></div>` +
    '</li>' }] : [];
  return {
    tabs: tabBtn('main', 'Sessions', '') +
      tabBtn('inc', `Incidents${inc.length ? ` <span class="sess-tab-n">${inc.length}</span>` : ''}`,
        `${busy ? ' working' : ''}${unread ? ' unread' : ''}${inc.length ? '' : ' none'}`),
    rows: [...(tab === 'inc' ? [] : orchLine), ...shownRows.map((x) => ({ key: x.id, html: line(x, x.status === 'resident') }))],
  };
}

// Every list that arrives goes through here: a fetch, a pushed frame from either stream. Scrolled out to
// every parked session, a frame carries only the recent ones, and mergeList keeps the older rows it
// could not carry (public/sessionlist.js). `full` is a fetch that asked for all of them.
function adopt(payload, full = false) {
  const s = full || !allParked || !last ? payload : mergeList(last.sessions, payload);
  last = { sessions: s };
  keep(s);
}
function adoptFrame(payload) {
  lastFrame = payload;
  frames++;
  adopt(payload);
}

// Rows hidden with the × stay out of every paint until the hub's list drops them (public/hiding.js).
const hiding = hidingStore();
// Replies shown in the session view stay read in every paint (public/readmarks.js).
const marks = readMarks();

// The orchestrator row's working sweep: set by the hub thread's activity frames, cleared by the run's end.
// A run that never reports an end must not sweep for ever, the same five minutes the conversation box allows.
let orchWorking = false, orchWorkT = 0;
onActivity((a) => {
  const on = !(a.state === 'done' || a.state === 'error');
  clearTimeout(orchWorkT);
  if (on) orchWorkT = setTimeout(() => { orchWorking = false; paintList(); }, 5 * 60 * 1000);
  if (on !== orchWorking) { orchWorking = on; paintList(); }
});

async function load() {
  const el = document.getElementById('repospane');
  if (!el) return;
  let d;
  const all = allParked, seen = frames;
  // A failure leaves whatever is drawn and is reported; the next look at the pane (it swiped into view,
  // the app back in front) tries again.
  try { d = await (await fetch('/api/sessions' + (all ? '?parked=all' : ''))).json(); }
  catch (e) { console.error('sessions pane: /api/sessions failed', e); return; }
  if (!d || d.error) { console.error('sessions pane: /api/sessions answered', d && d.error); return; }
  // A frame that landed while this was in flight is newer than it. A capped fetch then says nothing the
  // frame did not; a full one still holds the older parked rows, with the frame laid over the top.
  if (frames !== seen) {
    if (!all) return;
    adopt(mergeList(d, lastFrame), true);
  } else adopt(d, all);
  if (cur) return;   // a session was opened while this was in flight; the list must not replace it
  paintList();
}

// THE LIST IS NEVER REPLACED UNDER A FINGER. iOS fires no click when the element a touch started on is
// gone by the time it ends, so a list repainted mid-tap (the fetch that runs as the pane swipes into
// view lands about a second later) swallows the tap. A paint that arrives while a finger is down waits
// for it to lift, and a paint that would draw the same markup draws nothing.
// Rows are updated IN PLACE by id (syncKeyed): only a row whose markup changed is replaced, so a list
// landing mid-scroll moves nothing that did not change.
let touching = false, owed = false, drawn = null;   // drawn: the tabs markup on screen, null once anything else replaced the pane
function paintList() {
  const el = document.getElementById('repospane');
  if (!el || !last || cur) return;
  if (touching) { owed = true; return; }
  owed = false;
  const s = marks.filter(hiding.filter(last.sessions));
  if (!s || (!(s.resident || []).length && !(s.evicted || []).length && !s.orchestrator)) {
    if (drawn !== '') { el.innerHTML = ''; drawn = ''; }
    return;
  }
  const v = sessionsHtml(s);
  if (!drawn || !el.querySelector(':scope > .sessions > ul')) {
    el.innerHTML = '<div class="sessions"><div class="sess-tabs"></div><ul></ul></div>';
    drawn = null;
  }
  if (drawn !== v.tabs) { el.querySelector('.sess-tabs').innerHTML = v.tabs; drawn = v.tabs; }
  syncKeyed(el.querySelector(':scope > .sessions > ul'), v.rows);
}

async function sessionAction(li, act) {
  const id = li.dataset.id;
  // Gone at once, and held out of every list that arrives before the hub's own list drops it.
  if (act === 'hide') { hiding.hide(id); li.remove(); }
  try {
    const r = await fetch('/api/sessions/' + act, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (act === 'hide') { hiding.answered(id); setTimeout(paintList, 10050); }
  } catch (e) {
    console.error('[sessions] ' + act + ' failed:', e && e.message);
    if (act === 'hide') { hiding.release(id); paintList(); }
  }
  setTimeout(load, 200);
}

// One listener on the pane, installed at mount, so a row drawn a moment ago is as tappable as one that
// has been there all along. A row opens on the first tap and marks itself at once; a second tap on a
// session already opening is ignored rather than starting its fetch over.
function bindList(el) {
  const lift = () => { touching = false; if (owed) setTimeout(paintList, 0); };
  el.addEventListener('pointerdown', () => { if (!cur) touching = true; }, { passive: true });
  el.addEventListener('pointerup', lift, { passive: true });
  el.addEventListener('pointercancel', lift, { passive: true });
  el.addEventListener('click', (e) => {
    if (cur) return;
    const x = e.target.closest('.sess-x');
    if (x) { e.stopPropagation(); sessionAction(x.closest('li.sess'), x.dataset.act); return; }
    const t = e.target.closest('.sess-tab');
    if (t) {
      if (tab !== t.dataset.tab) { tab = t.dataset.tab; paintList(); }
      return;
    }
    if (e.target.closest('li.sess.orch')) { openOrch(); return; }
    const li = e.target.closest('li.sess[data-id]');
    if (!li || li.classList.contains('opening')) return;
    li.classList.add('opening');
    openSession(li.dataset.id).then((ok) => {
      if (ok) return;
      li.classList.remove('opening');
      console.error('sessions pane: a tapped session did not open', li.dataset.id);
    });
  });
}

// ---- one session, opened in place of the list -------------------------------------------------
// What the watch's session page shows (apps/Watch/SessionsView.swift), at phone size: the
// conversation as the hub's one list of events — prompts, tool calls, what it says between them,
// replies — and a composer whose words go into that conversation — typed in when it is running,
// resumed with them when it is parked; the hub decides which (`/api/sessions/followup`).
//
// Everything here is keyed by the CONVERSATION (`claude_session_id`), not the row: a resume makes a
// new row for the same conversation, so the row the view was opened on can stop being the one that
// is talking. `cur.id` follows the conversation to whichever row is running it.

const nameOf = (x) => x.custom_title || x.label || x.repo || x.id;
const keyOfRow = (r) => r.claude_session_id || r.id;
const newMsgId = () => ((self.crypto && crypto.randomUUID)
  ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// The last /api/sessions payload's rows, from a fetch or a pushed `sessions` frame. With a session
// open it is how the view learns the conversation has moved to a new row (a resume), or the row's
// status changed — the header's facts. The conversation itself arrives as events and is never
// re-read for anything the list says.
function keep(payload) {
  rows = [...(payload.resident || []), ...(payload.evicted || [])];
  // An answer landing while its conversation is open has been read: it is on screen.
  const chat = document.getElementById('ph-chat');
  if (payload.orchestrator && payload.orchestrator.unread && document.visibilityState === 'visible' &&
      ((cur && cur.orch) || (chat && chat.classList.contains('open')))) markOrchRead();
  if (!cur) return;
  const now = rows.find((r) => r.status === 'resident' && keyOfRow(r) === cur.key)
           || rows.find((r) => r.id === cur.id);
  if (!now) return;
  const moved = now.id !== cur.id;
  cur.id = now.id;
  cur.head.prompt = now.prompt || null;
  cur.head.handoff = now.handoff || null;
  cur.head.tabs = now.tabs || [];
  cur.head.reply_at = now.reply_at || cur.head.reply_at;
  readOpen();
  paintAsk();
  paintTabs();
  const bg = now.background || null;
  if (JSON.stringify(bg) !== JSON.stringify(cur.head.background || null)) { cur.head.background = bg; paintBody(); }
  if (moved || now.status !== cur.head.status) reload();
}

// THE DIALOG A SESSION IS STOPPED ON, in the session itself (routes/prompts.js). The notification
// carries the same buttons, but it is swiped away by habit; this stays until the dialog is answered —
// here, on the watch, in the notification or at the keyboard — and the `sessions` frame that follows
// takes it down. It leads with what the session says the call is for (`desc`, the description Claude
// writes on a Bash or Agent call) and holds the call itself under it, scrollable, so a long command can
// be read whole before it is approved.
function paintAsk() {
  const el = document.getElementById('repospane');
  const ask = el && el.querySelector('.sv-ask');
  if (!ask || !cur) return;
  const p = cur.head && cur.head.prompt;
  ask.hidden = !p;
  if (!p) { ask.dataset.id = ''; return; }
  if (ask.dataset.id === p.id) return;
  ask.dataset.id = p.id;
  ask.classList.remove('sending');
  const desc = ask.querySelector('.sv-ask-desc');
  desc.textContent = p.desc || '';
  desc.hidden = !p.desc;
  const line = ask.querySelector('.sv-ask-line');
  line.textContent = p.line;
  line.scrollTop = 0;
}

// SESSION TABS. A session view is a strip of tabs: the conversation itself ('session', always there)
// and any extra views the session has open beside it. Each tab keeps its pane mounted while another is
// shown, so switching to the conversation to read something and back loses nothing. The strip shows only
// when there is more than the conversation.
//
// A kind of tab is an entry in TAB_KINDS (how to draw it into its pane) plus a line in tabsOf (when the
// session has one). `mount` answers a close function or `{ close, update, shown }`: `update` takes a newer
// head of the same tab (its `v` moved), `shown` whether its pane is the one on screen. `selfEnds` kinds take
// their own tab down through `done` once they have shown how they ended; any other kind's tab goes the moment
// the session payload stops listing it. `front` says when a tab that appears comes to the front: 'always'
// (it needs him now), 'new' (only one that appears while the session is open, not one already there when
// it opened), or never.
const TAB_KINDS = {
  // A screen the session handed over (routes/handoffs.js). The Mac's screen is shown LIVE (screen.js),
  // its Done and Cancel ending the handoff; when no picture comes, and for the Pi's browser, it is the
  // screenshot tap screen (handoff.js). Opening the session lands on the conversation even with one open:
  // its notification names the tab when that is where he should land (pendingTab).
  // A handoff on the Pi's browser: the screenshot tap screen. A Mac handoff is no tab at all (below).
  handoff: { label: () => 'Handoff', selfEnds: true, front: 'new', mount: (pane, t, done) => openHandoff(t.id, { mount: pane, onEnd: done }) },
  // THE ONE VIEW OF THE MAC: its whole screen, live (screen.js), every app and window on it, opened from the
  // session bar or a Mac handoff's push. A handoff changes nothing in it: the session sees his work itself
  // and closes the ask. It is the phone's, not the session's, so it stays until he closes it.
  screen: { label: () => 'Mac', selfEnds: true, front: 'always',
    mount: (pane, t, done) => openScreen({ mount: pane, session: cur && !cur.orch ? cur.id : null, onEnd: done }) },
  // Something the session put up with the session_tab tool (sessiontabs.js), labelled by the session.
  content: { label: (t) => t.title || 'Tab', front: 'new', mount: (pane, t) => mountContent(pane, t) },
  // A live view of a Chrome tab the session drives (sessiontabs.js, lib/liverelay.js), labelled by its site.
  chrome: { label: (t) => hostOf(t.url) || 'Chrome', mount: (pane, t) => mountLive(pane, t) },
};

function hostOf(url) {
  try { return url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch (_) { return ''; }
}

function tabsOf(head) {
  const tabs = [];
  const ho = head && head.handoff;
  // A Mac handoff is no tab: he works it on the Mac view, opened from the session bar or its push.
  if (ho && !/^mac-/.test(ho.target || '')) tabs.push({ key: 'handoff:' + ho.id, kind: 'handoff', id: ho.id, target: ho.target, focus: ho.focus });
  // A Chrome tab driven on the Mac is already on the Mac tab, where every window of it can be worked; a
  // second view of one tab, whose input reaches only that tab, is not shown. The Pi's browser has no other view.
  for (const t of (head && head.tabs) || []) if (TAB_KINDS[t.kind] && !(t.kind === 'chrome' && t.machine === 'mac')) tabs.push({ ...t, key: `${t.kind}:${t.id}` });
  return tabs;
}

let pendingTab = null;   // a tab to show once its session opens (a notification tap names one)

function paintTabs() {
  const el = document.getElementById('repospane');
  const sv = el && el.querySelector('.sv');
  if (!sv || !cur) return;
  const at = cur;
  const want = tabsOf(at.head);
  for (const t of want) if (!at.tabs.has(t.key)) addTab(at, sv, t);
  for (const [key, entry] of at.tabs) {
    const now = want.find((t) => t.key === key);
    // A handoff tab the session no longer shows goes when another handoff takes its place: two live views at
    // once are two screen shares from one phone, and the screen agent keeps only the newest of those.
    const replaced = entry.t.kind === 'handoff' && want.some((t) => t.kind === 'handoff');
    if (!now) { if (!TAB_KINDS[entry.t.kind].selfEnds || replaced) dropTab(at, key); continue; }
    if (now.v !== entry.t.v || now.url !== entry.t.url || now.title !== entry.t.title) {
      entry.t = now;
      if (entry.ctl.update) entry.ctl.update(now);
    }
  }
  at.tabsPainted = true;
  if (pendingTab === 'screen') { openScreenTab(at, sv); pendingTab = null; }
  if (pendingTab && at.tabs.has(pendingTab)) { showTab(at, pendingTab); pendingTab = null; }
  paintStrip(at);
}

// He is going to the Mac for an ask: the Mac puts that ask's app or tab back in front, since anything may have
// come up there between the asking and now (data-layer handoffAgent `showAsk`). `soft`: he came back to a Mac
// view already open, where a step he has started is left as it is.
function bringUp(what) {
  fetch('/api/handoffs/show', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(what) })
    .then((r) => { if (!r.ok) throw new Error(`answered ${r.status}`); })
    .catch((e) => console.error('[sessions] the ask was not put in front on the Mac:', e.message));
}

// The Mac's screen: opened beside the conversation, or brought forward when it is already open.
function openScreenTab(at, sv) {
  if (at.tabs.has('screen')) showTab(at, 'screen');
  else { addTab(at, sv, { key: 'screen', kind: 'screen' }); paintStrip(at); }
}

function addTab(at, sv, t) {
  const pane = document.createElement('div');
  pane.className = 'sv-pane'; pane.dataset.tab = t.key; pane.hidden = true;
  sv.append(pane);
  const entry = { t, pane, ctl: {} };
  at.tabs.set(t.key, entry);
  const m = TAB_KINDS[t.kind].mount(pane, t, () => dropTab(at, t.key));
  entry.ctl = typeof m === 'function' ? { close: m } : (m || {});
  const front = TAB_KINDS[t.kind].front;
  if (front === 'always' || (front === 'new' && at.tabsPainted)) showTab(at, t.key);
}

function showTab(at, key) {
  const el = document.getElementById('repospane');
  if (!el || cur !== at) return;
  at.tab = key;
  el.querySelectorAll('.sv-pane').forEach((p) => { p.hidden = p.dataset.tab !== key; });
  for (const [k, e] of at.tabs) if (e.ctl.shown) e.ctl.shown(k === key);
  paintStrip(at);
}

function dropTab(at, key) {
  const entry = at.tabs.get(key);
  if (!entry) return;
  at.tabs.delete(key);
  try { entry.ctl.close && entry.ctl.close(); } catch (_) {}
  entry.pane.remove();
  if (at.tab === key) showTab(at, 'session'); else paintStrip(at);
}

function closeTabs(at) {
  if (!at || !at.tabs) return;
  for (const [, entry] of at.tabs) { try { entry.ctl.close && entry.ctl.close(); } catch (_) {} }
  at.tabs.clear();
}

function paintStrip(at) {
  const el = document.getElementById('repospane');
  const strip = el && el.querySelector('.sv-tabs');
  if (!strip || cur !== at) return;
  strip.hidden = at.tabs.size === 0;
  const tabs = [['session', 'Session'], ...[...at.tabs].map(([key, e]) => [key, TAB_KINDS[e.t.kind].label(e.t)])];
  strip.innerHTML = tabs.map(([key, label]) =>
    `<button type="button" class="sv-tab${at.tab === key ? ' on' : ''}" data-tab="${esc(key)}">${esc(label)}</button>`).join('');
}

// A handoff notification tapped (shared.js `__openHandoff`): its session, on the Mac view for a Mac
// handoff (which the Mac puts back in front), or its handoff tab for the Pi's browser. A handoff
// with no session, or one the hub no longer has, is drawn over everything as before.
window.__openHandoffTab = async (id) => {
  let session = null, mac = false;
  try {
    const r = await fetch(`/api/handoffs/${encodeURIComponent(id)}?after=-1&wait=0`);
    if (r.ok) { const v = await r.json(); session = v.session || null; mac = /^mac-/.test(v.target || ''); }
  } catch (_) {}
  if (!session || !document.getElementById('repospane')) { openHandoff(id); return; }
  if (mac) bringUp({ id });
  pendingTab = mac ? 'screen' : 'handoff:' + id;
  await window.__showSession(session);
};

async function answerAsk(decision) {
  const el = document.getElementById('repospane');
  const ask = el && el.querySelector('.sv-ask');
  const id = ask && ask.dataset.id;
  if (!id || ask.classList.contains('sending')) return;
  ask.classList.add('sending');
  try {
    const r = await fetch(`/api/session-prompts/${encodeURIComponent(id)}/decide`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }),
    });
    // Decided (by this tap or an earlier one anywhere) or already gone: either way it is over.
    if (r.ok || r.status === 404) { if (cur && cur.head && cur.head.prompt && cur.head.prompt.id === id) cur.head.prompt = null; paintAsk(); return; }
    console.error('[sessions] prompt decide failed:', r.status);
  } catch (e) { console.error('[sessions] prompt decide failed:', e.message); }
  ask.classList.remove('sending');
}

// ---- THE CONVERSATION IS ONE LIST OF EVENTS ---------------------------------------------------
// Prompt, tool, text and reply, each with a position (`seq`) and an identity (`id`), from the hub
// (routes/conversation.js, the event log). What this view holds is that list and nothing else, and the whole rule
// for keeping it right is below in `frame`: the next seq is appended, a gap is fetched, an old seq is
// ignored. A prompt queued behind a running turn and later read is one event at two moments, same id,
// drawn where the model took it. The watch keeps the same list by the same rule (Sessions.swift).
//
// The one thing on screen that is not from the hub is a PLACEHOLDER: the user's words the instant they are
// sent, before the machine has typed them into the session. It carries the message's own id, and the
// event that comes back for it does too (`cmd`), so it is replaced by id, never by matching text.

/** Merge events into a list by seq: a fetch that fills a gap and a frame that arrived meanwhile cannot disagree. */
function absorb(list, events) {
  const by = new Map(list.map((e) => [e.seq, e]));
  for (const e of events || []) if (e && Number.isFinite(e.seq)) by.set(e.seq, e);
  return [...by.values()].sort((a, b) => a.seq - b.seq);
}

function take(at, events, epoch) {
  // A different epoch is a hub that restarted and numbered from one again: what is held is stale.
  if (epoch && at.epoch && epoch !== at.epoch) at.events = [];
  if (epoch) at.epoch = epoch;
  at.events = absorb(at.events, events);
  at.last = at.events.length ? at.events[at.events.length - 1].seq : 0;
  settlePlaceholders(at);
}

// A PLACEHOLDER ENDS WHEN THE LIST HOLDS ITS WORDS, judged against EVERYTHING held, never only the events
// that just arrived (public/placeholders.js has the rule). Placeholders are held per conversation, outside
// the open view, so leaving a session before its words come back and opening it again still shows them.
const pending = placeholderStore();
function settlePlaceholders(at) {
  const left = pending.settle(at.key, at.events);
  // A reply after the words were sent, with their placeholder still up ten seconds later, means the event
  // for them never arrived by either rule: the doubled prompt on screen. Reported once, as an error, so the
  // responder hears of it rather than the user. The wait lets the event for words typed just as the
  // previous turn ended arrive behind that turn's reply.
  for (const p of left) {
    if (p.checking || !at.events.some((e) => e.kind === 'reply' && e.seq > p.after)) continue;
    p.checking = true;
    setTimeout(() => {
      if (!pending.list(at.key).includes(p)) return;
      reportPageError(`session view: a sent prompt's placeholder is still up after a reply (session ${at.id}, msg ${p.cmd})`);
    }, 10000);
  }
}

async function fetchEvents(at, since) {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(at.id)}/events${since ? '?since=' + since : ''}`);
    if (!r.ok) return;
    const j = await r.json();
    if (cur !== at) return;
    take(at, j.events, j.epoch);
    paintBody();
  } catch (_) { /* the next frame's seq will ask again */ }
}

// An `ev` frame: one event of some conversation. Only the open one's are taken.
function frame(a) {
  if (!cur || !a || !a.ev || a.conversation !== cur.key) return;
  const at = cur;
  if (a.session && a.session !== at.id) at.id = a.session;   // the row running the conversation now
  if (a.epoch !== at.epoch) { fetchEvents(at); return; }
  const seq = a.ev.seq;
  if (!Number.isFinite(seq) || seq <= at.last) return;
  if (seq > at.last + 1) fetchEvents(at, at.last);            // a gap: what went by while this was not listening
  take(at, [a.ev]);
  paintBody();
}

let following = false, connected = false;
// Opened on the first open rather than at mount: #repospane is in the kiosk's markup too, and a wall
// that never opens a session has no use for the frames. It then stays for the life of the page, like
// every other stream here — `liveStream` keeps rebuilding a socket after `close()`.
function follow() {
  if (following) return;
  following = true;
  liveStream('/api/session-stream', {
    sessions: (e) => { let d; try { d = JSON.parse(e.data); } catch (_) { return; } adoptFrame(d); paintList(); },
    ev: (e) => { let a; try { a = JSON.parse(e.data); } catch (_) { return; } frame(a); },
    agent: (e) => {
      let a; try { a = JSON.parse(e.data); } catch (_) { return; }
      hear(a);
      if (cur && !cur.orch && a.conversation === cur.key) cur.agents.frame(a);
    },
  }, {
    // A RE-connect: whatever went by while the socket was down is in the list on the hub, not here.
    onOpen: () => { if (connected && cur) reload(); connected = true; },
  });
}

// Coming back to the app re-reads the open session, since a suspended stream missed whatever went by.
// How the view scrolls is `threadScroll` in shared.js; the re-read moves it only if it was following.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && cur) reload(); });

// The header's facts and the whole list, from the hub. A merge, not a replacement: a frame that
// arrived while this was in flight is kept, and a gap either way is filled.
async function reload() {
  if (!cur) return;
  if (cur.orch) { orchResync(); return; }
  const at = cur, asked = performance.now();
  let d;
  try {
    const r = await fetch('/api/sessions/' + encodeURIComponent(at.id));
    if (!r.ok) return;
    d = await r.json();
  } catch (_) { return; }
  if (cur !== at) return;
  at.head = d;
  take(at, d.events, d.epoch);
  at.agents.take(d.agents, asked);
  at.agents.refresh();
  paintHead();
  paintBody();
}

function paintHead() {
  const el = document.getElementById('repospane');
  const d = cur && cur.head;
  if (!el || !d) return;
  const t = el.querySelector('.sv-title'), w = el.querySelector('.sv-where');
  if (t) t.textContent = nameOf(d);
  if (w) w.textContent = cur.orch ? '' : d.worker === 'desk' ? 'Mac' : d.worker === 'fly-desk' ? 'Fly' : d.worker === 'rented-desk' ? 'Rented Mac' : 'Pi';
  // An incident run is framed as an alert while it is open, as its row is in every list.
  const sv = el.querySelector('.sv');
  if (sv) { sv.classList.toggle('incident', !!d.incident); sv.classList.toggle('codex', !!d.codex); }
  paintAsk();
  paintTabs();
}

// What is drawn: every event in order, ONE PER ID, at the position of its LATEST occurrence — a prompt
// moves from where it was queued to where the model read it, and a message the list came to hold twice
// (a restart's seed and the host's report of the same turn) is drawn once — and the user's own words the
// hub does not have yet after everything it does. The session is working when the last event is not a reply.
function shown(at) {
  const seen = new Set(), out = [];
  for (let i = at.events.length - 1; i >= 0; i--) {
    const e = at.events[i];
    if (e.id) { if (seen.has(e.id)) continue; seen.add(e.id); }
    out.push(e);
  }
  return out.reverse();
}

// Every event in order, keyed so a repaint updates in place. The newest message is whatever came last —
// a reply, a thought, a tool call, the user's own words — and the caret of a running turn is not one.
function paintBody() {
  const el = document.getElementById('repospane');
  const body = el && el.querySelector('.sv-body');
  if (!body || !cur || !cur.scroll) return;
  if (cur.orch) { paintOrch(body); return; }
  const list = shown(cur);
  const turning = list.length > 0 && list[list.length - 1].kind !== 'reply';
  // Words sent and not yet back from the session count as working too: a parked session is still being
  // resumed (on Fly, the machine woken first), and nothing else on screen says anything is happening.
  const working = turning || pending.list(cur.key).length > 0;
  const steps = list.map((e) => e.kind === 'prompt'
    // Queued (sent, not yet read) is dimmed; it takes its full colour and its real place when read.
    ? { key: 'p' + e.id, html: `<div class="sv-words${e.seen === false ? ' sv-queued' : ''}">${saidHtml(e.text)}</div>` }
    : { key: 'e' + e.seq, html: e.kind === 'reply'
      ? `<div class="sv-turn"><div class="sv-reply">${md(String(e.text || '').trim())}</div></div>`
      : e.kind === 'text'
        ? `<div class="sv-thought">${md(e.text)}</div>`
        : `<div class="sv-tool">${esc(e.text)}</div>`, call: e.kind === 'tool' ? e.id : null });
  // The agents it started: a finished one stands where its call was, a running one under everything.
  const { items, foot } = cur.agents.weave(steps);
  // The user's words the hub does not have yet: sent from here, on their way to being typed in.
  for (const p of pending.list(cur.key)) items.push({ key: 'q' + p.cmd, html: `<div class="sv-words sv-queued">${saidHtml(p.text)}</div>` });
  if (working) items.push({ key: 'working', html: '<div class="sv-working"><span class="ai-caret">▍</span></div>' });
  // STOP is there exactly while the caret is: it interrupts the turn, as Esc at the keyboard does.
  const halt = el.querySelector('.sv-halt');
  if (halt && !halt.disabled) halt.hidden = !turning || !cur.head || cur.head.status !== 'resident' || !!cur.head.codex;
  // The turn is over but work it started goes on: a background shell, and a background agent that has no row
  // of its own (one the hub has heard nothing from), under a pulsing caret, until the host says they have
  // finished. Not a message.
  const bg = !working && cur.head && cur.head.background;
  items.push(...foot);
  if (bg) {
    const shells = bg.shells && bg.shells.length ? bg.shells : bg.shell ? [''] : [];
    const lines = [...cur.agents.unlisted(bg.agents).map((a) => ['agent', a]), ...shells.map((t) => ['shell', t])];
    if (lines.length) items.push({ key: 'bg', html: '<div class="sv-bg"><span class="ai-caret">▍</span><div class="sv-bg-lines">' +
      lines.map(([k, t]) => `<div class="sv-bg-line"><span class="sv-bg-k">${k}</span>${t ? ' ' + esc(t) : ''}</div>`).join('') +
      '</div></div>' });
  }
  cur.scroll.change(() => { syncKeyed(body, items); cur.agents.dress(body); }, { stay: true });
  readOpen();
}

// The user's words into the open conversation. The text stays in the box until the hub has taken it, and a
// resend of the same words carries the same id, so a lost answer cannot type them twice.
// `at` is the session the words are FOR — a spoken follow-up still transcribing when the user leaves the
// view goes to the session the user spoke it into, not to nothing.
// `how`: 'typed' from the box, 'dictated' from the card's mic; it rides to the command as `via`.
async function sendWords(text, at = cur, how = 'typed') {
  const el = document.getElementById('repospane');
  text = String(text || '').trim();
  // Pictures alone are a message: "look at this" with nothing typed is the common case for a screenshot.
  const picked = cur === at ? shots.slice() : [];   // the tray belongs to the open view
  if (!el || !at || (!text && !picked.length) || at.sending) return;
  for (const a of picked) a.going = true;   // still uploaded if the view is left meanwhile
  let over;
  at.sending = new Promise((done) => { over = done; });
  try { await (at.orch ? sendOrch : sendFollowup)(el, text, picked, at, how); }
  finally { at.sending = null; over(); }
}

// The pictures' names on the hub, once every one has landed. One that did not land fails the send: a message
// that arrives without the picture it is about is worse than one that says it did not go.
async function landed(picked) {
  await Promise.all(picked.map((a) => a.up));
  if (picked.some((a) => !a.name)) throw new Error('Upload failed');
  return picked.map((a) => a.name);
}

// Words that did not go back to where they can be sent again: the box, when their conversation is the one open
// (it may have been left and opened again meanwhile), otherwise held for when it next is.
function giveBack(el, at, text, picked) {
  if (cur && cur.key === at.key) {
    const box = el.querySelector('.sv-text');
    if (box && !box.value.includes(text)) box.value = [text, box.value.trim()].filter(Boolean).join(' ');
    if (cur !== at) cur.msg = at.msg;
    return;
  }
  const was = unsent.get(at.key);
  unsent.set(at.key, { text: [was && was.text, text].filter(Boolean).join(' '), msg: was ? null : at.msg,
    pics: [...(was ? was.pics : []), ...picked.map((a) => a.name).filter(Boolean)] });
}

async function sendFollowup(el, text, picked, at, how) {
  const status = el.querySelector('.sv-status');
  const say = (t) => { if (status && cur === at) status.textContent = t || ''; };
  if (!at.msg || at.msg.text !== text) at.msg = { text, id: newMsgId() };
  const msgId = at.msg.id;
  const after = at.last;   // how far the list had got before these words could be in it
  if (cur === at) el.querySelector('.sv').classList.add('sending');
  say('');
  // The user's words on screen the instant they are sent, before the hub has answered — which for a parked
  // session on Fly includes waking that machine. Keyed by the message's own id, which the event for them
  // carries back (`cmd`), so it is replaced by id; held per conversation, so it outlives leaving the view.
  pending.add(at.key, { cmd: msgId, text: text || '(picture)', after });
  if (cur === at) paintBody();
  try {
    const pics = await landed(picked);
    const r = await fetch('/api/sessions/followup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: at.id, text, attachments: pics, client_msg_id: msgId,
                             via: { how, device: /iPhone|iPad/.test(navigator.userAgent) ? 'phone' : 'desktop' } }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || String(r.status));
    // The hub taking nothing (`ignored`: a thank-you-shaped transcription) shows nothing.
    if (j.ignored) pending.drop(at.key, msgId);
    else settlePlaceholders(at);
    at.msg = null;
    at.boxDictated = false;
    if (cur === at) {
      const box = el.querySelector('.sv-text');
      if (box && box.value.trim() === text) box.value = '';
      dropShots(el, picked);
      paintBody();   // the words land like any arrival
    }
  } catch (e) {
    pending.drop(at.key, msgId);
    if (cur === at) paintBody();
    giveBack(el, at, text, picked);
    say(String(e.message || e));
  }
  if (cur === at) el.querySelector('.sv').classList.remove('sending');
}

// Takes pictures out of the tray: those a message carried, or all of them. One picked while it was going up stays.
function dropShots(el, gone = shots) {
  for (const a of gone) URL.revokeObjectURL(a.url);
  shots = shots.filter((a) => !gone.includes(a));
  paintTray(el);
}
function paintTray(el) {
  const tray = el.querySelector('.sv-tray');
  if (tray) tray.innerHTML = shots.map((a, i) =>
    `<span class="sv-shot${a.name ? '' : ' up'}"><img src="${esc(a.url)}" alt="">` +
    `<button type="button" class="sv-shot-x" data-i="${i}" aria-label="Remove">✕</button></span>`).join('');
}

// ---- THE ORCHESTRATOR, OPENED AS A SESSION -----------------------------------------------------
// The hub's own conversation in the same view as every session (mountView): the same bar, composer,
// swipe and scroll. Only where it comes from and where words go differ. Its conversation is the hub
// thread (public/orchthread.js), kept from the page's one voice stream whether or not it is open, and
// what is typed or said here is a command to the hub, never a session's follow-up.
const ORCH = 'orchestrator';
const orch = orchThread({ placeAt });
const repaintOrch = () => { if (cur && cur.orch) paintBody(); };
onActivity((a) => { orch.activity(a); repaintOrch(); });
onPending((p) => { orch.heard(p); repaintOrch(); });
onThread((row) => {
  if (row) { orch.take(row); repaintOrch(); } else if (cur && cur.orch) orchResync();   // null: the stream reconnected
});

function openOrch() {
  const el = document.getElementById('repospane');
  if (!el) return false;
  follow();
  ++opening;   // a session still loading stands down
  leaveOpen();
  // Drawn at once from what is held, then brought current.
  mountView(el, { id: ORCH, key: ORCH, orch: true, head: { id: ORCH, label: 'Orchestrator' }, events: [] });
  orchResync();
  return true;
}

const ORCH_PAGE = 100;
async function orchRows(before) {
  const r = await fetch(`/api/voice-messages?focus=hub&history=1&limit=${ORCH_PAGE}${before ? '&before=' + encodeURIComponent(before) : ''}`);
  if (!r.ok) throw new Error('voice-messages ' + r.status);
  return r.json();
}
async function orchResync() {
  if (document.visibilityState === 'visible') markOrchRead();
  try {
    const list = await orchRows();
    const r = await fetch('/api/voice-pending');
    if (!r.ok) throw new Error('voice-pending ' + r.status);
    orch.merge(list, await r.json());
  } catch (e) { console.error('orchestrator view: reading the conversation failed', e); }
  repaintOrch();
}
// The stretch before the oldest row held, when the view is scrolled to its top.
let orchOlder = false, orchStart = false;
async function orchBack() {
  if (orchOlder || orchStart || !orch.oldest) return;
  orchOlder = true;
  try {
    const list = await orchRows(orch.oldest);
    if (list.length < ORCH_PAGE) orchStart = true;
    orch.merge(list);
    repaintOrch();
  } catch (e) { console.error('orchestrator view: reading earlier messages failed', e); }
  orchOlder = false;
}

function paintOrch(body) {
  const v = orch.view();
  const items = v.items.map((e) => ({ key: e.key, html: orchHtml(e) }));
  if (v.working) items.push({ key: 'working', html: '<div class="sv-working"><span class="ai-caret">▍</span></div>' });
  cur.scroll.change(() => syncKeyed(body, items));
  checkOrder('orchestrator', orch.rows, reportPageError);
}
function orchHtml(e) {
  if (e.kind === 'rule') return '<div class="ai-ctx-rule"></div>';
  if (e.kind === 'tool') return `<div class="sv-tool">${esc(e.text)}</div>`;
  if (e.kind === 'text') return `<div class="sv-thought">${md(e.text)}</div>`;
  if (e.kind === 'prompt') {
    const words = e.text ? mdInline(e.text) : e.pics.length ? '' : '<span class="ai-dots"><i></i><i></i><i></i></span>';
    return `<div class="sv-words${e.queued ? ' sv-queued' : ''}">${shotsHtml(e.pics)}${words}</div>`;
  }
  // A reply relayed from a session is named and tinted, and a tap on it opens that session (`data-sess`).
  return `<div class="sv-turn${e.sid ? ' sv-relay' : ''}${e.engine ? ' sv-' + e.engine : ''}"${e.sid ? ` data-sess="${esc(e.sid)}"` : ''}>` +
    `<div class="sv-reply">${md(e.text)}</div>${e.session ? `<span class="ai-session">${esc(e.session)}</span>` : ''}</div>`;
}

// Typed words, and any pictures, as a command to the hub.
async function sendOrch(el, text, picked, at) {
  const status = el.querySelector('.sv-status'), box = el.querySelector('.sv-text');
  if (!at.msg || at.msg.text !== text) at.msg = { text, id: newMsgId() };   // a resend carries the same id
  const id = at.msg.id;
  el.querySelector('.sv').classList.add('sending');
  status.textContent = '';
  orch.sent(id, text, picked.map((a) => a.name).filter(Boolean));
  repaintOrch();
  try {
    const pics = await landed(picked);
    orch.named(id, (await sendTyped({ text, attachments: pics, client_msg_id: id })).id);
    at.msg = null;
    if (cur === at) {
      if (box.value.trim() === text) box.value = '';
      dropShots(el, picked);
    }
  } catch (e) {
    orch.unsent(id);
    console.error('orchestrator view: a typed command was not sent', e);
    giveBack(el, at, text, picked);
    if (cur === at) status.textContent = 'Send failed';
  }
  if (cur === at) el.querySelector('.sv').classList.remove('sending');
  repaintOrch();
}

// Opens one session over the list. False when there is no such row to show, so a caller with
// somewhere else to go (a notification tap) can go there.
// Shrunk before upload, the same as the chat composer's: a phone photo is several megabytes of detail
// no model reads, and the session's machine has to pull it down again on the other side.
async function uploadShot(file) {
  const img = await new Promise((ok, no) => {
    const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = URL.createObjectURL(file);
  });
  const scale = Math.min(1, 1568 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  URL.revokeObjectURL(img.src);
  const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.85));
  const r = await fetch('/api/attach', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.path) throw new Error(j.error || 'upload failed');
  return j.path;
}

// THE USER'S WORDS, with any pictures drawn as pictures.
//
// A session is typed into, so an attachment reaches it as a line naming local files — which is the
// right thing for the session and the wrong thing to show the user, since the user is the one who attached them.
// The basename IS the hub's object name (the host saves each file under it, see fetchAttachment), so
// the same bytes come back from /api/attachment and the line becomes the thumbnails it stands for.
const ATTACH_RE = /^\[Jared attached [^:\]]*: ([^\]]+?) — read (?:it|them) now\.\]\s*/;
function saidHtml(text) {
  const m = ATTACH_RE.exec(String(text || ''));
  if (!m) return mdInline(String(text || ''));
  const shots = m[1].split(',').map((p) => p.trim().split('/').pop()).filter((n) => /^[\w.-]+$/.test(n));
  const rest = String(text).slice(m[0].length).trim();
  return shotsHtml(shots) + (rest ? mdInline(rest) : '');
}

function shotsHtml(names) {
  return names.length
    ? `<span class="sv-said-shots">${names.map((n) =>
        `<img src="/api/attachment?path=${encodeURIComponent(n)}" alt="">`).join('')}</span>`
    : '';
}

// The open session's newest reply is read once it is on screen (`unread` in buildSessions): run on every
// paint of the thread, so a reply landing while the view is open is read as it lands, and again when the pane
// or the app comes into view, since a session left open behind another pane is not being read. The hub is told
// which reply, and once per reply.
function readOpen() {
  const at = cur, el = document.getElementById('repospane');
  if (!at || at.orch || !el || document.visibilityState !== 'visible') return;
  const box = el.getBoundingClientRect(), mid = window.innerWidth / 2;
  if (!(box.left < mid && box.right > mid)) return;
  const reply = newestReply(at.events, at.head && at.head.reply_at);
  if (!marks.note(at.key, reply)) return;
  fetch('/api/sessions/seen', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: at.id, at: new Date(reply).toISOString() }) })
    .then((r) => { if (!r.ok) throw new Error('answered ' + r.status); })
    .catch((e) => { marks.undo(at.key, reply); paintList(); console.error('sessions: marking a session read failed', e); });
}

const SPEAK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"></path><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M19 5a10 10 0 0 1 0 14"></path></svg>';
const SCREEN_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="13" rx="2"></rect><path d="M8 21h8M12 17v4"></path></svg>';
const STOP_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1"></rect></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"></rect><rect x="14" y="5" width="4" height="14" rx="1"></rect></svg>';
const PLAY_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M7 5v14l12-7z"></path></svg>';

async function openSession(id) {
  const el = document.getElementById('repospane');
  if (!el || !id) return false;
  if (id === ORCH) return openOrch();
  follow();
  // A parked row whose conversation is running again under a newer row opens as that one.
  const tapped = rows.find((r) => r.id === id);
  const live = tapped && rows.find((r) => r.status === 'resident' && keyOfRow(r) === keyOfRow(tapped));
  const rowId = (live || tapped || { id }).id;
  const ticket = ++opening, asked = performance.now();
  let d;
  try {
    const r = await fetch('/api/sessions/' + encodeURIComponent(rowId));
    if (!r.ok) return false;
    d = await r.json();
  } catch (_) { return false; }
  // A later open overtook this one while it loaded (a notification tap racing the session restored at
  // mount): that one is what is on screen, so this one stands down as handled.
  if (ticket !== opening) return true;
  leaveOpen();
  const at = { id: d.id, key: keyOfRow(d), head: d, epoch: null, events: [], last: 0 };
  take(at, d.events, d.epoch);
  at.agents = agentRows(at.key, { repaint: () => { if (cur === at) paintBody(); }, scroll: () => at.scroll });
  at.agents.take(d.agents, asked);
  mountView(el, at);
  return true;
}

// Whatever is open lets go of its microphone and its tabs.
function leaveOpen() {
  if (cur && cur.rec) cur.rec.dispose();   // leaving mid-recording abandons it; a clip already stopped still sends
  if (cur && cur.agents) cur.agents.close();
  closeTabs(cur);
}

// The view itself, in place of the list: a session's, or the orchestrator's (`at.orch`).
function mountView(el, at) {
  Object.assign(at, { msg: null, sending: null, rec: null, tabs: new Map(), tab: 'session' });
  cur = at;
  remember(at.id);
  dropShots(el);   // pictures picked for the view before this one are not for this one
  const pane = el.closest('.pane');
  if (pane) pane.classList.add('sv-open');
  el.innerHTML =
    '<div class="sv">' +
      '<div class="sv-bar"><button class="sv-back" type="button">‹ Sessions</button>' +
        '<span class="sv-title"></span>' +
        '<button class="sv-halt" type="button" hidden>Stop</button>' +
        '<button class="sv-screen" type="button" aria-label="The Mac\'s screen">' + SCREEN_SVG + '</button>' +
        '<span class="sv-where"></span>' +
        '<button class="sv-speak-stop" type="button" aria-label="Stop reading" hidden>' + STOP_SVG + '</button>' +
        '<button class="sv-speak" type="button" aria-label="Read the reply aloud">' + SPEAK_SVG + '</button></div>' +
      '<div class="sv-tabs" hidden></div>' +
      '<div class="sv-pane" data-tab="session">' +
      '<div class="sv-body"></div>' +
      '<div class="sv-ask" hidden><div class="sv-ask-what"><div class="sv-ask-desc" hidden></div><div class="sv-ask-line"></div></div>' +
        '<div class="sv-ask-btns"><button class="sv-ask-btn deny" type="button" data-decide="deny">Deny</button>' +
        '<button class="sv-ask-btn allow" type="button" data-decide="allow">Approve</button></div></div>' +
      '<div class="sv-input">' +
        '<button class="ai-mic sv-mic" type="button" aria-label="Tap to talk"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0"></path><line x1="12" y1="18" x2="12" y2="22"></line></svg></button>' +
        '<button class="ai-mic sv-clip" type="button" aria-label="Attach a picture"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><path d="M21 15l-5-5L5 21"></path></svg></button>' +
        '<input class="sv-file" type="file" accept="image/*" multiple hidden>' +
        '<input class="ai-text sv-text" type="text" placeholder="Message…" autocomplete="off">' +
        '<button class="ai-send sv-send" type="button">Send</button>' +
        '<div class="ai-status sv-status"></div>' +
      '</div>' +
      '<div class="sv-tray"></div>' +
      '</div>' +
    '</div>';
  // A fresh body, so the first paint lands on the newest message, as opening a thread does.
  at.scroll = threadScroll(el.querySelector('.sv-body'), { lands: (n) => !n.matches('.sv-working, .sv-bg, .sv-ag.pinned') });
  if (at.agents) el.querySelector('.sv-body').addEventListener('click', (e) => at.agents.tap(e));
  paintHead();
  paintBody();
  if (at.orch) el.querySelector('.sv-body').addEventListener('scroll', (e) => { if (e.target.scrollTop < 80) orchBack(); }, { passive: true });
  // The session's last reply, read aloud in a real voice (speak.js). While it plays the button is a
  // pause — which keeps the place, so carrying on does not start the reply over — and a stop sits
  // beside it.
  const say = el.querySelector('.sv-speak'), hush = el.querySelector('.sv-speak-stop');
  say.addEventListener('click', () => {
    if (speaking()) {
      if (paused()) { resumeSpeaking(); say.innerHTML = PAUSE_SVG; } else { pauseSpeaking(); say.innerHTML = PLAY_SVG; }
      return;
    }
    const reply = at.orch ? orch.lastReply() : [...at.events].reverse().find((e) => e.kind === 'reply');
    if (!reply) return;
    say.classList.add('on');
    say.innerHTML = PAUSE_SVG;
    hush.hidden = false;
    speak(reply.text, () => { say.classList.remove('on'); say.innerHTML = SPEAK_SVG; hush.hidden = true; });
  });
  hush.addEventListener('click', () => stopSpeaking());
  // Interrupt the running turn (`/api/sessions/stop`). What was queued behind it runs next; otherwise the
  // session waits for the next message. The button stays down until the machine has answered.
  const halt = el.querySelector('.sv-halt');
  halt.addEventListener('click', async () => {
    if (halt.disabled) return;
    halt.disabled = true;
    halt.classList.add('busy');
    const st = el.querySelector('.sv-status');
    try {
      const r = await fetch('/api/sessions/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: at.id }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok && st && cur === at) st.textContent = j.error || ('Stop failed (' + r.status + ')');
    } catch (_) {
      if (st && cur === at) st.textContent = 'Stop failed';
    } finally {
      halt.disabled = false;
      halt.classList.remove('busy');
      if (cur === at) paintBody();
    }
  });
  const box = el.querySelector('.sv-text'), mic = el.querySelector('.sv-mic'), status = el.querySelector('.sv-status');
  // PICTURES INTO A TERMINAL SESSION. A session is typed into, so an image cannot be sent to it — what
  // is sent is a PATH. The hub keeps the bytes (`/api/attach`, the same bucket the chat composer uses)
  // and the machine that owns the session pulls them down beside its stashed prompts, so what reaches
  // the tty is a line naming a local file the session can read. Nothing here knows any of that: it
  // uploads, and hands the names to the follow-up.
  const fileIn = el.querySelector('.sv-file'), tray = el.querySelector('.sv-tray');
  el.querySelector('.sv-clip').addEventListener('click', () => fileIn.click());
  const held = unsent.get(at.key);
  if (held) {
    unsent.delete(at.key);
    box.value = held.text;
    at.msg = held.msg;
    shots = held.pics.map((name) => ({ url: '/api/attachment?path=' + encodeURIComponent(name), name, up: Promise.resolve() }));
    paintTray(el);
  }
  tray.addEventListener('click', (e) => {
    const x = e.target.closest('.sv-shot-x'); if (!x) return;
    const [gone] = shots.splice(Number(x.dataset.i), 1);
    if (gone) URL.revokeObjectURL(gone.url);
    paintTray(el);
  });
  // All of them show in the tray at once, and go up one after another.
  fileIn.addEventListener('change', () => {
    const files = [...(fileIn.files || [])]; fileIn.value = '';
    let last = Promise.resolve();
    for (const f of files) {
      const a = { url: URL.createObjectURL(f), name: null };
      a.up = last = last.then(async () => {
        if (!a.going && !shots.includes(a)) return;   // removed, or its view left, before its turn
        try { a.name = await uploadShot(f); }
        catch (e) {
          reportPageError('a picture for a session did not upload: ' + (e && e.message || 'unreadable'), e && e.stack);
          shots = shots.filter((s) => s !== a);
          if (cur === at) status.textContent = 'Upload failed';
        }
        if (cur === at) paintTray(el);
      });
      shots.push(a);
    }
    paintTray(el);
  });
  el.querySelector('.sv-screen').addEventListener('click', () => {
    openScreenTab(at, el.querySelector('.sv'));
    if (!at.orch) bringUp({ session: at.id });
  });
  el.querySelector('.sv-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.sv-tab');
    if (!b) return;
    if (b.dataset.tab === 'screen' && at.tab !== 'screen' && !at.orch) bringUp({ session: at.id, soft: true });
    showTab(at, b.dataset.tab);
  });
  el.querySelector('.sv-ask').addEventListener('click', (e) => {
    const b = e.target.closest('[data-decide]');
    if (b) answerAsk(b.dataset.decide);
  });
  el.querySelector('.sv-back').addEventListener('click', showList);
  swipeBack(el.querySelector('.sv'), () => { if (cur === at) showList(); });
  // Words the mic held in the box while an earlier message went up are still dictation when the box is sent.
  const fromBox = () => sendWords(box.value, cur, cur && cur.boxDictated ? 'dictated' : 'typed');
  el.querySelector('.sv-send').addEventListener('click', fromBox);
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); fromBox(); } });
  // Spoken words go straight in, as they do on the watch: `dryWhen` has the hub transcribe without enqueueing a voice command, and the transcript
  // is sent as the follow-up. PRESS TO START, PRESS TO SEND, the same as every mic button (makeRecorder).
  // To the orchestrator, what is said IS a voice command; with pictures picked it joins the box, to go with them.
  at.rec = makeRecorder({
    dryWhen: () => !at.orch || shots.length > 0,
    ...(at.orch ? {} : { session: at.id }),
    // Failures only: the red mic is what says it is listening (see initCard in voiceagent.js). A send
    // starting again ('busy', the outbox retrying a clip) or recording again ('rec', a resume after
    // Paused) takes the last failure down.
    onStatus: (t, kind) => {
      if (cur !== at) return;
      if (kind === 'err' || kind === 'clear') status.textContent = t || '';
      else if (kind === 'busy' || kind === 'rec') status.textContent = '';
    },
    onState: (s) => { mic.classList.toggle('ai-rec', s === 'rec'); mic.classList.toggle('ai-armed', s === 'armed'); },
    onTranscript: (t) => {
      const words = String(t || '').trim();
      if (!words) return;
      // Spoken while an earlier message is still going up: held in the box rather than dropped.
      if (at.orch && cur !== at) giveBack(el, at, words, []);
      else if (at.orch || (at.sending && cur === at)) { box.value = (box.value.trim() ? box.value.trim() + ' ' : '') + words; at.boxDictated = true; }
      // Spoken there, then left while its earlier message was still going up: sent once that one is done.
      else if (at.sending) at.sending.then(() => sendWords(words, at, 'dictated'));
      else sendWords(words, at, 'dictated');
    },
  });
  bindMic(mic, at.rec);
}

// A SWIPE TO THE RIGHT, from anywhere on the view, closes it — the view follows the finger, and on
// release either gives way to the list at once (past a third of its width, or a flick) or springs back. This pane is the leftmost, so
// the panes scroller has nothing to do with a rightward drag here and the gesture is free to take.
// It is claimed only once the drag is clearly horizontal, so a vertical scroll of the conversation
// never turns into one, and it yields to anything inside that is itself scrolled sideways (a wide
// code block or table), which a rightward drag has to scroll back first.
function swipeBack(sv, close) {
  let x0 = 0, y0 = 0, t0 = 0, dx = 0, mode = null, k = 1;
  const reset = (animate) => {
    sv.style.transition = animate ? 'transform .2s ease-out' : '';
    sv.style.transform = '';
  };
  sv.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { mode = 'no'; return; }
    const t = e.touches[0];
    x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); dx = 0; mode = null;
    // A picture that pans under the finger (a handoff, the Mac's screen, a live Chrome tab) owns every
    // drag that starts on it. Its own preventDefault stops the browser scrolling, not this handler,
    // which would otherwise read a rightward pan as a swipe out of the session.
    if (e.target.closest && e.target.closest('.ho-stage')) { mode = 'no'; return; }
    for (let n = e.target; n && n !== sv; n = n.parentElement) {
      if (n.scrollLeft > 0 && getComputedStyle(n).overflowX !== 'visible') { mode = 'no'; return; }
    }
    // On a wall opened at phone size the shell is scaled, so a screen pixel is not a layout pixel.
    const w = sv.getBoundingClientRect().width;
    k = w ? sv.offsetWidth / w : 1;
  }, { passive: true });
  sv.addEventListener('touchmove', (e) => {
    if (mode === 'no') return;
    const t = e.touches[0];
    const mx = t.clientX - x0, my = t.clientY - y0;
    if (!mode) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      mode = mx > 0 && mx > Math.abs(my) * 1.5 ? 'swipe' : 'no';
      if (mode === 'no') return;
      sv.style.transition = '';
    }
    e.preventDefault();
    dx = Math.max(0, mx);
    sv.style.transform = `translateX(${dx * k}px)`;
  }, { passive: false });
  const end = () => {
    if (mode !== 'swipe') { mode = null; return; }
    mode = null;
    const w = sv.getBoundingClientRect().width || 1;
    const fast = dx / Math.max(1, Date.now() - t0) > 0.5 && dx > 40;
    if (dx > w / 3 || fast) close();   // the list replaces the view on release, nothing to wait out
    else reset(true);
  };
  sv.addEventListener('touchend', end);
  sv.addEventListener('touchcancel', () => { if (mode === 'swipe') reset(true); mode = null; });
}

// Back to the list, from the view's own button or from anything that needs the list on screen.
async function showList() {
  const el = document.getElementById('repospane');
  leaveOpen();
  cur = null;
  remember(null);
  const pane = el && el.closest('.pane');
  if (pane) pane.classList.remove('sv-open');
  // The list as it was last drawn goes up in the same frame, and the fetch then brings it current:
  // waiting on /api/sessions left the pane black for most of a second.
  drawn = null;   // the session view replaced the list's markup
  paintList();
  await load();
}

// AN OPEN SESSION SURVIVES A RELOAD. The page reloads itself whenever a deploy has made it stale, and
// it does that on the way back to visible — which is exactly when a notification tap has just opened
// a session. Without this the session opens and the reload lands the user on home a beat later. Session
// storage, so it belongs to this one web view and a fresh launch starts on home as it should.
const SV_KEY = 'hub:open-session';
function remember(id) {
  try { id ? sessionStorage.setItem(SV_KEY, id) : sessionStorage.removeItem(SV_KEY); } catch (_) {}
}
function remembered() { try { return sessionStorage.getItem(SV_KEY); } catch (_) { return null; } }

// Back to now: the pane shows the list again, which is what a fresh load shows.
window.addEventListener('hubreset', () => {
  const back = tab !== 'main';
  tab = 'main';
  if (cur) showList();
  else if (back) paintList();
});

// Called by the native app when a repo widget row is tapped (statushub://repo/<path>). Sessions are no
// longer started from the phone, so it lands on the session list.
window.__startRepoSession = async () => {
  try { window.__showPane && window.__showPane('repos'); } catch (_) {}
  await showList();
};

// Called by the native app when a session's reply notification is tapped: opens that session, so
// the reply the notification was about is what is on screen. A row that no longer exists lands on
// the list instead. Remembered BEFORE the fetch: a tap that brings a stale page forward reloads it at
// that moment (shared.js reloadWhenIdle), and an id remembered only once the fetch lands is lost with it.
window.__showSession = async (id) => {
  const el = document.getElementById('repospane');
  if (!el) return;
  remember(String(id));
  try { window.__showPane && window.__showPane('repos'); } catch (_) {}
  if (!(await openSession(String(id)))) showList();
};

// A session's reply relayed into the hub conversation (`data-sess` on it, in voiceagent.js and
// phone-home.js) opens that session when tapped. Capture phase, so it wins over the phone's
// conversation strip, whose own tap opens the chat sheet. A link inside the reply stays a link, and a
// tap that ends a text selection stays a selection.
document.addEventListener('click', (e) => {
  const m = e.target.closest && e.target.closest('[data-sess]');
  if (!m || e.target.closest('a') || !document.getElementById('repospane')) return;
  const sel = window.getSelection && window.getSelection();
  if (sel && !sel.isCollapsed && m.contains(sel.anchorNode)) return;
  e.stopPropagation(); e.preventDefault();
  const chat = document.getElementById('ph-chat');
  if (chat && chat.classList.contains('open')) {
    chat.classList.remove('open');
    const t = document.getElementById('ai-text'); if (t) t.blur();
  }
  window.__showSession(m.dataset.sess);
}, true);

// MOUNTED AT LOAD, not on the first status frame: the pane fetches everything it shows itself, and
// waiting on /api/stream left it blank whenever that stream was slow to deliver after a launch or a
// reload. `render` stays only because core.js calls every card.
export function render() {}
function mount() {
  if (mounted) return;
  if (!document.getElementById('repospane')) return;  // absent on kiosk/mac/page → no-op
  mounted = true;
  bindList(document.getElementById('repospane'));
  const back = remembered();
  if (back) openSession(back).then((ok) => { if (!ok) { remember(null); load(); } }); else load();
  // Coming back to the app re-reads the list. An open session is re-read on its own (above);
  // re-reading the list over it would put the user back on the list after every app switch.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !cur) load();
  });
  // A pushed list (cards/sessions.js passes on its stream's `sessions` frames) repaints the list in
  // view, so a session started while the pane is open appears the moment the hub has it. With a session
  // open, its own stream (follow) carries the same frames.
  window.addEventListener('hub:sessions', (e) => {
    if (cur) return;
    adoptFrame(e.detail);
    paintList();
  });
  const pane = document.getElementById('repospane');
  // The hub lists the most recent parked sessions (routes/sessions.js PARKED); scrolling the list to its
  // end asks for the rest, once, and the list stays whole from then on.
  const scroller = pane && pane.closest('.pane');
  if (scroller) scroller.addEventListener('scroll', () => {
    const s = last && last.sessions;
    if (allParked || cur || !s || !(s.parked_total > (s.evicted || []).length)) return;
    if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 400) return;
    allParked = true; load();
  }, { passive: true });
  let paneSeen = true;
  if (pane && 'IntersectionObserver' in window) {
    new IntersectionObserver((es) => {
      readOpen();
      const seen = es[es.length - 1].intersectionRatio > 0.5;
      if (seen === paneSeen) return;
      paneSeen = seen;
      if (seen && !cur) load();
    }, { threshold: [0, 0.5, 1] }).observe(pane);
  }
}
mount();
