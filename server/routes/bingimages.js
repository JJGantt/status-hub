'use strict';
const { logged } = require('../lib/httpfail');

// ---- Bing Images, asked from Fly: non-local-frame's style-example search ----------------------------------
//
// The holiday worker on the Mac searches Bing Images for each style's name (non-local-frame
// faces/style_examples.py `image_search`). Bing answers the Mac's address, for days at a time, with images that
// have nothing to do with the query, while the same names asked from Fly at the same moment come back on topic.
// So when the Mac's own answer is filler, it asks again through here: the same request, from Fly's address.
// The answer is the parsed list, [{url, shows}] (the full image's address and its title), best first; judging
// whether it is on topic stays with the caller. A failure answers 502 and is counted here as an occurrence
// (console.warn): the caller falls back to its other sources and counts its own miss.

const BING = 'https://www.bing.com/images/async';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/131.0.0.0 Safari/537.36';
const MAX = 60;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return ENT[e.toLowerCase()] ?? m;
});

// The same parse as style_examples.bing: every "murl" with the "t" (title) that follows it.
function parseBing(page, n) {
  page = unescape(page);
  const found = [];
  const re = /"murl":"(.*?)"/g;
  let m;
  while ((m = re.exec(page)) && found.length < n) {
    const t = /"t":"(.*?)"/.exec(page.slice(re.lastIndex, re.lastIndex + 2000));
    found.push({ url: m[1].replace(/\\\//g, '/'), shows: t ? t[1] : '' });
  }
  return found;
}

module.exports = function ({ gated, fetchImpl = fetch }) {
  gated.get('/api/bing-images', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const n = Math.min(MAX, Math.max(1, Number(req.query.count) || 30));
    if (!q || q.length > 200) return res.status(400).json({ error: 'q is required (at most 200 characters)' });
    const url = `${BING}?${new URLSearchParams({ q, first: '0', count: String(n), mmasync: '1' })}`;
    try {
      const r = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(`Bing answered ${r.status}`);
      res.json({ found: parseBing(await r.text(), n) });
    } catch (e) {
      console.warn(`[bing-images] ${e.message || e}`);
      logged(res).status(502).json({ error: String(e.message || e) });
    }
  });
};

module.exports.parseBing = parseBing;
