// Leaf module: what the page was doing when an error arrived: its state, and the last presses, views and requests
// before it. For some errors it is the only lead: the browser masks an error
// from a script it treats as foreign as "Script error.", with no file, line or stack, so the page's own state is the
// only lead. In WebKit that is another origin's script, a user script (WKUserScript, in any content world), or a
// native function passed straight to a timer; the page's own code and the app's evaluateJavaScript arrive whole.
// Tag, id and class only for the control last pressed and path only for frames: never text, a query or a token.
let tap = null, shownAt = 0;
const steps = [], STEPS = 40;
export function noteStep(what) { steps.push([Date.now(), String(what).slice(0, 80)]); if (steps.length > STEPS) steps.shift(); }

const label = (el) => {
  const t = el && el.closest ? el.closest('button,a,input,[id]') || el : el;
  if (!t || !t.tagName) return 'page';
  const cls = typeof t.className === 'string' ? t.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
  return t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + cls.map((c) => '.' + c).join('');
};
const framePath = (src) => { try { const u = new URL(src, location.href); return u.origin === location.origin ? u.pathname : u.origin; } catch (_) { return 'inline'; } };
const secs = (ms) => (ms / 1000).toFixed(1) + 's';

export function watchMoment() {
  shownAt = Date.now();
  document.addEventListener('visibilitychange', () => { noteStep(document.visibilityState); if (document.visibilityState === 'visible') shownAt = Date.now(); });
  addEventListener('hashchange', () => noteStep(`view ${location.hash.split('?')[0] || '-'}`));
  addEventListener('pointerdown', (e) => { tap = { el: label(e.target), at: Date.now() }; noteStep(`press ${tap.el}`); }, { capture: true, passive: true });
}

export function describeMoment(now = Date.now()) {
  const frames = [...document.querySelectorAll('iframe')].map((f) => (f.src ? framePath(f.src) : 'inline'));
  return [
    `${document.visibilityState}, shown ${secs(now - shownAt)} ago`,
    tap ? `last press ${tap.el} ${secs(now - tap.at)} ago` : 'no press yet',
    `view ${location.hash.split('?')[0] || '-'}`,
    `frames ${frames.join(' ') || 'none'}`,
    `before it: ${steps.map(([at, what]) => `${secs(now - at)} ${what}`).reverse().join(', ') || 'nothing'}`,
  ].join('; ').slice(0, 3000);
}
