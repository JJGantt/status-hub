'use strict';
// What the image model is asked for an /image-edit, and the edit made by OpenAI's API (docs/IMAGE-EDIT.md § What an edit
// costs): the fallback for when the ChatGPT plan on the Mac cannot make it.
const URL = 'https://api.openai.com/v1/images/edits';
const MODEL = 'gpt-image-2.6-sunburst';   // of OpenAI's two current ones, the one for precise edits
const PIXELS = 1.5e6;                     // what the plan's answers come back with
const TIMEOUT_MS = 4 * 60e3;

/** His words, what the other pictures are, and what makes the answer fit back where the part came from. `refs` are the
 *  numbers the page shows on the reference photos, in the order they are attached; `lasso` is a part cut out along a
 *  drawn line, on white. */
function imagePrompt(words, { refs = [], lasso = false } = {}) {
  const it = refs.length ? 'The first attached image' : 'The attached image', same = refs.length ? 'the first attached image' : 'the attached image';
  const seen = refs.map((n, i) => `Attached image ${i + 2} is reference image ${n}.`).join(' ');
  return [words.trim(),
    refs.length && `${it} is the one to edit. ${seen} A reference image is only there to take from what is asked for above: never return it, and never copy its framing or background.`,
    lasso
      ? `${it} is a piece cut out of a larger photo along a hand-drawn line, on a plain white background, and the result is put back in exactly the same place. The white is not part of the photo: leave it plain white, and keep the piece's outline exactly where it is. Keep the framing, the scale and the position of everything the same as in ${same}. Change only what is asked for above, and only inside the piece. Everything else stays as it is, with the same lighting, colours, sharpness and grain, and whatever reaches the outline still meets it at the same points.`
      : `${it} is a rectangle cut out of a larger photo, and the result is put back in exactly the same place. Keep the framing, the scale and the position of everything the same as in ${same}, and return the whole rectangle in the same shape. Change only what is asked for above. Everything else stays as it is, with the same lighting, colours, sharpness and grain, and whatever reaches the edges of the image still meets them at the same points.`,
  ].filter(Boolean).join('\n\n');
}

/** Width and height of a JPEG, from its frame header. */
function jpegSize(b) {
  for (let i = 2; i + 9 < b.length && b[i] === 0xff;) {
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('the picture is not a JPEG with a size');
}

/** The size asked for a part of w x h: its shape, about PIXELS in all. The API takes edges in multiples of 16 and nothing
 *  longer than 3:1. */
function sizeFor(w, h) {
  const by16 = (n) => Math.round(n / 16) * 16, ratio = Math.min(2.95, Math.max(1 / 2.95, w / h));
  return `${by16(Math.sqrt(PIXELS * ratio))}x${by16(Math.sqrt(PIXELS / ratio))}`;
}

/** Edit the first of `pictures` (JPEGs; the rest are references) → { png, usage }, or { code, said, stage, categories }
 *  for an answer the page shows: no credits, or a refusal. Anything else throws. */
async function edit(pictures, prompt, { key, fetchImpl = fetch }) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ model: MODEL, prompt, size: sizeFor(...jpegSize(pictures[0])), quality: 'high' })) form.set(k, v);
  pictures.forEach((b, i) => form.append('image[]', new Blob([b], { type: 'image/jpeg' }), i ? `reference-${i}.jpg` : 'part.jpg'));
  const r = await fetchImpl(URL, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await r.text();
  if (r.ok) {
    const d = JSON.parse(text), made = d.data && d.data[0] && d.data[0].b64_json;
    if (!made) throw new Error(`OpenAI answered without a picture: ${text.slice(0, 600)}`);
    return { png: Buffer.from(made, 'base64'), usage: d.usage || {} };
  }
  let e = {};
  try { e = JSON.parse(text).error || {}; } catch (_) { /* not JSON: the text is in the error below */ }
  if (e.code === 'credit_balance_exhausted' || e.type === 'insufficient_quota') return { said: 'No API credits' };
  if (e.code === 'moderation_blocked') {
    const m = e.moderation_details || {};
    return { code: 'refused', ...(m.moderation_stage ? { stage: m.moderation_stage } : {}), ...((m.categories || []).length ? { categories: m.categories } : {}) };
  }
  throw new Error(`OpenAI answered ${r.status}: ${text.slice(0, 600)}`);
}

module.exports = { URL, edit, imagePrompt, jpegSize, sizeFor };
