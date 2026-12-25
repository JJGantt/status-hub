'use strict';
const { logged } = require('../lib/httpfail');
const { headerToken } = require('../lib/auth');

// ---- images shown in a reply: data-layer share_image → bucket `shared-images` → here --------------------
//
// A session or the orchestrator calls share_image, which stores the picture and answers with a markdown
// line pointing at /img/<name>. The phone's markdown renderer (shared.js `md`) and the watch's
// (Markdown.swift) draw that line inline; both fetch it through this route, the phone with its cookie
// and the watch with X-Hub-Token. Gated like everything else: a link opened outside the app lands on
// the login page.
//
// The name is a uuid plus an extension, and the bucket is flat, so anything path-like is refused. The
// response is locked down as well as typed: `nosniff` and a sandboxing CSP, so even a file that is not
// what its type says cannot run as a page on this origin if it is opened directly.

// The watch could not decode an animated WebP (ImageIO returned no picture), so a native client is sent a
// WebP as a still: its first frame, as JPEG, or PNG when it has transparency. Browsers and the phone's web
// view get the original, animation included.

const BUCKET = 'shared-images';
const STILL_MAX_PX = 1400;   // the largest the watch draws one (HubImage.swift, full screen)
const imgName = (n) => /^[\w-]+\.(jpg|jpeg|png|webp|gif)$/i.test(n);

// Signed in by header (a page's <img> sends the cookie) and not saying it takes WebP.
const wantsStill = (req) => !!headerToken(req) && !/image\/webp/i.test(String(req.headers.accept || ''));

/** A WebP's first frame → { type, bytes }, no larger than STILL_MAX_PX either way. */
async function webpStill(bytes) {
  const sharp = require('sharp');   // loaded on first use: most hub processes never convert one
  const frame = () => sharp(bytes).resize(STILL_MAX_PX, STILL_MAX_PX, { fit: 'inside', withoutEnlargement: true });
  const { isOpaque } = await sharp(bytes).stats();
  return isOpaque
    ? { type: 'image/jpeg', bytes: await frame().jpeg({ quality: 85 }).toBuffer() }
    : { type: 'image/png', bytes: await frame().png().toBuffer() };
}

module.exports = function ({ SUPABASE_KEY, SUPABASE_URL, gated, fetchImpl = fetch }) {
  gated.get('/img/:name', async (req, res) => {
    const name = String(req.params.name || '');
    if (!imgName(name)) return res.status(400).type('text').send('bad image name');
    try {
      const r = await fetchImpl(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${name}`, {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
      });
      if (r.status === 404 || r.status === 400) return res.status(404).type('text').send('no such image');
      if (!r.ok) {
        console.error(`[img] storage answered ${r.status} for ${name}`);
        return logged(res).status(502).type('text').send('could not read image');
      }
      let type = r.headers.get('content-type') || 'image/jpeg';
      let bytes = Buffer.from(await r.arrayBuffer());
      if (/^image\/webp/i.test(type) && wantsStill(req)) ({ type, bytes } = await webpStill(bytes));
      res.setHeader('Content-Type', type);
      res.setHeader('Vary', 'Accept, X-Hub-Token');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');   // a name is never reused
      res.send(bytes);
    } catch (e) {
      console.error(`[img] ${name}: ${e.message || e}`);
      logged(res).status(502).type('text').send('could not read image');
    }
  });
};

module.exports.imgName = imgName;
