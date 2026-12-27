// The page's worker (docs/IMAGE-EDIT.md): everything slow, off the screen's thread. It works an edit into its place
// (patch.js), and holds a copy of the photo as it stands so that the file to save is encoded here.
import { patch } from './patch.js';

let ctx = null, space = 'srgb';

const OPS = {
  open({ photo, colorSpace }) {
    space = colorSpace;
    ctx = new OffscreenCanvas(photo.width, photo.height).getContext('2d', { colorSpace: space });
    ctx.drawImage(photo, 0, 0);
    photo.close();
  },
  patch({ orig, edit, w, h, open }) {
    const { out } = patch(new Uint8ClampedArray(orig), new Uint8ClampedArray(edit), w, h, open);
    return { out: out.buffer };
  },
  put({ data, x, y, w, h }) { ctx.putImageData(new ImageData(new Uint8ClampedArray(data), w, h, { colorSpace: space }), x, y); },
  async encode() { return { blob: await ctx.canvas.convertToBlob({ type: 'image/png' }) }; },
};

// One after another: an encode must not see the edit after it.
let last = Promise.resolve();
onmessage = (e) => {
  const { n, op, ...msg } = e.data;
  last = last.then(() => OPS[op](msg)).then((r = {}) => postMessage({ n, ...r }, r.out ? [r.out] : []),
    (err) => postMessage({ n, error: String(err && err.stack || err) }));
};
