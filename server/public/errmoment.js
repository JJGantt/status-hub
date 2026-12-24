// Leaf module: what the page was doing when an error arrived that says nothing itself. The browser masks an error
// from a script it treats as foreign (another origin's, or one injected into the page) as "Script error.", with no
// file, line or stack, so the page's own state is the only lead. Tag, id and class only for the control last
// pressed and path only for frames: never text, a query or a token.
let tap = null, shownAt = 0;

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
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') shownAt = Date.now(); });
  addEventListener('pointerdown', (e) => { tap = { el: label(e.target), at: Date.now() }; }, { capture: true, passive: true });
}

export function describeMoment(now = Date.now()) {
  const frames = [...document.querySelectorAll('iframe')].map((f) => (f.src ? framePath(f.src) : 'inline'));
  return [
    `${document.visibilityState}, shown ${secs(now - shownAt)} ago`,
    tap ? `last press ${tap.el} ${secs(now - tap.at)} ago` : 'no press yet',
    `view ${location.hash.split('?')[0] || '-'}`,
    `frames ${frames.join(' ') || 'none'}`,
  ].join('; ').slice(0, 400);
}
