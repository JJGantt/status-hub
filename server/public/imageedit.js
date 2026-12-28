// The /image-edit page (docs/IMAGE-EDIT.md). The photo never leaves the page: it is held here at its full size, the
// box he drags (or the piece he draws round with the lasso) is cut out of it and sent, with any reference photos, and
// what comes back is put in its place (patch.js, in a worker).
// Every pixel outside the box is the one the photo had, and Save writes a PNG, which keeps them.
import { holdReload, reportPageError } from './shared.js';
import { sendPlan } from './patch.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage'), photo = $('photo'), before = photo.querySelector('img'), edits = $('edits');
// The photo as it stands, at full size. It is never on screen: a picture that big is scaled again for every frame drawn
// over it. What shows is a copy of the photo FAR pixels long, or once zoomed in past that the photo itself, with each
// edit laid on it.
const canvas = $('full'), far = $('far'), dim = $('dim');
const FAR = 2048;
const selEl = $('sel'), loop = $('loop'), lassoB = $('lasso'), refsEl = $('refs'), words = $('words'), go = $('go'), errEl = $('err');

const MIN_SEL = 32;                     // photo pixels
const UNDO_BYTES = 200 * 1024 * 1024;   // what the undo steps may hold before the oldest goes
const MAX_REFS = 4;                     // what the hub takes (routes/imageedit.js)
const SAFE_AREA = 16777216;             // the largest canvas every iPhone gives

let W = 0, H = 0, ctx = null, name = 'photo', space = 'srgb';
let view = { s: 1, x: 0, y: 0 };        // photo pixels → stage pixels
let sel = null;                         // { x, y, w, h } in photo pixels, and for a lasso its line, `path`: [{ x, y }]
let lasso = false;                      // what a finger draws: a box, or a line round something
let refs = [];                          // { n, el, ready }: reference photo n, as the edit's words name it
let job = null;                         // the edit under way
let undo = [];                          // { x, y, data, el }: what each edit replaced, and its layer
let opening = 0, version = 0;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---- drawing the state ------------------------------------------------------------------------------------
function show() {
  photo.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s})`;
  photo.classList.toggle('near', view.s * devicePixelRatio > far.width / W);
  const line = sel && sel.path;
  selEl.hidden = dim.hidden = !sel || !!line;
  loop.toggleAttribute('hidden', !line);
  if (line) {
    const d = `M${line.map((p) => `${(view.x + p.x * view.s).toFixed(1)} ${(view.y + p.y * view.s).toFixed(1)}`).join('L')}Z`;
    loop.children[0].setAttribute('d', `M-9 -9H9999V9999H-9Z${d}`);
    loop.children[1].setAttribute('d', d);
  } else if (sel) {
    const px = (n) => `${Math.max(0, n)}px`, l = view.x + sel.x * view.s, t = view.y + sel.y * view.s, r = l + sel.w * view.s, b = t + sel.h * view.s;
    [[0, 0, '100%', px(t)], [0, px(b), '100%', '100%'], [0, px(t), px(l), px(b - Math.max(0, t))], [px(r), px(t), '100%', px(b - Math.max(0, t))]]
      .forEach(([left, top, width, height], i) => Object.assign(dim.children[i].style, { left, top, width, height }));
  }
  if (sel && !line) Object.assign(selEl.style, { left: `${view.x + sel.x * view.s}px`, top: `${view.y + sel.y * view.s}px`, width: `${sel.w * view.s}px`, height: `${sel.h * view.s}px` });
  stage.classList.toggle('busy', !!job);
  lassoB.setAttribute('aria-pressed', String(lasso));
  lassoB.disabled = !!job;
  $('refb').hidden = refs.length >= MAX_REFS;
  refsEl.hidden = !refs.length;
  $('undo').disabled = !undo.length || !!job;
  $('before').disabled = !undo.length;
  $('save').disabled = !undo.length || !!job;
  if (!job) { go.textContent = 'Apply'; go.disabled = !(ctx && sel && words.value.trim()); }
}
function say(text) { errEl.textContent = text || ''; errEl.hidden = !text; }

function fit() {
  const r = stage.getBoundingClientRect();
  if (!W || !r.width) return;
  const s = Math.min(r.width / W, r.height / H);
  view = { s, x: (r.width - W * s) / 2, y: (r.height - H * s) / 2 };
}
const fitScale = () => { const r = stage.getBoundingClientRect(); return Math.min(r.width / W, r.height / H); };
function hold(v) {                      // the photo stays on the stage, centred across when it is narrower
  const r = stage.getBoundingClientRect(), s = clamp(v.s, fitScale(), Math.max(8, fitScale() * 8));
  const side = (p, size, room) => (size <= room ? (room - size) / 2 : clamp(p, room - size, 0));
  return { s, x: side(v.x, W * s, r.width), y: side(v.y, H * s, r.height) };
}

// The keyboard covers the page rather than resizing it, so the page is as tall as what is left.
const vv = window.visualViewport;
function room() {
  document.body.style.height = `${vv ? vv.height : innerHeight}px`;
  document.body.style.top = `${vv ? vv.offsetTop : 0}px`;
}
if (vv) { vv.addEventListener('resize', room); vv.addEventListener('scroll', room); }
room();
new ResizeObserver(() => { if (W) { if (view.s <= fitScale() * 1.001 || !sel) fit(); else view = hold(view); show(); } }).observe(stage);

// ---- the photo --------------------------------------------------------------------------------------------
// The canvas keeps the photo's own colour space, so nothing is converted and nothing outside an edit moves.
async function isP3(file) {
  const head = new Uint8Array(await file.slice(0, 262144).arrayBuffer());
  let s = '';
  for (let i = 0; i < head.length; i += 8192) s += String.fromCharCode(...head.subarray(i, i + 8192));
  return s.replace(/\0/g, '').includes('Display P3');
}
function makeCanvas(w, h) {
  canvas.width = w; canvas.height = h;
  const c = canvas.getContext('2d', { colorSpace: space, willReadFrequently: false });
  if (!c) return null;
  // Past its limit iOS hands back a canvas that draws nothing.
  c.fillRect(w - 1, h - 1, 1, 1);
  const ok = c.getImageData(w - 1, h - 1, 1, 1).data[3] === 255;
  c.clearRect(0, 0, w, h);
  c.imageSmoothingQuality = 'high';
  return ok ? c : null;
}
async function openPhoto(file) {
  if (!file) return;
  const mine = ++opening;
  stop();
  say('');
  $('pick').innerHTML = '<span class="spin"></span>';
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const p3 = await isP3(file);
    if (mine !== opening) return;
    space = p3 ? 'display-p3' : 'srgb';
    let w = img.naturalWidth, h = img.naturalHeight;
    ctx = makeCanvas(w, h);
    if (!ctx) {
      const k = Math.sqrt(SAFE_AREA / (w * h));
      w = Math.floor(w * k); h = Math.floor(h * k);
      ctx = makeCanvas(w, h);
      if (!ctx) throw new Error(`no canvas at ${w}x${h}`);
    }
    ctx.drawImage(img, 0, 0, w, h);
    const k = Math.min(1, FAR / Math.max(w, h)), size = { resizeWidth: Math.round(w * k), resizeHeight: Math.round(h * k), resizeQuality: 'high' };
    const [small, copy] = await Promise.all([createImageBitmap(canvas, size), createImageBitmap(canvas)]);
    far.width = small.width; far.height = small.height;
    far.getContext('2d', { colorSpace: space }).drawImage(small, 0, 0);
    small.close();
    await work('open', { photo: copy, colorSpace: space }, [copy]);
    if (mine !== opening) return;
    // The photo is only in this page, so a reload for a new deploy waits for as long as one is open.
    if (before.src) URL.revokeObjectURL(before.src); else holdReload(true);
    before.src = url;
    W = w; H = h; name = (file.name || 'photo').replace(/\.[^.]*$/, '');
    sel = null; undo = []; edits.replaceChildren(); version++; saved = null;
    photo.style.width = `${W}px`; photo.style.height = `${H}px`;
    photo.hidden = false; $('pick').hidden = true;
    stage.classList.remove('done');
    fit(); show();
  } catch (e) {
    if (mine !== opening) return;
    say('Can’t open');
    reportPageError(`image-edit: a photo would not open: ${e && e.message || e}`, e && e.stack, location.pathname, `${file.type} ${file.size}`);
  } finally {
    if (mine === opening) $('pick').textContent = 'Photo';
  }
}
$('file').addEventListener('change', (e) => { openPhoto(e.target.files[0]); e.target.value = ''; });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); openPhoto([...e.dataTransfer.files].find((f) => f.type.startsWith('image/'))); });
addEventListener('paste', (e) => { const f = [...e.clipboardData.files].find((x) => x.type.startsWith('image/')); if (f) { e.preventDefault(); openPhoto(f); } });

// ---- the box: one finger draws, moves or sizes it; two zoom the photo ---------------------------------------
const touches = new Map();
let drag = null, pinch = null;
const at = (e) => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
const toPhoto = (p) => ({ x: clamp((p.x - view.x) / view.s, 0, W), y: clamp((p.y - view.y) / view.s, 0, H) });
const spread = () => { const [a, b] = [...touches.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };

/** Whether q (photo pixels) is inside the drawn line. */
function within(path, q) {
  let is = false;
  for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
    const a = path[i], b = path[j];
    if ((a.y > q.y) !== (b.y > q.y) && q.x < (b.x - a.x) * (q.y - a.y) / (b.y - a.y) + a.x) is = !is;
  }
  return is;
}
function around(path) {                 // the box a line needs, in whole pixels
  let l = W, t = H, r = 0, b = 0;
  for (const p of path) { l = Math.min(l, p.x); t = Math.min(t, p.y); r = Math.max(r, p.x); b = Math.max(b, p.y); }
  l = Math.floor(l); t = Math.floor(t);
  return { x: l, y: t, w: Math.ceil(r) - l, h: Math.ceil(b) - t, path };
}

function grab(p) {
  if (lasso) {
    const q = toPhoto(p);
    return sel && sel.path && !stage.classList.contains('done') && within(sel.path, q) ? { x: 0, y: 0, sel: { ...sel }, from: q } : { fresh: true, from: q };
  }
  if (sel && !stage.classList.contains('done')) {
    const l = view.x + sel.x * view.s, t = view.y + sel.y * view.s, r = l + sel.w * view.s, b = t + sel.h * view.s;
    const near = Math.min(26, Math.max(12, Math.min(r - l, b - t) / 3));   // a small box can still be moved
    const inX = p.x > l - 26 && p.x < r + 26, inY = p.y > t - 26 && p.y < b + 26;
    const side = (v, lo, hi) => (v < lo + near ? -1 : v > hi - near ? 1 : 0);
    if (inX && inY) return { x: side(p.x, l, r), y: side(p.y, t, b), sel: { ...sel }, from: toPhoto(p) };
  }
  return { fresh: true, from: toPhoto(p) };
}
function dragTo(p) {
  const q = toPhoto(p), f = drag.from;
  if (drag.fresh) {
    if (!drag.going && Math.hypot(q.x - f.x, q.y - f.y) * view.s < 8) return;
    drag.going = true;
    stage.classList.remove('done');
    if (lasso) {
      const path = drag.path || (drag.path = [f]), last = path[path.length - 1];
      if (path.length > 1 && Math.hypot(q.x - last.x, q.y - last.y) * view.s < 3) return;
      path.push(q);
      sel = around(path);
    } else sel = { x: Math.min(f.x, q.x), y: Math.min(f.y, q.y), w: Math.abs(q.x - f.x), h: Math.abs(q.y - f.y) };
  } else {
    const o = drag.sel, dx = q.x - f.x, dy = q.y - f.y;
    if (!drag.x && !drag.y) {
      sel = { ...o, x: clamp(o.x + dx, 0, W - o.w), y: clamp(o.y + dy, 0, H - o.h) };
      if (o.path) { const mx = Math.round(sel.x - o.x), my = Math.round(sel.y - o.y); sel = { ...o, x: o.x + mx, y: o.y + my, path: o.path.map((p) => ({ x: p.x + mx, y: p.y + my })) }; }
    }
    else {
      let l = o.x, t = o.y, r = o.x + o.w, b = o.y + o.h;
      if (drag.x < 0) l = clamp(l + dx, 0, r - MIN_SEL); if (drag.x > 0) r = clamp(r + dx, l + MIN_SEL, W);
      if (drag.y < 0) t = clamp(t + dy, 0, b - MIN_SEL); if (drag.y > 0) b = clamp(b + dy, t + MIN_SEL, H);
      sel = { x: l, y: t, w: r - l, h: b - t };
    }
  }
  show();
}
function settle() {                     // whole pixels, and never too small to send
  if (!sel) return;
  if (sel.path) { if (sel.path.length < 3 || sel.w < MIN_SEL || sel.h < MIN_SEL) sel = null; return; }
  const w = Math.min(W, Math.max(MIN_SEL, Math.round(sel.w))), h = Math.min(H, Math.max(MIN_SEL, Math.round(sel.h)));
  sel = { x: clamp(Math.round(sel.x), 0, W - w), y: clamp(Math.round(sel.y), 0, H - h), w, h };
}
stage.addEventListener('pointerdown', (e) => {
  if (!ctx || e.target.closest('#pick')) return;
  words.blur();
  touches.set(e.pointerId, at(e));
  try { stage.setPointerCapture(e.pointerId); } catch (_) { /* a pointer already gone */ }
  if (touches.size === 1 && !job) drag = grab(at(e));
  if (touches.size === 2) { if (drag && drag.going) { sel = null; } drag = null; pinch = { ...spread(), view: { ...view } }; show(); }
});
stage.addEventListener('pointermove', (e) => {
  if (!touches.has(e.pointerId)) return;
  touches.set(e.pointerId, at(e));
  if (pinch && touches.size >= 2) {
    const n = spread(), s = clamp(pinch.view.s * n.d / pinch.d, fitScale(), Math.max(8, fitScale() * 8)), k = s / pinch.view.s;
    view = hold({ s, x: n.x - (pinch.x - pinch.view.x) * k, y: n.y - (pinch.y - pinch.view.y) * k });
    show();
  } else if (drag) dragTo(at(e));
});
function lift(e) {
  if (!touches.delete(e.pointerId)) return;
  if (touches.size < 2) pinch = null;
  if (drag) { drag = null; settle(); show(); }
}
stage.addEventListener('pointerup', lift);
stage.addEventListener('pointercancel', lift);
stage.addEventListener('wheel', (e) => {
  if (!ctx) return;
  e.preventDefault();
  const p = at(e);
  if (e.ctrlKey || e.metaKey) {
    const s = clamp(view.s * Math.exp(-e.deltaY * 0.01), fitScale(), Math.max(8, fitScale() * 8)), k = s / view.s;
    view = hold({ s, x: p.x - (p.x - view.x) * k, y: p.y - (p.y - view.y) * k });
  } else view = hold({ ...view, x: view.x - e.deltaX, y: view.y - e.deltaY });
  show();
}, { passive: false });

lassoB.addEventListener('click', () => { lasso = !lasso; sel = null; stage.classList.remove('done'); show(); });

// ---- reference photos: numbered, so the words can say “reference image 1”. A number stays with its photo. --------
function addRef(file) {
  const n = [1, 2, 3, 4].find((k) => !refs.some((r) => r.n === k));
  if (!n || refs.length >= MAX_REFS) return;
  const el = document.createElement('div');
  el.className = 'ref';
  el.innerHTML = `<span class="spin"></span><b>${n}</b><button type="button" aria-label="Remove ${n}">×</button>`;
  const ref = { n, el };
  const drop = () => { refs = refs.filter((r) => r !== ref); el.remove(); show(); };
  el.querySelector('button').addEventListener('click', drop);
  ref.ready = work('ref', { file }).then(({ image, thumb }) => {
    const img = new Image();
    img.alt = '';
    img.src = `data:image/jpeg;base64,${thumb}`;
    el.querySelector('.spin').replaceWith(img);
    return image;
  }, (e) => {
    drop();
    say('Can’t open');
    reportPageError(`image-edit: a reference photo would not open: ${e.message}`, e.stack, location.pathname, `${file.type} ${file.size}`);
    return null;
  });
  refs.push(ref);
  refs.sort((a, b) => a.n - b.n);
  refsEl.replaceChildren(...refs.map((r) => r.el));
  show();
}
$('reffile').addEventListener('change', (e) => { [...e.target.files].forEach(addRef); e.target.value = ''; });

// ---- an edit ---------------------------------------------------------------------------------------------
const surface = (w, h, cs) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { colorSpace: cs });
  return [c, x];
};
const painted = () => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok)));
let worker = null, asked = 0;
const answers = new Map();
function work(op, msg = {}, transfer = []) {
  if (!worker) {
    worker = new Worker('dist/patchworker.js', { type: 'module' });
    worker.onmessage = (e) => { const a = answers.get(e.data.n); answers.delete(e.data.n); if (a) (e.data.error ? a.no(new Error(e.data.error)) : a.ok(e.data)); };
    worker.onerror = (e) => { for (const a of answers.values()) a.no(new Error(e.message || 'the worker did not start')); answers.clear(); };
  }
  const n = ++asked;
  return new Promise((ok, no) => { answers.set(n, { ok, no }); worker.postMessage({ ...msg, op, n }, transfer); });
}

/** Pixels into the photo: the page's full-size canvas and the worker's copy. */
function put(img, x, y) {
  ctx.putImageData(img, x, y);
  const data = img.data.slice().buffer;
  work('put', { data, x, y, w: img.width, h: img.height }, [data]).catch((e) => { say(LABEL.failed); reportPageError(`image-edit: the copy to save is behind: ${e.message}`, e.stack); });
}

const LABEL = { refused: 'Refused', offline: 'Mac offline', failed: 'Failed' };
const STAGE = { input: 'Request', output: 'Result' };   // what the safety system blocked: what was sent, or the picture drawn
function label(v) {
  if (v.code !== 'limit') return [LABEL[v.code] || LABEL.failed, STAGE[v.stage], (v.categories || []).join(', ').replace(/[_/-]/g, ' '), v.said].filter(Boolean).join(' · ');
  const t = v.resets_at && new Date(v.resets_at), today = t && t.toDateString() === new Date().toDateString();
  return ['Image limit', t && t.toLocaleString([], { ...(today ? {} : { weekday: 'short' }), hour: 'numeric', minute: '2-digit' }), v.said].filter(Boolean).join(' · ');
}

/** Resolves with how the edit ended. The browser reconnects a stream the phone cut, and the hub answers it again. */
function ended(id, mine) {
  return new Promise((ok, no) => {
    const es = mine.stream = new EventSource(`/api/image-edit/${id}/events`);
    es.addEventListener('done', (e) => { es.close(); ok(JSON.parse(e.data)); });
    es.onerror = () => {                // CLOSED: the hub answered with an error, which it does not retry by itself
      if (es.readyState !== EventSource.CLOSED || job !== mine) return;
      if (++mine.tries > 5) return no(new Error('the hub would not say how the edit ended'));
      mine.timer = setTimeout(() => ended(id, mine).then(ok, no), 2000);
    };
  });
}

// A request that failed is reported where every request is (shared.js, or the hub for its own 5xx), so not again here.
async function ask(url, init) {
  const handled = (m) => Object.assign(new Error(m), { handled: true });
  let res;
  try { res = await fetch(url, init); } catch (e) { throw handled(e.message); }
  if (!res.ok) throw handled(`${url} answered ${res.status}`);
  return res;
}

async function apply() {
  if (job || !ctx || !sel || !words.value.trim()) return;
  const { path, ...r } = sel, mine = job = { start: Date.now(), tries: 0 }, using = refs.slice();
  say('');
  stage.classList.remove('done');
  words.blur();
  const tick = () => { go.innerHTML = `<span class="spin"></span>${Math.floor((Date.now() - mine.start) / 1000)}`; };
  go.disabled = false; go.setAttribute('aria-label', 'Stop'); tick();
  mine.clock = setInterval(tick, 1000);
  show();
  const gone = () => job !== mine;
  try {
    await painted();                    // the spinner is on screen before the cutting starts
    const plan = sendPlan(r.w, r.h), { image } = await work('cut', { r, plan, path });
    const seen = (await Promise.all(using.map(async (f) => ({ n: f.n, image: await f.ready })))).filter((f) => f.image);
    if (gone()) return;
    const res = await ask('/api/image-edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: words.value.trim(), image, refs: seen, lasso: !!path }) });
    const { id } = await res.json();
    if (gone()) return;
    const v = await ended(id, mine);
    if (gone()) return;
    if (!v.ok) { say(label(v)); return; }
    const got = await ask(`/api/image-edit/${id}/result`);
    const done = await work('patch', { blob: await got.blob(), plan, r, path, open: { left: !r.x, top: !r.y, right: r.x + r.w === W, bottom: r.y + r.h === H } });
    if (gone()) return;
    const pixels = (b) => new ImageData(new Uint8ClampedArray(b), r.w, r.h, { colorSpace: space });
    const now = pixels(done.out), old = pixels(done.old);
    const [el, lay] = surface(r.w, r.h, space);
    lay.putImageData(now, 0, 0);
    Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px` });
    await painted();                    // the layer and the full-size photo are filled in two goes, so neither holds the page long
    if (gone()) return;
    put(now, r.x, r.y);
    edits.append(el);
    undo.push({ x: r.x, y: r.y, path, data: old, el });
    while (undo.length > 1 && undo.reduce((n, u) => n + u.data.data.length, 0) > UNDO_BYTES) undo.shift();
    changed();
    stage.classList.add('done');
  } catch (e) {
    if (gone()) return;
    say(LABEL.failed);
    if (!(e && e.handled)) reportPageError(`image-edit: ${e && e.message || e}`, e && e.stack);
  } finally {
    if (!gone()) stop();
  }
}
/** End the edit under way as far as the page goes; one stopped by hand is simply not put in. */
function stop() {
  if (!job) return;
  clearInterval(job.clock); clearTimeout(job.timer);
  if (job.stream) job.stream.close();
  job = null;
  go.removeAttribute('aria-label');
  show();
}
go.addEventListener('click', () => (job ? stop() : apply()));
words.addEventListener('input', () => { words.style.height = 'auto'; words.style.height = `${words.scrollHeight + 2}px`; show(); });
words.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); apply(); } });

$('undo').addEventListener('click', () => {
  const u = undo.pop();
  if (!u) return;
  put(u.data, u.x, u.y);
  u.el.remove();
  stage.classList.remove('done');
  sel = { x: u.x, y: u.y, w: u.data.width, h: u.data.height, ...(u.path ? { path: u.path } : {}) };
  lasso = !!u.path;
  changed(); show();
});
const peek = $('before');
for (const ev of ['pointerdown', 'pointerup', 'pointercancel', 'pointerleave']) peek.addEventListener(ev, () => stage.classList.toggle('before', ev === 'pointerdown' && !peek.disabled));
peek.addEventListener('contextmenu', (e) => e.preventDefault());
$('back').addEventListener('click', () => { location.href = '/'; });

// ---- saving ----------------------------------------------------------------------------------------------
// Encoding a full-size photo takes seconds, and iOS opens its share sheet only just after a tap, so the file is made
// when the photo changes, not when Save is pressed.
let saved = null, making = null;
function changed() {
  version++;
  saved = null;
  const v = version;
  clearTimeout(making);
  making = setTimeout(() => { if (v === version && undo.length) file().catch(() => {}); }, 300);
}
function file() {
  if (saved && saved.v === version) return saved.p;
  const v = version;
  const p = work('encode').then(({ blob }) => new File([blob], `${name}-edit.png`, { type: 'image/png' }));
  saved = { v, p };
  p.catch((e) => { if (saved && saved.p === p) saved = null; reportPageError(`image-edit: ${e.message}`, e.stack); });
  return p;
}
const saveB = $('save');
saveB.addEventListener('click', async () => {
  if (saveB.dataset.on) return;
  saveB.dataset.on = '1';
  saveB.innerHTML = '<span class="spin"></span>';
  try {
    const f = await file();
    const native = navigator.maxTouchPoints > 1 || !!(window.webkit && window.webkit.messageHandlers);
    if (native && navigator.canShare && navigator.canShare({ files: [f] })) await navigator.share({ files: [f] });
    else {
      const a = document.createElement('a'), url = URL.createObjectURL(f);
      a.href = url; a.download = f.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    say('');
  } catch (e) {
    // AbortError: he closed the sheet. NotAllowedError: the file took longer than the tap lasts; it is ready now.
    if (e && e.name === 'NotAllowedError') say('Save again');
    else if (!(e && e.name === 'AbortError')) { say(LABEL.failed); reportPageError(`image-edit: saving failed: ${e && e.message || e}`, e && e.stack); }
  } finally {
    delete saveB.dataset.on;
    saveB.textContent = 'Save';
  }
});
show();
