// The standalone alarm page (`/alarm`), for a spare device left open beside the bed: a large clock, the next
// alarm and a countdown to it. The alarm itself, its sound, its overlay and its STOP and SNOOZE are
// alarmclock.js, the same as every other page's. That module reads the feed when `hub:stream` or `hub:lists`
// says something changed; core.js and the cards send those elsewhere, and this page sends them itself.
import { liveStream } from './shared.js';
import { testTone } from './alarmclock.js';

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (d) => `${((d.getHours() + 11) % 12) + 1}:${pad(d.getMinutes())}`;
let next = null;

function paint() {
  $('clock').textContent = hhmm(new Date());
  const on = window.__alarmAudio() === 'running';
  $('state').textContent = on ? 'SOUND READY' : 'SOUND OFF';
  $('state').classList.toggle('on', on);
  if (!next) { $('next').textContent = '—'; $('count').textContent = ''; return; }
  const b = document.createElement('b');
  b.textContent = hhmm(new Date(next.at));
  $('next').replaceChildren(b, ` ${next.title || ''}`);
  const s = Math.max(0, Math.round((next.at - Date.now()) / 1000));
  $('count').textContent = `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

document.addEventListener('hub:nextalarm', (e) => { next = e.detail; paint(); });
$('test').addEventListener('click', () => { testTone(); paint(); });
liveStream('/api/stream', { message: () => document.dispatchEvent(new Event('hub:stream')) });
liveStream('/api/list-stream', { lists: (e) => {
  let d = null;
  try { d = JSON.parse(e.data); } catch (_) {}
  document.dispatchEvent(new CustomEvent('hub:lists', { detail: d }));
} });
setInterval(paint, 1000);
paint();
