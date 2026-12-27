// Music pane — the HomePod queue on the phone (routes/music.js; data-layer README § Editing the queue): the
// song playing and everything still to come, each with three buttons. ▶ jumps there, dropping everything
// before it; ✕ takes it out of the queue, which counts as a skip (on the song playing it IS a skip); ♥
// favorites it, or takes the favorite off. Songs already played and songs removed are not drawn.
//
// Redrawn when the queue or the song playing changes: the hub sends a `music` event on the session stream
// the phone already holds (cards/sessions.js passes it on as `hub:music`), and on the way back to the app.
// No-ops where #musicpane is absent. Bare labels only.
import { esc, reportPageOccurrence } from '../shared.js';
// U+FE0E keeps iOS from drawing ▶ and ♥ as colour emoji.

let mounted = false;
let view = null;

function row(s, i) {
  return `<div class="mq-row mq-${s.state}${s.state === 'playing' && !view.open ? ' mq-held' : ''}" data-i="${i}">` +
    (s.state === 'playing' ? '<span class="mq-btn mq-now" aria-hidden="true">♪</span>'
      : '<button class="mq-btn" type="button" data-op="jump" aria-label="Play">▶\uFE0E</button>') +
    `<span class="mq-text"><span class="mq-name">${esc(s.name)}</span><span class="mq-artist">${esc(s.artist)}</span></span>` +
    `<button class="mq-btn mq-fav${s.favorite ? ' on' : ''}" type="button" data-op="favorite" aria-label="Favorite">${s.favorite ? '♥\uFE0E' : '♡'}</button>` +
    '<button class="mq-btn" type="button" data-op="remove" aria-label="Remove">✕</button>' +
  '</div>';
}

function paint() {
  const el = document.getElementById('musicpane');
  if (!el || !view) return;
  const top = el.scrollTop;
  el.innerHTML = view.songs.map((s, i) => (s.state === 'playing' || s.state === 'next' ? row(s, i) : '')).join('');
  el.scrollTop = top;
}

async function load() {
  if (!document.getElementById('musicpane')) return;
  try {
    const r = await fetch('/api/music/queue');
    if (!r.ok) return;
    view = await r.json();
  } catch (e) { reportPageOccurrence('music queue: the queue could not be read', e && e.message); return; }
  paint();
}

async function act(btn) {
  const rowEl = btn.closest('.mq-row');
  const i = +rowEl.dataset.i;
  const s = view && view.songs[i];
  if (!s || rowEl.classList.contains('mq-busy')) return;
  const op = btn.dataset.op;
  const body = { op, song: s.id, play: view.play, index: i };
  if (op === 'favorite') body.on = !s.favorite;
  rowEl.classList.add('mq-busy');
  // A removal shows at once; the queue's own change redraws the pane when it lands.
  if (op === 'remove' && s.state === 'next') rowEl.classList.add('mq-gone');
  // So does a heart: `load` below redraws it as the queue has it, which puts it back if the write was refused.
  if (op === 'favorite') { btn.classList.toggle('on', body.on); btn.textContent = body.on ? '♥\uFE0E' : '♡'; }
  let ok = false;
  try {
    const r = await fetch('/api/music/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    ok = r.ok && (await r.json()).ok;
  } catch (e) { reportPageOccurrence(`music queue: ${op} could not reach the hub`, e && e.message); }
  rowEl.classList.remove('mq-busy');
  if (!ok) {
    rowEl.classList.remove('mq-gone');
    rowEl.classList.add('mq-failed');
    setTimeout(() => rowEl.classList.remove('mq-failed'), 1500);
  }
  load();
}

export function render() {
  if (mounted) return;
  const el = document.getElementById('musicpane');
  if (!el) return;
  mounted = true;
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('button.mq-btn');
    if (btn) act(btn);
  });
  load();
  window.addEventListener('hub:music', load);
  window.addEventListener('focus', load);
}
