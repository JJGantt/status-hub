// Leaf module: the arithmetic of sending one rectangle of a photo to an image model and putting the answer back
// (docs/IMAGE-EDIT.md). Pixels are RGBA byte arrays, so it runs in the page's worker and in the tests alike.

// The image model answers in the shape it was sent up to 3:1; past that it adds white bands to make 3:1.
export const MAX_RATIO = 2.9;
// The long side sent. The model answers with about 1.5 megapixels whatever it is given, and a small selection
// sent at its own size gives it too little to work with.
export const LONG = 1536;

/** Where a selection of w×h goes in the picture sent: `W`×`H`, with the selection at x, y, w, h in it. A shape past
 *  MAX_RATIO is centred, and the page fills the rest with the selection mirrored, so nothing else is sent. */
export function sendPlan(w, h) {
  const pw = Math.max(w, h / MAX_RATIO), ph = Math.max(h, w / MAX_RATIO);
  const k = LONG / Math.max(pw, ph);
  const W = Math.round(pw * k), H = Math.round(ph * k);
  const sw = pw > w ? Math.round(w * k) : W, sh = ph > h ? Math.round(h * k) : H;
  return { W, H, x: Math.round((W - sw) / 2), y: Math.round((H - sh) / 2), w: sw, h: sh };
}

/** Where each of `parts` ({ w, h }, in order) goes in the one picture sent: { W, H, at: [{ x, y, w, h }] }. One part has the
 *  picture to itself. More are laid out on a sheet with gaps between, all at one scale, left to right and then top to
 *  bottom, in the rows that leave each part largest: parts far apart in the photo would be tiny in a picture of the
 *  whole stretch between them. */
export function layout(parts) {
  if (parts.length === 1) { const { W, H, ...at } = sendPlan(parts[0].w, parts[0].h); return { W, H, at: [at] }; }
  const gap = 0.06 * Math.sqrt(parts.reduce((n, p) => n + p.w * p.h, 0));
  let best = null;
  for (let cols = 1; cols <= parts.length; cols++) {
    const at = [];
    let y = gap, wide = 0;
    for (let i = 0; i < parts.length; i += cols) {
      const row = parts.slice(i, i + cols);
      let x = gap;
      for (const p of row) { at.push({ x, y, w: p.w, h: p.h }); x += p.w + gap; }
      wide = Math.max(wide, x);
      y += Math.max(...row.map((p) => p.h)) + gap;
    }
    const w = Math.max(wide, y / MAX_RATIO), h = Math.max(y, wide / MAX_RATIO);
    if (!best || w * h < best.w * best.h) best = { w, h, at, dx: (w - wide) / 2, dy: (h - y) / 2 };
  }
  const k = LONG / Math.max(best.w, best.h);
  return { W: Math.round(best.w * k), H: Math.round(best.h * k), at: best.at.map((p) => ({
    x: Math.round((p.x + best.dx) * k), y: Math.round((p.y + best.dy) * k), w: Math.max(1, Math.round(p.w * k)), h: Math.max(1, Math.round(p.h * k)) })) };
}

/** The part of a rw×rh answer that is the selection. An answer of another shape than was sent has had bands
 *  added, so what was sent sits centred in it. */
export function resultBox(plan, rw, rh) {
  let k = rw / plan.W, ky = rh / plan.H, ox = 0, oy = 0;
  if (Math.abs(k / ky - 1) > 0.015) {
    k = ky = Math.min(k, ky);
    ox = (rw - plan.W * k) / 2;
    oy = (rh - plan.H * k) / 2;
  }
  return { x: ox + plan.x * k, y: oy + plan.y * ky, w: plan.w * k, h: plan.h * ky };
}

// Edge strength at a reduced size: what lines up between two pictures whose colours and contents differ in places.
function edges(px, w, h, long) {
  const k = Math.min(1, long / Math.max(w, h));
  const W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(h * k));
  const sum = new Float32Array(W * H), n = new Float32Array(W * H);
  const step = Math.max(1, Math.floor(1 / k / 4));   // at least 4 samples across each reduced pixel
  for (let y = 0; y < h; y += step) {
    const Y = Math.min(H - 1, Math.floor(y * H / h)) * W;
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4, j = Y + Math.min(W - 1, Math.floor(x * W / w));
      sum[j] += px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11;
      n[j]++;
    }
  }
  for (let j = 0; j < sum.length; j++) sum[j] /= n[j] || 1;
  const e = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const j = y * W + x;
    // Square root: a few very strong edges (the new thing) must not outweigh the many that are still there.
    e[j] = Math.sqrt(Math.hypot(sum[j + 1] - sum[j - 1], sum[j + W] - sum[j - W]));
  }
  return { e, W, H };
}

// How well b, scaled by s about the centre and moved by dx, dy (reduced pixels), lies on a: correlation, -1 to 1.
function match(a, b, s, dx, dy) {
  const { W, H } = a, cx = W / 2, cy = H / 2, m = Math.ceil(Math.max(W, H) * 0.06) + 1;
  const mx = Math.min(m, W >> 2), my = Math.min(m, H >> 2);
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let y = my; y < H - my; y++) {
    const v = (y - cy - dy) / s + cy, v0 = Math.floor(v), fv = v - v0;
    if (v0 < 0 || v0 >= H - 1) continue;
    for (let x = mx; x < W - mx; x++) {
      const u = (x - cx - dx) / s + cx, u0 = Math.floor(u), fu = u - u0;
      if (u0 < 0 || u0 >= W - 1) continue;
      const j = v0 * W + u0;
      const q = (b.e[j] * (1 - fu) + b.e[j + 1] * fu) * (1 - fv) + (b.e[j + W] * (1 - fu) + b.e[j + W + 1] * fu) * fv;
      const p = a.e[y * W + x];
      n++; sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q;
    }
  }
  const d = Math.sqrt((saa - sa * sa / n) * (sbb - sb * sb / n));
  return d > 0 ? (sab - sa * sb / n) / d : 0;
}

/** How the edit has to be scaled (about its centre) and moved, in photo pixels, to lie on the original. No change
 *  unless that is clearly a better fit than leaving it: most answers come back exactly in place. */
export function align(orig, edit, w, h) {
  const still = { s: 1, dx: 0, dy: 0 };
  if (Math.min(w, h) < 24) return still;
  const climb = (a, b, best, ds, d) => {
    // Coordinate steps from a coarse best, halving: finds the sub-pixel peak near it.
    for (; d >= 0.12; d /= 2, ds /= 2) {
      for (let moved = true, i = 0; moved && i < 12; i++) {
        moved = false;
        for (const [ps, px, py] of [[ds, 0, 0], [-ds, 0, 0], [0, d, 0], [0, -d, 0], [0, 0, d], [0, 0, -d]]) {
          const c = { s: best.s + ps, dx: best.dx + px, dy: best.dy + py };
          c.v = match(a, b, c.s, c.dx, c.dy);
          if (c.v > best.v) { best = c; moved = true; }
        }
      }
    }
    return best;
  };
  const a = edges(orig, w, h, 128), b = edges(edit, w, h, 128);
  const zero = match(a, b, 1, 0, 0);
  let best = { ...still, v: zero };
  const reach = Math.max(2, Math.round(Math.max(a.W, a.H) * 0.05));
  for (let s = 0.94; s < 1.065; s += 0.02) for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
    const v = match(a, b, s, dx, dy);
    if (v > best.v) best = { s, dx, dy, v };
  }
  const A = edges(orig, w, h, 384), B = edges(edit, w, h, 384), up = A.W / a.W;
  const start = { s: best.s, dx: best.dx * up, dy: best.dy * up };
  start.v = match(A, B, start.s, start.dx, start.dy);
  const fine = climb(A, B, start, 0.01, 2), base = match(A, B, 1, 0, 0);
  if (fine.v < 0.3 || fine.v < base + 0.03) return still;
  const k = w / A.W;
  return { s: fine.s, dx: fine.dx * k, dy: fine.dy * k };
}

const median = (a) => { a.sort((x, y) => x - y); return a.length ? a[a.length >> 1] : 0; };

/** How far each pixel is inside a drawn shape (`inside`: 1 in it, 0 out), in pixels to its nearest edge. Past the
 *  selection counts as outside, except on a side in `open`. */
export function depthOf(inside, w, h, open = {}) {
  const d = new Float32Array(w * h), far = 1e6, D = Math.SQRT2;
  const l = open.left ? far : 0, r = open.right ? far : 0, t = open.top ? far : 0, b = open.bottom ? far : 0;
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
    if (!inside[i]) continue;
    const W = x ? d[i - 1] : l, N = y ? d[i - w] : t;
    const NW = x && y ? d[i - w - 1] : Math.min(x ? far : l, y ? far : t), NE = y && x < w - 1 ? d[i - w + 1] : Math.min(y ? far : t, x < w - 1 ? far : r);
    d[i] = Math.min(W + 1, N + 1, NW + D, NE + D);
  }
  for (let y = h - 1, i = w * h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--, i--) {
    if (!inside[i]) continue;
    const E = x < w - 1 ? d[i + 1] : r, S = y < h - 1 ? d[i + w] : b;
    const SE = x < w - 1 && y < h - 1 ? d[i + w + 1] : Math.min(x < w - 1 ? far : r, y < h - 1 ? far : b), SW = y < h - 1 && x ? d[i + w - 1] : Math.min(y < h - 1 ? far : b, x ? far : l);
    d[i] = Math.min(d[i], E + 1, S + 1, SE + D, SW + D);
  }
  return d;
}

/** The even colour shift between edit and original, read round the rim, where the edit seldom reaches. A big or uneven
 *  difference is the edit itself, not a shift, and is left alone. With a drawn shape (`depth`) the rim is the shape's,
 *  past the two pixels its white background bleeds into. */
export function colourShift(orig, edit, w, h, depth = null) {
  const rim = Math.max(2, Math.round(Math.min(w, h) * 0.04));
  const inRim = (x, y) => x < rim || y < rim || x >= w - rim || y >= h - rim;
  const d = [[], [], []], step = Math.max(1, Math.round(Math.sqrt(2 * (w + h) * rim / 20000)));
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
    if (depth) { const q = depth[y * w + x]; if (q <= 2 || q > rim + 2) continue; }
    else if (!inRim(x, y)) { x += Math.floor((w - rim - x - 1) / step) * step; continue; }
    const i = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) d[c].push(orig[i + c] - edit[i + c]);
  }
  const shift = d.map(median);
  const spread = d.map((v, c) => median(v.map((q) => Math.abs(q - shift[c]))));
  return Math.max(...shift.map(Math.abs)) <= 14 && Math.max(...spread) <= 12 ? shift : [0, 0, 0];
}

/** How far in from the selection's edge the edit reaches full strength. */
export const featherOf = (w, h) => Math.max(3, Math.min(60, Math.round(Math.min(w, h) * 0.04)));

/** Which covers the edit left black, and with them taken out, what of the selection changes (null: all of it). */
function leftBlack(e, hidden, inside, size) {
  const all = new Array(256).fill(0), dark = new Array(256).fill(0);
  for (let j = 0; j < size; j++) if (hidden[j]) { all[hidden[j]]++; if (Math.max(e[j * 4], e[j * 4 + 1], e[j * 4 + 2]) < 28) dark[hidden[j]]++; }
  const left = all.flatMap((n, i) => (n && dark[i] > 0.85 * n ? [i] : []));
  if (!left.length) return { left, inside };
  const out = new Uint8Array(size), is = new Set(left);
  for (let j = 0; j < size; j++) out[j] = (!inside || inside[j]) && !is.has(hidden[j]) ? 1 : 0;
  return { left, inside: out };
}

/** The pixels that replace the selection: the edit, lined up and colour-matched, fading into the original over the
 *  last few pixels inside the edge. `open` names the sides that are the photo's own edge, which need no fade.
 *  `inside` is a drawn shape: only what is in it changes, and it was sent with white round it. `hidden` marks what was
 *  sent blacked out: the number of the cover over each pixel, 0 for none. A cover that is still black in the edit gives
 *  the photo back; one the model filled in is part of the edit. */
export function patch(orig, edit, w, h, open = {}, inside = null, hidden = null) {
  let sent = orig, known = inside;
  if (inside || hidden) {
    sent = orig.slice();
    if (hidden) known = new Uint8Array(w * h);
    for (let j = 0; j < w * h; j++) {
      const out = inside && !inside[j], black = hidden && hidden[j];
      if (out || black) { const v = out ? 255 : 0; sent[j * 4] = sent[j * 4 + 1] = sent[j * 4 + 2] = v; }
      if (hidden) known[j] = out || black ? 0 : 1;
    }
  }
  const seen = known && depthOf(known, w, h, open);
  const { s, dx, dy } = align(sent, edit, w, h);
  const moved = s !== 1 || dx || dy;
  let e = edit;
  if (moved) {
    e = new Uint8ClampedArray(orig.length);
    const cx = w / 2, cy = h / 2;
    for (let y = 0; y < h; y++) {
      const v = Math.min(h - 1, Math.max(0, (y - cy - dy) / s + cy)), v0 = Math.min(h - 2, Math.floor(v)), fv = v - v0;
      for (let x = 0; x < w; x++) {
        const u = Math.min(w - 1, Math.max(0, (x - cx - dx) / s + cx)), u0 = Math.min(w - 2, Math.floor(u)), fu = u - u0;
        const j = (v0 * w + u0) * 4, o = (y * w + x) * 4;
        for (let c = 0; c < 4; c++) {
          e[o + c] = (edit[j + c] * (1 - fu) + edit[j + 4 + c] * fu) * (1 - fv)
            + (edit[j + w * 4 + c] * (1 - fu) + edit[j + w * 4 + 4 + c] * fu) * fv;
        }
      }
    }
  }
  const { left, inside: changes } = hidden ? leftBlack(e, hidden, inside, w * h) : { left: [], inside };
  const depth = changes === known ? seen : changes && depthOf(changes, w, h, open);
  const shift = colourShift(orig, e, w, h, seen), f = featherOf(w, h);
  const out = new Uint8ClampedArray(orig.length);
  const fade = (d) => { const t = Math.min(1, d / f); return t * t * (3 - 2 * t); };
  for (let y = 0; y < h; y++) {
    const ay = Math.min(open.top ? 1 : fade(y), open.bottom ? 1 : fade(h - 1 - y));
    for (let x = 0; x < w; x++) {
      const a = depth ? fade(Math.max(0, depth[y * w + x] - 1)) : Math.min(ay, open.left ? 1 : fade(x), open.right ? 1 : fade(w - 1 - x)), i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) out[i + c] = orig[i + c] + (e[i + c] + shift[c] - orig[i + c]) * a;
      out[i + 3] = orig[i + 3];
    }
  }
  return { out, moved: moved ? { s, dx, dy } : null, shift, left };
}
