// The page's worker (docs/IMAGE-EDIT.md): everything slow, off the screen's thread. It works an edit into its place
// (patch.js), and holds a copy of the photo as it stands so that the file to save is encoded here.
import { LONG, patch, resultBox } from './patch.js';

let ctx = null, space = 'srgb';

const THUMB = 144;
const base64 = async (c, quality) => {
  const url = new FileReaderSync().readAsDataURL(await c.convertToBlob({ type: 'image/jpeg', quality }));
  return url.slice(url.indexOf(',') + 1);
};
/** What is marked, in photo pixels (a lasso's line, or a box), as a shape in the box `r` drawn at x, y, w, h. */
function shape(m, r, { x, y, w, h }) {
  const p = new Path2D();
  for (const q of m.path || [m, { x: m.x + m.w, y: m.y }, { x: m.x + m.w, y: m.y + m.h }, { x: m.x, y: m.y + m.h }]) p.lineTo(x + (q.x - r.x) * w / r.w, y + (q.y - r.y) * h / r.h);
  p.closePath();
  return p;
}

/** Writes `n` into `map`, which covers the box `r`, wherever the mark `m` is. */
function stamp(map, m, r, n) {
  const l = Math.max(0, m.x - r.x), t = Math.max(0, m.y - r.y), w = Math.min(r.w, m.x + m.w - r.x) - l, h = Math.min(r.h, m.y + m.h - r.y) - t;
  const c = new OffscreenCanvas(w, h).getContext('2d');
  c.fill(shape(m, { x: r.x + l, y: r.y + t, w, h }, { x: 0, y: 0, w, h }));
  const px = c.getImageData(0, 0, w, h).data;
  for (let y = 0, i = 3; y < h; y++) for (let x = 0; x < w; x++, i += 4) if (px[i] > 127) map[(y + t) * r.w + l + x] = n;
  return map;
}

/** What shows of an edit, as a file: a big one a JPEG, because a PNG of a whole photo takes seconds, unless some of it is see-through. */
function picture(c, px) {
  let exact = c.width * c.height <= 2e6;
  for (let i = 3; !exact && i < px.length; i += 4) exact = px[i] < 255;
  return c.convertToBlob(exact ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.95 });
}

const OPS = {
  open({ photo, colorSpace }) {
    space = colorSpace;
    ctx = new OffscreenCanvas(photo.width, photo.height).getContext('2d', { colorSpace: space });
    ctx.drawImage(photo, 0, 0);
    photo.close();
  },
  // The marked parts as they are sent, of the photo or of a reference photo's `file`: enlarged or reduced to the plan's
  // size (layout), on white, with `covers` blacked out. A box by itself is mirrored out where its shape is too long; a lasso is the piece inside its line.
  async cut({ parts, plan, file, covers = [] }) {
    const from = file ? await createImageBitmap(file) : ctx.canvas;
    const c = new OffscreenCanvas(plan.W, plan.H), x = c.getContext('2d');
    x.fillStyle = '#fff';
    x.fillRect(0, 0, plan.W, plan.H);
    for (const [n, r] of parts.entries()) {
      const at = plan.at[n];
      const part = await createImageBitmap(from, r.x, r.y, r.w, r.h, { resizeWidth: at.w, resizeHeight: at.h, resizeQuality: 'high' });
      const piece = new OffscreenCanvas(at.w, at.h), black = piece.getContext('2d');
      black.drawImage(part, 0, 0);
      part.close();
      for (const v of covers) black.fill(shape(v, r, { x: 0, y: 0, w: at.w, h: at.h }));
      const tile = (i, j) => {          // the (i, j)th copy out from the box, flipped every other one
        x.save();
        x.translate(at.x + i * at.w + (i & 1 ? at.w : 0), at.y + j * at.h + (j & 1 ? at.h : 0));
        x.scale(i & 1 ? -1 : 1, j & 1 ? -1 : 1);
        x.drawImage(piece, 0, 0);
        x.restore();
      };
      x.save();
      if (r.path) x.clip(shape(r, r, at));
      const alone = parts.length === 1 && !r.path, ni = alone ? Math.ceil(at.x / at.w) : 0, nj = alone ? Math.ceil(at.y / at.h) : 0;
      for (let i = -ni; i <= ni; i++) for (let j = -nj; j <= nj; j++) tile(i, j);
      x.restore();
    }
    if (file) from.close();
    return { image: await base64(c, 0.95) };
  },
  // A reference photo: the whole of it as it is sent, and a small square of its middle to show.
  async ref({ file }) {
    const got = await createImageBitmap(file), { width: w, height: h } = got;
    const draw = (W, H, ...from) => {
      const c = new OffscreenCanvas(W, H), x = c.getContext('2d');
      x.imageSmoothingQuality = 'high';
      x.fillStyle = '#fff';             // a see-through PNG's background: a JPEG would make it black
      x.fillRect(0, 0, W, H);
      x.drawImage(got, ...from, 0, 0, W, H);
      return c;
    };
    const k = Math.min(1, LONG / Math.max(w, h)), m = Math.min(w, h);
    const whole = draw(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), 0, 0, w, h);
    const small = draw(THUMB, THUMB, (w - m) / 2, (h - m) / 2, m, m);
    got.close();
    return { image: await base64(whole, 0.92), thumb: await base64(small, 0.85), w, h };
  },
  // The model's picture: each part of it cut out, scaled and worked into what the photo has there, over the parts before
  // it where they overlap. The photo is left as it was: the page puts them in with `put`, unless the edit was stopped.
  async patch({ blob, plan, parts, covers = [] }) {
    const got = await createImageBitmap(blob), { width: W, height: H } = ctx.canvas, made = [];
    try {
      for (const [n, r] of parts.entries()) {
        const box = resultBox({ W: plan.W, H: plan.H, ...plan.at[n] }, got.width, got.height);
        const x = new OffscreenCanvas(r.w, r.h).getContext('2d', { colorSpace: space });
        x.imageSmoothingQuality = 'high';
        x.drawImage(got, box.x, box.y, box.w, box.h, 0, 0, r.w, r.h);
        const old = ctx.getImageData(r.x, r.y, r.w, r.h, { colorSpace: space });
        let inside = null, hidden = null;
        if (r.path) inside = stamp(new Uint8Array(r.w * r.h), r, r, 1);
        covers.filter((v) => v.x < r.x + r.w && v.y < r.y + r.h && v.x + v.w > r.x && v.y + v.h > r.y)
          .forEach((v, i) => { hidden = stamp(hidden || new Uint8Array(r.w * r.h), v, r, i + 1); });
        const open = { left: !r.x, top: !r.y, right: r.x + r.w === W, bottom: r.y + r.h === H };
        const { out } = patch(old.data, x.getImageData(0, 0, r.w, r.h, { colorSpace: space }).data, r.w, r.h, open, inside, hidden);
        const now = new ImageData(out, r.w, r.h, { colorSpace: space }), one = { r, old, out };
        made.push(one);
        ctx.putImageData(now, r.x, r.y);
        x.putImageData(now, 0, 0);
        one.shown = await picture(x.canvas, out);
      }
    } finally {
      got.close();
      for (const { r, old } of made.slice().reverse()) ctx.putImageData(old, r.x, r.y);
    }
    return { made: made.map(({ old, out, shown }) => ({ old: old.data.buffer, out: out.buffer, shown })) };
  },
  put({ data, x, y, w, h }) { ctx.putImageData(new ImageData(new Uint8ClampedArray(data), w, h, { colorSpace: space }), x, y); },
  async encode() { return { blob: await ctx.canvas.convertToBlob({ type: 'image/png' }) }; },
};

// One after another: an encode must not see the edit after it.
let last = Promise.resolve();
onmessage = (e) => {
  const { n, op, ...msg } = e.data;
  last = last.then(() => OPS[op](msg)).then((r = {}) => postMessage({ n, ...r }, r.made ? r.made.flatMap((m) => [m.out, m.old]) : []),
    (err) => postMessage({ n, error: String(err && err.stack || err) }));
};
