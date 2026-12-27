'use strict';
const { logged } = require('../lib/httpfail');

// ---- A Wikimedia file, downloaded from Fly: non-local-frame's style-example downloads ----------------------
//
// The holiday worker on the Mac downloads the files Commons' search finds (non-local-frame
// faces/style_examples.py `download`). Wikimedia's file server answers the Mac's address, after a day of such
// downloads, with 429 ("Too many requests") for minutes on end, while the same files asked from Fly download at
// once. So a file the Mac is refused is asked for again through here, from Fly's address. Only Wikimedia's file
// hosts (upload.wikimedia.org, and thumb.wikimedia.org, where Commons' search now puts its thumbnails) are fetched:
// this is not a general proxy. The answer is {type, data} (the content type and
// the bytes in base64, since bin/hub, the caller's route here, carries text). A failure answers 502 and is
// counted here as an occurrence (console.warn): the caller treats the file as not downloaded.

const UA = 'status-hub/1.0 (style examples relay)';
const MAX_BYTES = 30_000_000;
const HOSTS = new Set(['upload.wikimedia.org', 'thumb.wikimedia.org']);

function allowed(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && HOSTS.has(u.hostname);
  } catch { return false; }  // not a URL at all: refused by the caller as a bad request
}

// The body, read no further than MAX_BYTES: a file with no declared length is cut off there, not buffered whole.
async function capped(r) {
  if (!r.body || typeof r.body.getReader !== 'function') {
    const all = Buffer.from(await r.arrayBuffer());
    if (all.length > MAX_BYTES) throw new Error(`the file is ${all.length} bytes, over ${MAX_BYTES}`);
    return all;
  }
  const reader = r.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      reader.cancel().catch(() => {});   // the answer is already decided; a failed cancel changes nothing
      throw new Error(`the file is over ${MAX_BYTES} bytes`);
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

module.exports = function ({ gated, fetchImpl = fetch }) {
  gated.get('/api/wiki-image', async (req, res) => {
    const url = String(req.query.url || '');
    if (!allowed(url)) return res.status(400).json({ error: 'url must be an https://upload.wikimedia.org/ or https://thumb.wikimedia.org/ file' });
    try {
      const r = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`Wikimedia answered ${r.status}`);
      // fetch follows redirects, so the file may have come from somewhere else.
      if (r.url && !allowed(r.url)) throw new Error(`redirected off Wikimedia's file hosts to ${String(r.url).slice(0, 120)}`);
      const declared = Number(r.headers.get('content-length'));
      if (declared > MAX_BYTES) throw new Error(`the file is ${declared} bytes, over ${MAX_BYTES}`);
      const body = await capped(r);
      res.json({ type: r.headers.get('content-type') || '', data: body.toString('base64') });
    } catch (e) {
      console.warn(`[wiki-image] ${e.message || e}`);
      logged(res).status(502).json({ error: String(e.message || e) });
    }
  });
};

module.exports.allowed = allowed;
