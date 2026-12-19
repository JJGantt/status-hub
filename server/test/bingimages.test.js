'use strict';
// /api/bing-images runs non-local-frame's style-example Bing search from Fly: the parse matches the worker's,
// a bad query is refused, and a Bing failure answers 502 (counted here, never thrown).
const test = require('node:test');
const assert = require('node:assert');
const route = require('../routes/bingimages');

const PAGE = '<a m="{&quot;murl&quot;:&quot;https:\\/\\/x.org\\/a.jpg&quot;,&quot;t&quot;:&quot;Louis Kronberg &amp; dancer&quot;}">'
  + '<a m="{&quot;murl&quot;:&quot;https:\\/\\/x.org\\/b.jpg&quot;,&quot;t&quot;:&quot;Ballet&quot;}">';

function mount(fetchImpl) {
  let handler;
  route({ gated: { get: (p, h) => { assert.strictEqual(p, '/api/bing-images'); handler = h; } }, fetchImpl });
  return async (query) => {
    const res = { locals: {}, code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await handler({ query }, res);
    return res;
  };
}

test('every murl is read with the title after it, unescaped, at most n', () => {
  assert.deepStrictEqual(route.parseBing(PAGE, 10), [
    { url: 'https://x.org/a.jpg', shows: 'Louis Kronberg & dancer' },
    { url: 'https://x.org/b.jpg', shows: 'Ballet' },
  ]);
  assert.strictEqual(route.parseBing(PAGE, 1).length, 1);
  assert.deepStrictEqual(route.parseBing('nothing here', 5), []);
});

test('asks Bing for the query and answers the parsed list', async () => {
  let asked;
  const call = mount(async (url) => { asked = new URL(url); return { ok: true, status: 200, text: async () => PAGE }; });
  const res = await call({ q: 'Louis Kronberg', count: '20' });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(res.body.found.length, 2);
  assert.strictEqual(asked.searchParams.get('q'), 'Louis Kronberg');
  assert.strictEqual(asked.searchParams.get('count'), '20');
});

test('a missing or overlong query is refused without asking Bing', async () => {
  const call = mount(async () => { throw new Error('should not be asked'); });
  assert.strictEqual((await call({})).code, 400);
  assert.strictEqual((await call({ q: 'x'.repeat(201) })).code, 400);
});

test('a Bing failure answers 502, marked as already counted', async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    for (const f of [async () => ({ ok: false, status: 503, text: async () => '' }), async () => { throw new Error('reset'); }]) {
      const res = await mount(f)({ q: 'Hans Holle' });
      assert.strictEqual(res.code, 502);
      assert.ok(res.locals.failureLogged);
    }
  } finally { console.warn = warn; }
});
