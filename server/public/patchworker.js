// The page's worker (docs/IMAGE-EDIT.md): everything slow, off the screen's thread. It works an edit into its place
// (patch.js), and holds a copy of the photo as it stands so that the file to save is encoded here.
import { patch, resultBox } from './patch.js';

let ctx = null, space = 'srgb';

const OPS = {
  open({ photo, colorSpace }) {
    space = colorSpace;
    ctx = new OffscreenCanvas(photo.width, photo.height).getContext('2d', { colorSpace: space });
    ctx.drawImage(photo, 0, 0);
    photo.close();
  },
  // The box as it is sent: enlarged or reduced to the plan's size, and mirrored out where the shape is too long.
  async cut({ r, plan }) {
    const part = await createImageBitmap(ctx.canvas, r.x, r.y, r.w, r.h, { resizeWidth: plan.w, resizeHeight: plan.h, resizeQuality: 'high' });
    const c = new OffscreenCanvas(plan.W, plan.H), x = c.getContext('2d');
    const tile = (i, j) => {            // the (i, j)th copy out from the box, flipped every other one
      x.save();
      x.translate(plan.x + i * plan.w + (i & 1 ? plan.w : 0), plan.y + j * plan.h + (j & 1 ? plan.h : 0));
      x.scale(i & 1 ? -1 : 1, j & 1 ? -1 : 1);
      x.drawImage(part, 0, 0);
      x.restore();
    };
    const ni = Math.ceil(plan.x / plan.w), nj = Math.ceil(plan.y / plan.h);
    for (let i = -ni; i <= ni; i++) for (let j = -nj; j <= nj; j++) tile(i, j);
    part.close();
    const url = new FileReaderSync().readAsDataURL(await c.convertToBlob({ type: 'image/jpeg', quality: 0.95 }));
    return { image: url.slice(url.indexOf(',') + 1) };
  },
  // The model's picture, cut and scaled to the box, worked into what the photo has there. Nothing is changed yet: the
  // page puts it in with `put`, unless the edit was stopped meanwhile.
  async patch({ blob, plan, r, open }) {
    const got = await createImageBitmap(blob), box = resultBox(plan, got.width, got.height);
    const x = new OffscreenCanvas(r.w, r.h).getContext('2d', { colorSpace: space });
    x.imageSmoothingQuality = 'high';
    x.drawImage(got, box.x, box.y, box.w, box.h, 0, 0, r.w, r.h);
    got.close();
    const old = ctx.getImageData(r.x, r.y, r.w, r.h, { colorSpace: space }).data;
    const { out } = patch(old, x.getImageData(0, 0, r.w, r.h, { colorSpace: space }).data, r.w, r.h, open);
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
