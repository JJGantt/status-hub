// The /image-edit page (docs/IMAGE-EDIT.md). The photo never leaves the page: it is held here at its full size, the
// boxes he drags (or the pieces he draws round with the lasso) are cut out of it and sent, with any reference photos or the
// parts marked on them, and what comes back is put in its place (patch.js, in a worker).
// Every pixel outside the box is the one the photo had, and Save writes a PNG, which keeps them.
import { holdReload, reportPageError } from './shared.js';
import { layout } from './patch.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage'), photo = $('photo'), before = photo.querySelector('img'), edits = $('edits');
// The photo as it stands, at full size. It is never on screen: a picture that big is scaled again for every frame drawn
// over it. What shows is a copy of the photo FAR pixels long, or once zoomed in past that the photo itself, with each
// edit laid on it.
const canvas = $('full'), far = $('far'), refphoto = $('refphoto');
const FAR = 2048;
const marks = $('marks'), loop = $('loop'), lassoB = $('lasso'), blackB = $('black'), refsEl = $('refs'), words = $('words'), go = $('go'), errEl = $('err');

const MIN_SEL = 32;                     // photo pixels
const UNDO_BYTES = 200 * 1024 * 1024;   // what the undo steps may hold before the oldest goes
const MAX_REFS = 4;                     // what the hub takes (routes/imageedit.js)
const MAX_PARTS = 6, MAX_COVERS = 20;
const AT_ONCE = 2e6;                    // pixels painted in one go; more would hold the page
const SAFE_AREA = 16777216;             // the largest canvas every iPhone gives

let ctx = null, name = 'photo', space = 'srgb';
// A picture that can be marked: the photo, or a reference photo. W, H: its size. view: its pixels → stage pixels.
// parts: what is marked on it, { x, y, w, h, el } in its pixels, and for a lasso its line, `path`: [{ x, y }].
// One with `cover` is blacked out in what is sent, rather than sent.
const main = { W: 0, H: 0, view: { s: 1, x: 0, y: 0 }, parts: [], done: false };   // done: an edit was just put in, so its marks are hidden
let cur = main;                         // the one on the stage
let lasso = false, black = false;       // what a finger draws: a box, or a line round something; to send, or to black out
let refs = [];                          // reference photo n, as the edit's words name it: a picture with { n, el, file, ready, src }
let job = null;                         // the edit under way
let undo = [];                          // { was: [{ x, y, data, el }], parts }: what each edit replaced, its layers, and what was marked
let opening = 0, version = 0;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---- drawing the state ------------------------------------------------------------------------------------
function show() {
  const { view, parts } = cur, on = cur === main, scaled = `translate(${view.x}px,${view.y}px) scale(${view.s})`;
  photo.hidden = !on || !main.W;
  refphoto.hidden = on || !cur.W;
  if (on) {
    photo.style.transform = scaled;
    photo.classList.toggle('near', view.s * devicePixelRatio > far.width / main.W);
  } else if (cur.W) {
    if (refphoto.src !== cur.src) refphoto.src = cur.src;
    Object.assign(refphoto.style, { width: `${cur.W}px`, height: `${cur.H}px`, transform: scaled });
  }
  stage.classList.toggle('done', on && main.done);
  const picked = parts.filter((p) => !p.cover);
  loop.toggleAttribute('hidden', !parts.length);
  loop.querySelector(':scope > rect').toggleAttribute('hidden', !picked.length);
  marks.classList.toggle('black', black);
  const px = (p) => `${(view.x + p.x * view.s).toFixed(1)} ${(view.y + p.y * view.s).toFixed(1)}`;
  const outline = (p) => `<path d="M${(p.path || [p, { x: p.x + p.w, y: p.y }, { x: p.x + p.w, y: p.y + p.h }, { x: p.x, y: p.y + p.h }]).map(px).join('L')}Z"/>`;
  loop.querySelector('g').innerHTML = picked.map(outline).join('');
  $('blacks').innerHTML = parts.filter((p) => p.cover).map(outline).join('');
  $('lines').innerHTML = picked.filter((p) => p.path).map(outline).join('');
  if (marks.children.length !== parts.length || parts.some((p, i) => marks.children[i] !== p.el)) marks.replaceChildren(...parts.map((p) => p.el));
  const wide = stage.clientWidth, high = stage.clientHeight;
  parts.forEach((p) => {
    const l = view.x + p.x * view.s, t = view.y + p.y * view.s, w = p.w * view.s, h = p.h * view.s;
    Object.assign(p.el.style, { left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${h}px` });
    p.el.classList.toggle('line', !!p.path);
    const num = p.el.querySelector('b'), x = p.el.querySelector('button');
    p.el.classList.toggle('cover', !!p.cover);
    num.textContent = picked.indexOf(p) + 1;
    num.hidden = picked.length < 2 || !!p.cover;
    // Outside the corner, clear of its handle, and never off the stage.
    Object.assign(x.style, { left: `${clamp(l + w + 16, 18, wide - 18) - l - 2}px`, top: `${clamp(t - 16, 18, high - 18) - t - 2}px` });
  });
  stage.classList.toggle('busy', !!job);
  lassoB.setAttribute('aria-pressed', String(lasso));
  blackB.setAttribute('aria-pressed', String(black));
  lassoB.disabled = blackB.disabled = !!job;
  $('refb').hidden = refs.length >= MAX_REFS;
  refsEl.hidden = !refs.length;
  mainTile.setAttribute('aria-pressed', String(on));
  for (const f of refs) f.el.setAttribute('aria-pressed', String(cur === f));
  $('undo').disabled = !undo.length || !!job;
  $('before').disabled = !undo.length;
  $('save').disabled = !undo.length || !!job;
  if (!job) { go.textContent = 'Apply'; go.disabled = !(ctx && main.parts.length && words.value.trim()); }
}
function say(text) { errEl.textContent = text || ''; errEl.hidden = !text; }

const fitScale = () => { const r = stage.getBoundingClientRect(); return Math.min(r.width / cur.W, r.height / cur.H); };
function fit() {
  const r = stage.getBoundingClientRect();
  if (!cur.W || !r.width) return;
  const s = fitScale();
  cur.view = { s, x: (r.width - cur.W * s) / 2, y: (r.height - cur.H * s) / 2 };
}
function hold(v) {                      // the picture stays on the stage, centred across when it is narrower
  const r = stage.getBoundingClientRect(), s = clamp(v.s, fitScale(), Math.max(8, fitScale() * 8));
  const side = (p, size, room) => (size <= room ? (room - size) / 2 : clamp(p, room - size, 0));
  return { s, x: side(v.x, cur.W * s, r.width), y: side(v.y, cur.H * s, r.height) };
}
/** Put a picture on the stage. */
function look(at) {
  if (at === cur) return;
  cur = at; drag = pinch = null;
  fit(); show();
}

// The keyboard covers the page rather than resizing it, so the page is as tall as what is left.
const vv = window.visualViewport;
function room() {
  document.body.style.height = `${vv ? vv.height : innerHeight}px`;
  document.body.style.top = `${vv ? vv.offsetTop : 0}px`;
}
if (vv) { vv.addEventListener('resize', room); vv.addEventListener('scroll', room); }
room();
new ResizeObserver(() => { if (cur.W) { if (cur.view.s <= fitScale() * 1.001 || !cur.parts.length) fit(); else cur.view = hold(cur.view); show(); } }).observe(stage);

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
    main.W = w; main.H = h; name = (file.name || 'photo').replace(/\.[^.]*$/, '');
    main.parts = []; main.done = false; undo = []; edits.replaceChildren(); version++; saved = null;
    photo.style.width = `${w}px`; photo.style.height = `${h}px`;
    const c = mainTile.querySelector('canvas'), m = Math.min(far.width, far.height);
    c.width = c.height = 144;
    c.getContext('2d').drawImage(far, (far.width - m) / 2, (far.height - m) / 2, m, m, 0, 0, 144, 144);
    $('pick').hidden = true;
    cur = main;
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

// ---- marking: one finger draws a part, or moves or sizes one; two zoom the picture ----------------------------
const touches = new Map();
let drag = null, pinch = null;
const at = (e) => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
const toPhoto = (p) => ({ x: clamp((p.x - cur.view.x) / cur.view.s, 0, cur.W), y: clamp((p.y - cur.view.y) / cur.view.s, 0, cur.H) });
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
  let l = cur.W, t = cur.H, r = 0, b = 0;
  for (const p of path) { l = Math.min(l, p.x); t = Math.min(t, p.y); r = Math.max(r, p.x); b = Math.max(b, p.y); }
  l = Math.floor(l); t = Math.floor(t);
  return { x: l, y: t, w: Math.ceil(r) - l, h: Math.ceil(b) - t, path };
}

function addPart(part) {
  const el = document.createElement('div'), pic = cur;
  el.className = 'sel';
  el.innerHTML = '<i style="left:0;top:0"></i><i style="left:100%;top:0"></i><i style="left:0;top:100%"></i><i style="left:100%;top:100%"></i><b hidden></b><button type="button" aria-label="Remove">×</button>';
  part.el = el;
  el.querySelector('button').addEventListener('click', () => { if (!job) { removePart(pic, part); show(); } });
  pic.parts.push(part);
  return part;
}
const removePart = (pic, part) => { pic.parts = pic.parts.filter((p) => p !== part); };

/** What a finger put down at p takes hold of: the newest part there, by a side, a corner or its middle, or a new one. Only the kind
 *  being drawn is taken hold of, so that a cover can be drawn on a part. */
function grab(p) {
  const q = toPhoto(p), { view } = cur;
  if (!(cur === main && main.done)) for (const part of cur.parts.filter((m) => !!m.cover === black).reverse()) {
    const was = { ...part };
    if (part.path) { if (within(part.path, q)) return { part, x: 0, y: 0, was, from: q }; continue; }
    const l = view.x + part.x * view.s, t = view.y + part.y * view.s, r = l + part.w * view.s, b = t + part.h * view.s;
    const near = Math.min(26, Math.max(12, Math.min(r - l, b - t) / 3));   // a small box can still be moved
    const side = (v, lo, hi) => (v < lo + near ? -1 : v > hi - near ? 1 : 0);
    if (p.x > l - 20 && p.x < r + 20 && p.y > t - 20 && p.y < b + 20) return { part, x: side(p.x, l, r), y: side(p.y, t, b), was, from: q };
  }
  return { fresh: true, from: q };
}
function dragTo(p) {
  const q = toPhoto(p), f = drag.from, s = cur.view.s;
  if (drag.fresh) {
    if (!drag.part) {
      if (Math.hypot(q.x - f.x, q.y - f.y) * s < 8) return;
      if (cur === main && main.done) { main.done = false; main.parts = []; }   // what was marked for the edit before
      if (cur.parts.filter((m) => !!m.cover === black).length >= (black ? MAX_COVERS : MAX_PARTS)) return;
      drag.part = addPart({ ...(lasso ? { path: [f] } : {}), ...(black ? { cover: true } : {}) });
    }
    const { path } = drag.part, last = path && path[path.length - 1];
    if (path) {
      if (path.length > 1 && Math.hypot(q.x - last.x, q.y - last.y) * s < 3) return;
      path.push(q);
      Object.assign(drag.part, around(path));
    } else Object.assign(drag.part, { x: Math.min(f.x, q.x), y: Math.min(f.y, q.y), w: Math.abs(q.x - f.x), h: Math.abs(q.y - f.y) });
  } else {
    const o = drag.was, dx = q.x - f.x, dy = q.y - f.y;
    if (!drag.x && !drag.y) {
      const x = clamp(o.x + dx, 0, cur.W - o.w), y = clamp(o.y + dy, 0, cur.H - o.h), mx = Math.round(x - o.x), my = Math.round(y - o.y);
      Object.assign(drag.part, o.path ? { x: o.x + mx, y: o.y + my, path: o.path.map((k) => ({ x: k.x + mx, y: k.y + my })) } : { x, y });
    } else {
      let l = o.x, t = o.y, r = o.x + o.w, b = o.y + o.h;
      if (drag.x < 0) l = clamp(l + dx, 0, r - MIN_SEL); if (drag.x > 0) r = clamp(r + dx, l + MIN_SEL, cur.W);
      if (drag.y < 0) t = clamp(t + dy, 0, b - MIN_SEL); if (drag.y > 0) b = clamp(b + dy, t + MIN_SEL, cur.H);
      Object.assign(drag.part, { x: l, y: t, w: r - l, h: b - t });
    }
  }
  show();
}
function settle(part) {                 // whole pixels, and never too small to send
  if (part.path) { if (part.path.length < 3 || part.w < MIN_SEL || part.h < MIN_SEL) removePart(cur, part); return; }
  const w = Math.min(cur.W, Math.max(MIN_SEL, Math.round(part.w))), h = Math.min(cur.H, Math.max(MIN_SEL, Math.round(part.h)));
  Object.assign(part, { x: clamp(Math.round(part.x), 0, cur.W - w), y: clamp(Math.round(part.y), 0, cur.H - h), w, h });
}
stage.addEventListener('pointerdown', (e) => {
  if (!cur.W || e.target.closest('#pick, button')) return;
  words.blur();
  touches.set(e.pointerId, at(e));
  try { stage.setPointerCapture(e.pointerId); } catch (_) { /* a pointer already gone */ }
  if (touches.size === 1 && !job) drag = grab(at(e));
  if (touches.size === 2) { if (drag && drag.fresh && drag.part) removePart(cur, drag.part); drag = null; pinch = { ...spread(), view: { ...cur.view } }; show(); }
});
stage.addEventListener('pointermove', (e) => {
  if (!touches.has(e.pointerId)) return;
  touches.set(e.pointerId, at(e));
  if (pinch && touches.size >= 2) {
    const n = spread(), s = clamp(pinch.view.s * n.d / pinch.d, fitScale(), Math.max(8, fitScale() * 8)), k = s / pinch.view.s;
    cur.view = hold({ s, x: n.x - (pinch.x - pinch.view.x) * k, y: n.y - (pinch.y - pinch.view.y) * k });
    show();
  } else if (drag) dragTo(at(e));
});
function lift(e) {
  if (!touches.delete(e.pointerId)) return;
  if (touches.size < 2) pinch = null;
  if (drag) { const { part } = drag; drag = null; if (part) settle(part); show(); }
}
stage.addEventListener('pointerup', lift);
stage.addEventListener('pointercancel', lift);
stage.addEventListener('wheel', (e) => {
  if (!cur.W) return;
  e.preventDefault();
  const p = at(e), { view } = cur;
  if (e.ctrlKey || e.metaKey) {
    const s = clamp(view.s * Math.exp(-e.deltaY * 0.01), fitScale(), Math.max(8, fitScale() * 8)), k = s / view.s;
    cur.view = hold({ s, x: p.x - (p.x - view.x) * k, y: p.y - (p.y - view.y) * k });
  } else cur.view = hold({ ...view, x: view.x - e.deltaX, y: view.y - e.deltaY });
  show();
}, { passive: false });

lassoB.addEventListener('click', () => { lasso = !lasso; show(); });
blackB.addEventListener('click', () => { black = !black; show(); });

// ---- reference photos: numbered, so the words can say “reference image 1”. A number stays with its photo. --------
// A tap on one puts it on the stage, where parts of it can be marked: then only those are sent. The first tile is the photo.
const mainTile = document.createElement('div');
mainTile.className = 'ref';
mainTile.innerHTML = '<canvas></canvas>';
mainTile.addEventListener('click', () => look(main));
function addRef(file) {
  const n = [1, 2, 3, 4].find((k) => !refs.some((r) => r.n === k));
  if (!n || refs.length >= MAX_REFS) return;
  const el = document.createElement('div');
  el.className = 'ref';
  el.innerHTML = `<span class="spin"></span><b>${n}</b><button type="button" aria-label="Remove ${n}">×</button>`;
  const ref = { n, el, file, W: 0, H: 0, view: { s: 1, x: 0, y: 0 }, parts: [] };
  const drop = () => { refs = refs.filter((r) => r !== ref); el.remove(); if (cur === ref) look(main); else show(); };
  el.addEventListener('click', (e) => (e.target.closest('button') ? drop() : look(ref)));
  ref.ready = work('ref', { file }).then(({ image, thumb, w, h }) => {
    const img = new Image();
    img.alt = '';
    img.src = `data:image/jpeg;base64,${thumb}`;
    el.querySelector('.spin').replaceWith(img);
    Object.assign(ref, { W: w, H: h, src: `data:image/jpeg;base64,${image}` });
    if (cur === ref) { fit(); show(); }
    return image;
  }, (e) => {
    drop();
    say('Can’t open');
    reportPageError(`image-edit: a reference photo would not open: ${e.message}`, e.stack, location.pathname, `${file.type} ${file.size}`);
    return null;
  });
  refs.push(ref);
  refs.sort((a, b) => a.n - b.n);
  refsEl.replaceChildren(mainTile, ...refs.map((r) => r.el));
  show();
}
$('reffile').addEventListener('change', (e) => { [...e.target.files].forEach(addRef); e.target.value = ''; });

// ---- an edit ---------------------------------------------------------------------------------------------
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

/** Pixels onto a canvas, a big picture a strip at a time with the page free in between. `each` is told of every strip: its first row, and how many. */
async function lay(to, img, x, y, alive = () => true, each = () => {}) {
  const rows = Math.ceil(AT_ONCE / img.width);
  for (let t = 0; t < img.height; t += rows) {
    if (t) await painted();
    if (!alive()) return;
    const h = Math.min(rows, img.height - t);
    to.putImageData(img, x, y, 0, t, img.width, h);
    each(t, h);
  }
}
/** What shows of an edit: an image, never a canvas. The browser copies every canvas on screen, whole and on the page's thread, for each
 *  frame that changes, however it was filled: 48 MB for a whole photo. An image it draws on threads of its own. */
async function layer(blob) {
  const el = new Image(), url = URL.createObjectURL(blob);
  el.src = url;
  try { await el.decode(); } finally { URL.revokeObjectURL(url); }
  return el;
}
let laying = 0, laid = Promise.resolve();           // one picture after another, so an Undo is never under the edit it takes back
/** Pixels into the photo: the page's full-size canvas and the worker's copy, both by the strip: copying a whole photo for the worker holds the page too. */
function put(img, x, y) {
  let behind = false;
  const to = ctx, now = opening, w = img.width, go = () => lay(to, img, x, y, () => opening === now, (t, h) => {
    const data = img.data.slice(t * w * 4, (t + h) * w * 4).buffer;
    work('put', { data, x, y: y + t, w, h }, [data]).catch((e) => {
      if (behind) return;
      behind = true;
      say(LABEL.failed); reportPageError(`image-edit: the copy to save is behind: ${e.message}`, e.stack);
    });
  });
  laying++;
  laid = (laying > 1 ? laid.catch(() => {}).then(go) : go()).finally(() => { laying--; });
}
/** Work that reads the worker's copy of the photo: asked for once every strip on its way there has been sent. */
const workOnPhoto = (op, msg) => laid.catch(() => {}).then(() => work(op, msg));

/** What is sent of a picture: its marked parts, or all of it when there are none, and the covers that lie on them. */
function chosen(pic) {
  const all = pic.parts.map(({ el, ...p }) => p), picked = all.filter((p) => !p.cover);
  const parts = picked.length ? picked : [{ x: 0, y: 0, w: pic.W, h: pic.H }];
  const covers = all.filter((v) => v.cover && parts.some((r) => v.x < r.x + r.w && v.y < r.y + r.h && v.x + v.w > r.x && v.y + v.h > r.y));
  return { all, picked: picked.length, parts, covers };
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
  if (job || !ctx || !main.parts.length || !words.value.trim()) return;
  look(main);
  const { all, parts, covers } = chosen(main), photoWas = opening, mine = job = { start: Date.now(), tries: 0 }, using = refs.map((f) => ({ n: f.n, file: f.file, ready: f.ready, ...chosen(f) }));
  say('');
  main.done = false;
  words.blur();
  const tick = () => { go.innerHTML = `<span class="spin"></span>${Math.floor((Date.now() - mine.start) / 1000)}`; };
  go.disabled = false; go.setAttribute('aria-label', 'Stop'); tick();
  mine.clock = setInterval(tick, 1000);
  show();
  const gone = () => job !== mine;
  try {
    await painted();                    // the spinner is on screen before the cutting starts
    const plan = layout(parts), { image } = await workOnPhoto('cut', { parts, plan, covers });
    const seen = (await Promise.all(using.map(async (f) => ({
      n: f.n, parts: f.picked, covered: f.covers.length > 0,
      image: f.picked || f.covers.length ? (await work('cut', { parts: f.parts, plan: layout(f.parts), file: f.file, covers: f.covers })).image : await f.ready,
    })))).filter((f) => f.image);
    if (gone()) return;
    const res = await ask('/api/image-edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: words.value.trim(), image, refs: seen, parts: parts.length, covered: covers.length > 0, lasso: parts.some((p) => p.path) }) });
    const { id } = await res.json();
    if (gone()) return;
    const v = await ended(id, mine);
    if (gone()) return;
    if (!v.ok) { say(label(v)); return; }
    const got = await ask(`/api/image-edit/${id}/result`);
    const { made } = await workOnPhoto('patch', { blob: await got.blob(), plan, parts, covers });
    if (gone()) return;
    const was = [];
    for (const [i, r] of parts.entries()) {
      const pixels = (b) => new ImageData(new Uint8ClampedArray(b), r.w, r.h, { colorSpace: space });
      const now = pixels(made[i].out), el = await layer(made[i].shown);
      Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
      if (i ? opening !== photoWas : gone()) return;   // once one part is in, the rest follow
      put(now, r.x, r.y);
      await laid;
      if (opening !== photoWas) return;
      edits.append(el);
      was.push({ x: r.x, y: r.y, data: pixels(made[i].old), el });
      if (i < parts.length - 1) await painted();
    }
    if (opening !== photoWas) return;
    undo.push({ was, parts: all });
    const held = (u) => u.was.reduce((n, p) => n + p.data.data.length, 0);
    while (undo.length > 1 && undo.reduce((n, u) => n + held(u), 0) > UNDO_BYTES) undo.shift();
    changed();
    main.done = true;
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
  look(main);
  for (const p of u.was.slice().reverse()) { put(p.data, p.x, p.y); p.el.remove(); }
  main.done = false;
  main.parts = [];
  for (const p of u.parts) addPart({ ...p });
  changed(); show();
});
const peek = $('before');
for (const ev of ['pointerdown', 'pointerup', 'pointercancel', 'pointerleave']) peek.addEventListener(ev, () => { if (ev === 'pointerdown') look(main); stage.classList.toggle('before', ev === 'pointerdown' && !peek.disabled); });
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
  const p = workOnPhoto('encode').then(({ blob }) => new File([blob], `${name}-edit.png`, { type: 'image/png' }));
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
