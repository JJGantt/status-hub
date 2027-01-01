// The full-screen image viewer: a tap on an inline image (`data-img`, drawn by mdInline and sentImg in shared.js)
// opens it fitted to the screen. Two fingers ANYWHERE on the screen zoom it about the point between
// them, not only over the picture, because a wide strip leaves most of the screen black; one finger pans
// it once zoomed. A tap off the picture closes it, and so does the X in the top corner, which is the only
// way out when the picture fills the screen edge to edge. A tap ON the picture does nothing.
//
// The math is pure and exported for test/imgview.test.js. The picture is laid out fitted and centred,
// and the gesture only sets a transform on it: `translate(tx,ty) scale(s)` about its own centre, so a
// layout point q shows at c + t + s(q - c), c being the centre.

export const MIN_SCALE = 1;
export const MAX_SCALE = 10;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// A pinch: the transform at its start, where the fingers were then and where they are now. The content
// point that sat between the fingers at the start stays between them, wherever they move.
export function pinchTo(view, c, m0, d0, m, d) {
  const s = clamp(view.s * (d / d0), MIN_SCALE, MAX_SCALE);
  const k = s / view.s;
  return { s, tx: m.x - c.x - k * (m0.x - c.x - view.tx), ty: m.y - c.y - k * (m0.y - c.y - view.ty) };
}

// Never let the picture leave the screen: zoomed past the screen in one direction it may slide only
// until its edge meets the screen's edge, and smaller than the screen it stays centred. `w`/`h` is the
// picture's fitted size, `W`/`H` the screen's, with the picture centred on the screen.
export function bound(view, w, h, W, H) {
  const mx = Math.max(0, (view.s * w - W) / 2);
  const my = Math.max(0, (view.s * h - H) / 2);
  return { s: view.s, tx: clamp(view.tx, -mx, mx) || 0, ty: clamp(view.ty, -my, my) || 0 };
}

// Whether a point is off the picture as it is drawn now (its transformed rectangle).
export function offPicture(r, x, y) {
  return x < r.left || x > r.right || y < r.top || y > r.bottom;
}

// A finger that moves further than this is a drag, not a tap.
const TAP_SLOP = 10;

export function openImage(src) {
  const ov = document.createElement('div');
  ov.className = 'md-imgview';
  const img = document.createElement('img');
  img.src = src;
  img.alt = '';
  img.draggable = false;
  const x = document.createElement('button');
  x.className = 'md-imgx';
  x.type = 'button';
  x.setAttribute('aria-label', 'Close');
  x.textContent = '×';
  ov.append(img, x);

  let view = { s: 1, tx: 0, ty: 0 };
  const draw = () => { img.style.transform = `translate(${view.tx}px,${view.ty}px) scale(${view.s})`; };
  const centre = () => ({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
  const settle = () => { view = bound(view, img.offsetWidth, img.offsetHeight, window.innerWidth, window.innerHeight); draw(); };

  // Pointers down now, by id. A gesture starts again whenever the count changes, from the transform it
  // had reached, so lifting one finger of a pinch carries straight on as a pan.
  const pts = new Map();
  let start = null;
  let moved = false;                      // this touch sequence was a drag or a pinch: its click is not a tap
  const begin = () => {
    const p = [...pts.values()];
    if (p.length >= 2) {
      start = { view, m: mid(p[0], p[1]), d: dist(p[0], p[1]) || 1 };
    } else if (p.length === 1) {
      start = { view, p: { x: p[0].x, y: p[0].y } };
    } else start = null;
  };
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  ov.addEventListener('pointerdown', (e) => {
    if (e.target === x) return;
    if (!pts.size) moved = false;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY });
    try { ov.setPointerCapture(e.pointerId); } catch { /* a pointer already gone has nothing to capture */ }
    if (pts.size > 1) moved = true;
    begin();
  });
  ov.addEventListener('pointermove', (e) => {
    const q = pts.get(e.pointerId);
    if (!q || !start) return;
    q.x = e.clientX; q.y = e.clientY;
    if (Math.hypot(q.x - q.x0, q.y - q.y0) > TAP_SLOP) moved = true;
    const p = [...pts.values()];
    if (p.length >= 2) {
      view = pinchTo(start.view, centre(), start.m, start.d, mid(p[0], p[1]), dist(p[0], p[1]));
      draw();
    } else if (start.view.s > 1) {
      view = bound({ s: start.view.s, tx: start.view.tx + q.x - start.p.x, ty: start.view.ty + q.y - start.p.y },
        img.offsetWidth, img.offsetHeight, window.innerWidth, window.innerHeight);
      draw();
    }
  });
  const up = (e) => {
    if (!pts.delete(e.pointerId)) return;
    if (!pts.size) settle();
    begin();
  };
  ov.addEventListener('pointerup', up);
  ov.addEventListener('pointercancel', up);
  // A mouse or trackpad: the wheel zooms about the pointer (a trackpad pinch arrives as ctrl+wheel).
  ov.addEventListener('wheel', (e) => {
    e.preventDefault();
    const m = { x: e.clientX, y: e.clientY };
    view = pinchTo(view, centre(), m, 1, m, Math.exp(-e.deltaY / (e.ctrlKey ? 100 : 300)));
    settle();
  }, { passive: false });
  // iOS's own pinch on the page underneath, which a WKWebView can still start despite user-scalable=no.
  ov.addEventListener('gesturestart', (e) => e.preventDefault());

  // Closing is decided on CLICK rather than on pointerup: removing the overlay at pointerup would hand the
  // click that follows to whatever lies beneath it.
  const close = () => { ov.remove(); document.removeEventListener('keydown', key); };
  const key = (e) => { if (e.key === 'Escape') close(); };
  ov.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target === x) { close(); return; }
    if (moved) return;
    if (offPicture(img.getBoundingClientRect(), e.clientX, e.clientY)) close();
  });
  document.addEventListener('keydown', key);
  document.body.appendChild(ov);
  return ov;
}
