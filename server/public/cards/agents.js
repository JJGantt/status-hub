// THE AGENTS OF THE OPEN SESSION, as rows of its conversation (cards/repos.js mounts this; docs/SESSIONS.md § Agents).
//
// A running agent is pinned under the conversation, whether or not the session's own turn is still going, with the
// last thing it did. A finished one is a quiet row at the place it was started. A tap on either opens it IN PLACE: a
// box of its own height that scrolls by the thread rules, follows the agent live, and reads further back as it is
// scrolled up. An agent's own agents are rows in its box by the same rules.
//
// Its row is keyed html that never changes, with the parts written into it afterwards, so a repaint of the
// conversation leaves an open box and its scroll alone.
import { esc, md, threadScroll, syncKeyed, toolParts } from '../shared.js';

const heard = new Map();       // agent id -> { row, at }: the newest frame, so a fetch it overtook cannot undo it
const HEARD_MAX = 200;
export function hear(a) {
  heard.delete(a.agent.id);
  heard.set(a.agent.id, { row: a.agent, conv: a.conversation, at: performance.now() });
  if (heard.size > HEARD_MAX) heard.delete(heard.keys().next().value);
}

function span(a) {
  const from = Date.parse(a.started || ''), to = a.state === 'running' ? Date.now() : Date.parse(a.ended || '');
  if (!Number.isFinite(from) || !Number.isFinite(to)) return '';
  const m = Math.max(1, Math.round((to - from) / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

function lineOf(last) {
  if (!last) return '';
  if (last.kind !== 'tool') return last.text;
  const { head, args } = toolParts(last.text);
  // What the call is for, when it says; else what it was given.
  return head.includes(' · ') ? head : `${head} ${args || ''}`.trim();
}

/** `repaint` redraws the whole conversation; `scroll()` is its threadScroll. */
export function agentRows(conv, { repaint, scroll }) {
  const held = new Map();      // agent id -> { row, open, pinned, node, events, last, epoch, more, ... }

  /** The hub's list of them, from an answer asked for at `since`. */
  function take(list, since) {
    for (const row of list || []) put(row);
    for (const h of heard.values()) if (h.conv === conv && h.at >= since) put(h.row);
  }
  function put(row) {
    const a = held.get(row.id);
    if (a) a.row = { ...row, seq: row.seq == null ? a.row.seq : row.seq, last: row.last || a.row.last };
    else held.set(row.id, { row, open: false, pinned: false, node: null, events: [], last: 0, epoch: null, more: false, busy: false, again: false, failed: false, scroll: null });
  }

  /** One `agent` frame. */
  function frame(f) {
    const was = held.get(f.agent.id), state = was && was.row.state;
    put(f.agent);
    const a = held.get(f.agent.id);
    if (a.open) load(a);
    // Its own line and clock are all a step changes; a start or an end moves rows.
    if (was && state === a.row.state && a.node) fill(a); else repaint();
  }

  const running = (a) => a.row.state === 'running';
  // An agent belongs to the box of the agent that started it, or to the conversation when that one is not running.
  const under = (a) => { const p = a.row.parent && held.get(a.row.parent); return p && (running(p) || !running(a)) ? p.row.id : null; };
  const item = (a) => ({ key: 'a' + a.row.id, html: `<div class="sv-ag" data-agent="${esc(a.row.id)}"></div>` });

  /**
   * Puts the rows of `parent` (null: the conversation) among `items`: `place(callId)` answers where the call that
   * started one is drawn, as an index, or -1. An open one stays where it was opened until it is closed.
   */
  function weave(items, parent) {
    const foot = [], swap = new Map();
    const at = new Map(items.map((it, i) => [it.call, i]).filter(([c]) => c));
    for (const a of held.values()) {
      if (under(a) !== parent) continue;
      const i = a.row.call && at.has(a.row.call) ? at.get(a.row.call) : -1;
      if (!a.open) a.pinned = running(a);
      if (a.pinned) { foot.push(item(a)); if (i >= 0) swap.set(i, null); }
      else if (i >= 0) swap.set(i, item(a));
    }
    return { items: items.flatMap((it, i) => (!swap.has(i) ? [it] : swap.get(i) ? [swap.get(i)] : [])), foot };
  }

  /** After the rows are in `el`: each one's parts. */
  function dress(el) {
    for (const n of el.children) {
      const a = n.dataset.agent && held.get(n.dataset.agent);
      if (a) { a.node = n; fill(a); }
    }
  }

  function fill(a) {
    const n = a.node;
    if (!n.firstElementChild) {
      n.innerHTML = '<button type="button" class="sv-ag-h"><span class="sv-ag-top"><span class="sv-ag-c"></span><span class="sv-ag-n"></span><span class="sv-ag-t"></span></span>' +
        '<span class="sv-ag-l"></span></button>';
      a.scroll = null;
    }
    n.classList.toggle('live', running(a));
    n.classList.toggle('pinned', a.pinned);
    const put = (sel, t) => { const e = n.querySelector(sel); if (e.textContent !== t) e.textContent = t; };
    put('.sv-ag-c', a.open ? '▾' : '▸');
    put('.sv-ag-n', a.row.label);
    put('.sv-ag-t', (a.row.state === 'stopped' ? 'stopped · ' : '') + span(a.row));
    put('.sv-ag-l', running(a) && !a.open ? lineOf(a.row.last) : '');
    n.firstElementChild.setAttribute('aria-expanded', String(a.open));
    if (a.open && !a.scroll) {
      const box = document.createElement('div');
      box.className = 'sv-ag-b';
      n.append(box);
      a.scroll = threadScroll(box, { lands: (x) => !x.matches('.sv-working, .sv-ag.pinned') });
      box.addEventListener('scroll', () => { if (box.scrollTop < 80) back(a); }, { passive: true });
    } else if (!a.open && a.scroll) {
      while (n.children.length > 1) n.lastElementChild.remove();
      a.scroll = null;
    }
    if (a.open) body(a);
  }

  function body(a) {
    const box = a.node.querySelector(':scope > .sv-ag-b');
    const { items, foot } = weave(a.events.map((e) => ({ key: 'e' + e.seq, call: e.kind === 'tool' ? e.id : null, html:
      e.kind === 'prompt' ? `<div class="sv-ag-task">${md(e.text)}</div>`
      : e.kind === 'reply' ? `<div class="sv-turn"><div class="sv-reply">${md(e.text)}</div></div>`
      : e.kind === 'text' ? `<div class="sv-thought">${md(e.text)}</div>`
      : `<div class="sv-tool">${esc(e.text)}</div>` })), a.row.id);
    if (a.failed) items.push({ key: 'retry', html: '<div class="sv-working"><button type="button" class="sv-ag-retry">Retry</button></div>' });
    else if (running(a) || a.busy && !a.events.length) items.push({ key: 'working', html: '<div class="sv-working"><span class="ai-caret">▍</span></div>' });
    a.scroll.change(() => { syncKeyed(box, [...items, ...foot]); dress(box); }, { stay: true });
  }

  async function read(a, q) {
    const r = await fetch(`/api/agents/${encodeURIComponent(a.row.id)}/events${q}`);
    if (!r.ok) throw new Error('answered ' + r.status);
    return r.json();
  }
  function absorb(a, events) {
    const by = new Map(a.events.map((e) => [e.seq, e]));
    for (const e of events) by.set(e.seq, e);
    a.events = [...by.values()].sort((x, y) => x.seq - y.seq);
    a.last = a.events.length ? a.events[a.events.length - 1].seq : 0;
  }
  // What it holds, brought up to the hub's. One read at a time: steps landing during it are asked for after it.
  async function load(a) {
    if (a.busy) { a.again = true; return; }
    a.busy = true;
    try {
      do {
        a.again = false;
        let d = await read(a, a.last ? `?since=${a.last}` : '');
        if (a.last && a.epoch !== d.epoch) { a.events = []; a.last = 0; d = await read(a, ''); }
        if (d.more != null) a.more = d.more;
        a.epoch = d.epoch;
        absorb(a, d.events);
        a.failed = false;
      } while (a.again && a.open);
    } catch (e) { a.failed = true; console.error('sessions: reading an agent failed', e); }
    a.busy = false;
    if (a.open && a.node) fill(a);
  }
  async function back(a) {
    if (!a.more || a.backing || !a.events.length) return;
    a.backing = true;
    try {
      const d = await read(a, `?before=${a.events[0].seq}`);
      a.more = d.more;
      absorb(a, d.events);
      if (a.open && a.node) fill(a);
    } catch (e) { console.error('sessions: reading earlier steps of an agent failed', e); }
    a.backing = false;
  }

  function toggle(id) {
    const a = held.get(id);
    if (!a) return;
    a.open = !a.open;
    // Told before it is drawn, so its first frame shows it is being read.
    if (a.open) load(a);
    repaint();
    if (a.open && a.node) {
      const outer = a.node.parentElement.closest('.sv-ag');
      (outer ? held.get(outer.dataset.agent).scroll : scroll()).show(a.node);
    }
  }
  /** A tap inside the conversation; true when it was an agent's. */
  function tap(e) {
    const row = e.target.closest('.sv-ag');
    if (!row) return false;
    if (e.target.closest('.sv-ag-h')) toggle(row.dataset.agent);
    else if (e.target.closest('.sv-ag-retry')) { const a = held.get(row.dataset.agent); a.failed = false; load(a); fill(a); }
    return true;
  }

  // The minutes of a running one, once a minute. The view's own life ends it.
  const clock = setInterval(() => { for (const a of held.values()) if (running(a) && a.node && a.node.isConnected) fill(a); }, 60000);

  return {
    take, frame, tap,
    weave: (items) => weave(items, null), dress,
    /** Of the machine's own list of what runs in the background, the ones that have no row here. */
    unlisted(labels) {
      const mine = [...held.values()].filter(running).map((a) => a.row.label);
      return (labels || []).filter((l) => { const i = mine.indexOf(l); if (i >= 0) mine.splice(i, 1); return i < 0; });
    },
    /** What the open ones missed while the page was not listening. */
    refresh() { for (const a of held.values()) if (a.open) load(a); },
    close() { clearInterval(clock); },
  };
}
