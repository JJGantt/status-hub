'use strict';
// /img/:name proxies the shared-images bucket: which names it takes, and which client gets a WebP as a still.
const test = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const route = require('../routes/images');
const { imgName } = route;

test('an image name is a flat uuid-like name with an image extension', () => {
  for (const ok of ['c6705114-9556-40e4-83b6-a7200b11a489.jpg', 'a.PNG', 'x_1.webp', 'y.gif', 'z.jpeg']) assert.ok(imgName(ok), ok);
  for (const bad of ['../api.jpg', 'a/b.jpg', 'a.svg', 'a.html', 'a.jpg.html', '.jpg', 'a', '']) assert.ok(!imgName(bad), bad);
});

// Two frames, red then blue: `pageHeight` makes sharp write one tall picture as an animation.
function animated(alpha) {
  const w = 40, h = 20, ch = alpha ? 4 : 3, raw = Buffer.alloc(w * h * 2 * ch);
  for (let i = 0; i < w * h * 2; i++) {
    raw[i * ch + (i < w * h ? 0 : 2)] = 255;
    if (alpha) raw[i * ch + 3] = 128;
  }
  return sharp(raw, { raw: { width: w, height: h * 2, channels: ch, pageHeight: h } }).webp({ lossless: true, loop: 0, delay: [100, 100] }).toBuffer();
}

async function get(bytes, type, headers) {
  let handler;
  route({ SUPABASE_URL: 'http://sb', SUPABASE_KEY: 'k', gated: { get: (p, h) => { handler = h; } },
    fetchImpl: async () => new Response(bytes, { headers: { 'content-type': type } }) });
  const res = { locals: {}, statusCode: 200, code: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.code = c; return this; }, type() { return this; }, send(b) { this.body = b; return this; } };
  await handler({ params: { name: 'a.webp' }, headers }, res);
  return res;
}
const WATCH = { 'x-hub-token': 't', accept: '*/*' };

test('the watch gets an animated WebP as its first frame: JPEG, or PNG when it has transparency', async () => {
  for (const [alpha, format] of [[false, 'jpeg'], [true, 'png']]) {
    const webp = await animated(alpha);
    assert.strictEqual((await sharp(webp).metadata()).pages, 2);
    const res = await get(webp, 'image/webp', WATCH);
    assert.strictEqual(res.headers['Content-Type'], `image/${format}`);
    const m = await sharp(res.body).metadata();
    assert.deepStrictEqual([m.format, m.width, m.height, m.hasAlpha], [format, 40, 20, alpha]);
    const [r, , b] = (await sharp(res.body).stats()).channels.map((c) => c.mean);
    assert.ok(r > 200 && b < 50, `first frame is the red one (r ${r}, b ${b})`);
  }
});

test('a still is shrunk to what the watch can draw', async () => {
  const big = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: 'red' } }).webp().toBuffer();
  const m = await sharp((await get(big, 'image/webp', WATCH)).body).metadata();
  assert.deepStrictEqual([m.width, m.height], [1400, 700]);
});

test('a page, a client that takes WebP, and any other format get the stored bytes', async () => {
  const webp = await animated(false);
  for (const headers of [{ cookie: 'hub=x', accept: '*/*' }, { 'x-hub-token': 't', accept: 'image/webp,*/*' }]) {
    const res = await get(webp, 'image/webp', headers);
    assert.strictEqual(res.headers['Content-Type'], 'image/webp');
    assert.ok(res.body.equals(webp));
  }
  const png = Buffer.from('png bytes');
  assert.ok((await get(png, 'image/png', WATCH)).body.equals(png));
});

test('a WebP that cannot be converted is reported and answered 502', async (t) => {
  const err = t.mock.method(console, 'error', () => {});
  const res = await get(Buffer.from('not a webp'), 'image/webp', WATCH);
  assert.strictEqual(res.code, 502);
  assert.strictEqual(err.mock.callCount(), 1);
});
