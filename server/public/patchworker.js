// The page's worker (docs/IMAGE-EDIT.md): everything slow, off the screen's thread. It works an edit into its place
// (patch.js), and holds a copy of the photo as it stands so that the file to save is encoded here.
import { LONG, patch, resultBox } from './patch.js';

let ctx = null, space = 'srgb';

const THUMB = 144;
const base64 = async (c, quality) => {
  const url = new FileReaderSync().readAsDataURL(await c.convertToBlob({ type: 'image/jpeg', quality }));
  return url.slice(url.indexOf(',') + 1);
};
/** The lasso's line, `path` in photo pixels, as a shape in the box `r` drawn at x, y, w, h. */
function shape(path, r, { x, y, w, h }) {
  const p = new Path2D();
  for (const q of path) p.lineTo(x + (q.x - r.x) * w / r.w, y + (q.y - r.y) * h / r.h);
  p.closePath();
  return p;
}

const OPS = {
  open({ photo, colorSpace }) {
    space = colorSpace;
    ctx = new OffscreenCanvas(photo.width, photo.height).getContext('2d', { colorSpace: space });
    ctx.drawImage(photo, 0, 0);
    photo.close();
  },
  // The box as it is sent: enlarged or reduced to the plan's size, and mirrored out where the shape is too long. A lasso
  // is sent as the piece inside its line, on white.
  async cut({ r, plan, path }) {
    const part = await createImageBitmap(ctx.canvas, r.x, r.y, r.w, r.h, { resizeWidth: plan.w, resizeHeight: plan.h, resizeQuality: 'high' });
    const c = new OffscreenCanvas(plan.W, plan.H), x = c.getContext('2d');
    const tile = (i, j) => {            // the (i, j)th copy out from the box, flipped every other one
      x.save();
      x.translate(plan.x + i * plan.w + (i & 1 ? plan.w : 0), plan.y + j * plan.h + (j & 1 ? plan.h : 0));
      x.scale(i & 1 ? -1 : 1, j & 1 ? -1 : 1);
      x.drawImage(part, 0, 0);
      x.restore();
    };
    if (path) {
      x.fillStyle = '#fff';
      x.fillRect(0, 0, plan.W, plan.H);
      x.clip(shape(path, r, plan));
      tile(0, 0);
    } else {
      const ni = Math.ceil(plan.x / plan.w), nj = Math.ceil(plan.y / plan.h);
      for (let i = -ni; i <= ni; i++) for (let j = -nj; j <= nj; j++) tile(i, j);
    }
    part.close();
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
    return { image: await base64(whole, 0.92), thumb: await base64(small, 0.85) };
  },
  // The model's picture, cut and scaled to the box, worked into what the photo has there. Nothing is changed yet: the
  // page puts it in with `put`, unless the edit was stopped meanwhile.
  async patch({ blob, plan, r, open, path }) {
    const got = await createImageBitmap(blob), box = resultBox(plan, got.width, got.height);
    const x = new OffscreenCanvas(r.w, r.h).getContext('2d', { colorSpace: space });
    x.imageSmoothingQuality = 'high';
    x.drawImage(got, box.x, box.y, box.w, box.h, 0, 0, r.w, r.h);
    got.close();
    const old = ctx.getImageData(r.x, r.y, r.w, r.h, { colorSpace: space }).data;
    let inside = null;
    if (path) {
      const m = new OffscreenCanvas(r.w, r.h).getContext('2d');
      m.fill(shape(path, r, { x: 0, y: 0, w: r.w, h: r.h }));
      const px = m.getImageData(0, 0, r.w, r.h).data;
      inside = new Uint8Array(r.w * r.h);
      for (let i = 0; i < inside.length; i++) inside[i] = px[i * 4 + 3] > 127 ? 1 : 0;
    }
    const { out } = patch(old, x.getImageData(0, 0, r.w, r.h, { colorSpace: space }).data, r.w, r.h, open, inside);
    return { out: out.buffer, old: old.buffer };
  },
  put({ data, x, y, w, h }) { ctx.putImageData(new ImageData(new Uint8ClampedArray(data), w, h, { colorSpace: space }), x, y); },
  async encode() { return { blob: await ctx.canvas.convertToBlob({ type: 'image/png' }) }; },
};

// One after another: an encode must not see the edit after it.
let last = Promise.resolve();
onmessage = (e) => {
  const { n, op, ...msg } = e.data;
  last = last.then(() => OPS[op](msg)).then((r = {}) => postMessage({ n, ...r }, r.out ? [r.out, r.old] : []),
    (err) => postMessage({ n, error: String(err && err.stack || err) }));
};
