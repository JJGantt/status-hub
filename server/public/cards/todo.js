// Lists — the phone wall's fifth swipe pane. Voice/MCP writes these; this pane shows them and
// lets you check things off and add. Fetches its own data (NOT part of the status stream), and
// refreshes on mount, after any edit, on window focus, and on the page's list stream (`hub:lists`).
// No-ops where #todopane is absent (kiosk/mac/page).
//
// An edit shows at once and is written behind it: `going` and `adding` are laid over the hub's last answer
// until the write has landed, and a refused one takes its overlay off, which puts the row back.
//
// "Due" at the top is a VIEW, not a list: every dated item from every list, soonest first. There is no
// reminders table any more — a reminder is just an item with a due date (migration 00056) — so a dated
// Amazon item shows up both here and on Amazon, and clearing it in either place is the same row.
import { esc } from '../shared.js';

let mounted = false;
let last = null;           // the hub's last answer (/api/todos)
let loads = 0;             // counts load() calls, so only the newest one paints
const going = new Set();   // ids completed or deleted here, whose write has not answered
let adding = [];           // items typed here, whose write has not answered

// Local-naive due ('YYYY-MM-DD' or '...THH:MM') → compact '8/19' / '8/19 9a' label.
function fmtDue(due) {
  const m = String(due || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
  if (!m) return esc(String(due || ''));
  let s = `${+m[2]}/${+m[3]}`;
  if (m[4] != null) {
    let h = +m[4]; const mm = m[5]; const ap = h < 12 ? 'a' : 'p'; let h12 = h % 12; if (h12 === 0) h12 = 12;
    s += ` ${h12}${mm === '00' ? '' : ':' + mm}${ap}`;
  }
  return s;
}

// One row. No checkbox: finishing or deleting something takes a deliberate left-swipe, so it can't
// happen from a stray tap. The gesture is pure CSS — each row is its own tiny horizontal scroller
// with scroll-snap (see app.css), so the BROWSER owns the drag physics, momentum, rubber-banding and
// snapping. There is no pointer maths here, which is the whole point: hand-rolled swipe handling
// fights the browser and loses. The text stays put (the row is sticky) and the buttons slide in.
//
// ONE swipe reveals TWO buttons — ✓ done and ✕ delete — rather than a second gesture in the opposite
// direction. A right-swipe would have to start the scroller pre-scrolled, which means scripting a
// position on every render and losing the property that makes this reliable. Revealing a choice
// costs nothing and keeps the physics the browser's. ✓ sits nearer the text because it is the
// common case; ✕ is further out, which is the right amount of extra deliberateness for a delete.
function row(id, inner, body = '', expired = false, heat = 0) {
  // The body is rendered but collapsed. Only rows whose text says more than their title carry one —
  // expanding a row to reveal exactly what was already on it would be a dead gesture.
  const detail = body ? `<div class="body">${body}</div>` : '';
  // `heat` comes from the server (1-3, escalating with how long it has been overdue). It exists
  // because the health bar's gold band floors at zero: once it is pinned there, a second neglected
  // item cannot show on the bar at all, so the row is what carries the growing cost.
  const hot = heat > 1 ? ` heat${heat}` : '';   // 1 is the free grace window; 2+ is actually costing
  return `<li class="sw${expired ? ' exp' : ''}${hot}${body ? ' has-body' : ''}" data-id="${esc(id)}">` +
    `<div class="sc">` +
      `<div class="row">${inner}</div>` +
      `<button class="done" aria-label="done" tabindex="-1">\u2713</button>` +
      `<button class="del" aria-label="delete" tabindex="-1">\u00d7</button>` +
    `</div>${detail}</li>`;
}

// One item's inner markup. `title` is the short label when there is one; the due chip appears on any
// dated item regardless of list, and says which list when shown in the cross-list Due view.
function itemLabel(i) { return (i.title && i.title.trim()) || i.text; }

function itemInner(i, withList) {
  const label = itemLabel(i);
  const where = withList ? `<span class="where">${esc(i.list_name)}</span>` : '';
  const when = i.scheduled_at || i.due;
  const due = when ? `<span class="due">${esc(fmtDue(when))}</span>` : '';
  // One of a recurring set. Every occurrence is its own row, so this says "there are more of these",
  // not "this one will come back".
  const rep = i.series_id ? '<span class="rep">\u21bb</span>' : '';
  const imp = i.priority > 0 ? '<span class="imp">!</span>' : '';
  const n = (i.recordings || []).length;
  const rec = n ? `<span class="recs">\u266a${n > 1 ? n : ''}</span>` : '';
  return `${imp}<span class="txt">${esc(label)}</span>${where}${due}${rec}${rep}`;
}

// The expanded body, as markup: the full text when it says more than the label already does, and a
// player for each saved recording (data-layer 00186), streamed through the hub's signed-link route.
function bodyFor(i) {
  const full = String(i.text || '').trim();
  const text = full && full !== itemLabel(i) ? esc(full) : '';
  const recs = (i.recordings || []).map((r) =>
    `<audio class="rec" controls preload="none" src="/api/list-recordings/${esc(r.path)}"></audio>`).join('');
  return text + recs;
}

function html(d) {
  const list = d.due || [];
  const expired = list.filter((i) => i.expired).length;
  const due = list.map((i) => row(i.id, itemInner(i, true), bodyFor(i), i.expired, i.heat || 0)).join('');
  const count = expired ? `<span class="expcount">${expired} expired</span>` : '';
  let out = `<section><h3>Due ${count}</h3><ul>${due || '<li class="empty">Nothing due</li>'}</ul>` +
    `<div class="add"><input type="text" placeholder="New dated item" data-add="item" data-k="due" data-list="l_todo">` +
    `<input type="datetime-local" data-due="item" data-k="due-at" aria-label="when"></div></section>`;
  // Lists nest (`parent_id`): a list's sublists are drawn inside its section, after its own items. A
  // list whose parent is not in the payload is drawn at the top level rather than lost.
  const all = d.lists || [];
  const ids = new Set(all.map((l) => l.id));
  const kids = (pid) => all.filter((l) => (l.parent_id && ids.has(l.parent_id) ? l.parent_id : null) === pid);
  const section = (l, depth) => {
    const items = (l.items || []).map((i) => row(i.id, itemInner(i, false), bodyFor(i), i.expired)).join('');
    const mark = l.emoji ? `${esc(l.emoji)} ` : '';
    const subs = depth < 16 ? kids(l.id).map((k) => section(k, depth + 1)).join('') : '';
    const empty = items || subs ? '' : '<li class="empty">Empty</li>';
    return `<section><h3>${mark}${esc(l.name)}</h3><ul>${items}${empty}</ul>` +
      `<div class="add"><input type="text" placeholder="Add to ${esc(l.name)}" data-add="item" data-k="list:${esc(l.id)}" data-list="${esc(l.id)}"></div>` +
      (subs ? `<div class="sublists">${subs}</div>` : '') + `</section>`;
  };
  for (const l of kids(null)) out += section(l, 0);
  return `<div class="todo">${out}</div>`;
}

// Every row of the hub's last answer, once per place it is drawn.
const rowsOf = (d) => [...(d.due || []), ...(d.lists || []).flatMap((l) => l.items || [])];

function shown() {
  // The hub's own row for an item added here can arrive before its write answers; the overlay then gives way.
  const landed = (a) => rowsOf(last).some((i) => i.list_id === a.list_id && i.text === a.text && !a.before.has(i.id));
  const waiting = adding.filter((a) => !landed(a));
  const left = (items) => (items || []).filter((i) => !going.has(String(i.id)));
  return {
    due: [...left(last.due), ...waiting.filter((i) => i.due)],
    lists: (last.lists || []).map((l) => ({ ...l, items: [...left(l.items), ...waiting.filter((i) => i.list_id === l.id)] })),
  };
}

// What is typed in a composer, which one holds the keyboard, and which rows are expanded all survive a repaint.
function paint() {
  const el = document.getElementById('todopane');
  if (!el || !last) return;
  const typed = new Map([...el.querySelectorAll('input[data-k]')].filter((i) => i.value).map((i) => [i.dataset.k, i.value]));
  const box = el.contains(document.activeElement) ? document.activeElement : null, at = box && box.dataset.k;
  const caret = box && box.type === 'text' ? [box.selectionStart, box.selectionEnd] : null;
  const open = [...el.querySelectorAll('li.sw.open')].map((li) => li.dataset.id);
  el.innerHTML = html(shown());
  for (const i of el.querySelectorAll('input[data-k]')) {
    if (typed.has(i.dataset.k)) i.value = typed.get(i.dataset.k);
    if (at && i.dataset.k === at) { i.focus(); if (caret) i.setSelectionRange(...caret); }
  }
  for (const li of el.querySelectorAll('li.sw')) if (open.includes(li.dataset.id)) li.classList.add('open');
  wire(el);
}

async function load() {
  if (!document.getElementById('todopane')) return;
  const n = ++loads;
  let d;
  try { d = await (await fetch('/api/todos')).json(); } catch (_) { return; }
  if (n !== loads || !d || d.error) return;
  last = d;
  paint();
  // Also correct the badge whenever the pane is (re)loaded — covers a clear made elsewhere, e.g. by
  // voice, that this device never saw.
  fetch('/api/badge').then((r) => r.json()).then((b) => setNativeBadge(b.badge)).catch(() => {});
}

// Tell the native shell the icon badge count. Inside the iOS app this page IS where items get
// cleared, so nothing else knows it happened — and the server's badge-only push can't carry the news
// reliably (iOS throttles background pushes and drops them in practice). A direct message to the app
// updates the icon immediately. No-op in a plain browser.
function setNativeBadge(n) {
  if (!Number.isInteger(n)) return;
  try { window.webkit?.messageHandlers?.badge?.postMessage(n); } catch (_) {}
}

// The to-do widget draws this same list, and a widget only redraws when its timeline is rebuilt. An
// edit here is a deliberate act, so nudge it straight away — unlike core.js's macro nudge there's
// nothing to throttle, since this only fires on an actual tap. No-op in a plain browser.
function reloadNativeWidgets() {
  try { window.webkit?.messageHandlers?.reloadWidgets?.postMessage(1); } catch (_) {}
}

// True once the hub has written it. The page's fetch wrapper (shared.js) reports a failure.
async function post(path, body) {
  let ok = false;
  try { ok = (await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).ok; }
  catch (_) { /* no answer: not written */ }
  if (ok) reloadNativeWidgets();
  return ok;
}

async function finish(path, id) {
  if (going.has(id) || adding.some((i) => i.id === id)) return;
  going.add(id);
  paint();
  const ok = await post(path, { id });
  if (ok) for (const l of [last.due, ...(last.lists || []).map((x) => x.items)]) {
    const i = (l || []).findIndex((x) => String(x.id) === id);
    if (i >= 0) l.splice(i, 1);
  }
  going.delete(id);
  paint();
  load();
}

let added = 0;
async function add(item, k) {
  const list = ((last && last.lists) || []).find((l) => l.id === item.list_id);
  const mine = { ...item, id: 'adding-' + (++added), list_name: list ? list.name : '', before: new Set(last ? rowsOf(last).map((i) => i.id) : []) };
  adding.push(mine);
  paint();
  const ok = await post('/api/todos/add', item);
  if (ok) await load();
  adding = adding.filter((i) => i !== mine);
  paint();
  if (ok) return;
  // Refused: the words go back in the box they were typed in, unless something else is in it by now.
  const el = document.getElementById('todopane');
  const box = el && el.querySelector(`input[data-k="${CSS.escape(k)}"]`), when = el && el.querySelector('input[data-k="due-at"]');
  if (box && !box.value) { box.value = item.text; if (item.due && when) when.value = item.due; }
}

// Tapping elsewhere closes an open row. This is the ONLY scripted part of the gesture — the swipe
// itself is the browser's own scrolling.
function closeAll(el, except) {
  el.querySelectorAll('li.sw .sc').forEach((sc) => {
    if (sc !== except && sc.scrollLeft) sc.scrollTo({ left: 0, behavior: 'smooth' });
  });
}

function wire(el) {
  el.querySelectorAll('li.sw').forEach((li) => {
    const sc = li.querySelector('.sc');
    sc.addEventListener('pointerdown', () => closeAll(el, sc));   // only one open at a time
    // Tap opens the full text; the swipe reveals the buttons. Two different gestures, so revealing
    // detail can never be mistaken for finishing something. Guarded on the swipe having stayed put,
    // or the tap that ends a drag would also toggle the body.
    if (li.classList.contains('has-body')) {
      li.querySelector('.row').addEventListener('click', () => {
        if (sc.scrollLeft) return;
        li.classList.toggle('open');
      });
    }
    li.querySelector('.done').addEventListener('click', () =>
      finish('/api/todos/complete', li.dataset.id));
    li.querySelector('.del').addEventListener('click', () =>
      finish('/api/todos/clear', li.dataset.id));
  });
  el.querySelectorAll('input[data-add]').forEach((inp) => inp.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const text = inp.value.trim();
    if (!text) return;
    // The composer carries the list's ID, not its name — the server will not create a list, so this
    // has to be an id that already exists, and it came from the same payload that drew the section.
    const body = { text, list_id: inp.dataset.list };
    // The Due section's composer has a datetime beside it; every other section's doesn't. Same
    // endpoint either way — a due date is a field on the item, not a different kind of thing.
    const due = inp.parentElement.querySelector('input[data-due]');
    if (due && due.value) { body.due = due.value; due.value = ''; }
    inp.value = '';
    inp.blur();
    add(body, inp.dataset.k);
  }));
}

// Called by the native app when a widget row's › option is tapped (statushub://item/<id> →
// ItemLaunch). Brings that item into view and opens its full text — the widget only ever had room
// for the title, so "open it" has to mean "show me the rest".
window.__showItem = async (id) => {
  const el = document.getElementById('todopane');
  if (!el) return;
  render();
  await load();
  // Land on the pane that holds it before hunting for the row — scrollIntoView inside a pane that
  // isn't the visible one does nothing useful.
  try { window.__showPane && window.__showPane('todo'); } catch (_) {}
  const li = el.querySelector(`li.sw[data-id="${CSS.escape(String(id))}"]`);
  if (!li) return;
  li.classList.add('open', 'flash');
  li.scrollIntoView({ block: 'center', behavior: 'smooth' });
  setTimeout(() => li.classList.remove('flash'), 1600);
};

export function render() {
  if (mounted) return;                              // self-refreshing; not driven by the status stream
  if (!document.getElementById('todopane')) return; // absent on kiosk/mac/page → no-op
  mounted = true;
  load();
  window.addEventListener('focus', load);
  const el = document.getElementById('todopane');
  el.addEventListener('pointerdown', (e) => { if (!e.target.closest('li.sw')) closeAll(el); });
  // A change made anywhere else. Not while a recording is playing here or a row is swiped open: a repaint would
  // stop the one and close the other, and the next change, edit or focus brings the list current.
  document.addEventListener('hub:lists', () => {
    if ([...el.querySelectorAll('audio')].some((a) => !a.paused) || [...el.querySelectorAll('.sc')].some((s) => s.scrollLeft)) return;
    load();
  });
}
