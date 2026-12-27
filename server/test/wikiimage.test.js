'use strict';
// /api/wiki-image downloads one Wikimedia file from Fly for non-local-frame's style examples: only
// upload.wikimedia.org is fetched, the bytes come back in base64, and a failure answers 502 (counted here).
const test = require('node:test');
const assert = require('node:assert');
const route = require('../routes/wikiimage');

const FILE = 'https://upload.wikimedia.org/wikipedia/commons/f/ff/Olive_Leared_%28n%C3%A9e_Hockin%29_1914.jpg?utm_source=x';

function mount(fetchImpl) {
  let handler;
  route({ gated: { get: (p, h) => { assert.strictEqual(p, '/api/wiki-image'); handler = h; } }, fetchImpl });
  return async (query) => {
    const res = { locals: {}, code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await handler({ query }, res);
    return res;
  };
}

test('downloads the file and answers its type and bytes in base64', async () => {
  let asked;
  const call = mount(async (url) => {
    asked = url;
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/jpeg' }), arrayBuffer: async () => Uint8Array.from([255, 216, 1]).buffer };
  });
  const res = await call({ url: FILE });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(asked, FILE);
  assert.deepStrictEqual(res.body, { type: 'image/jpeg', data: Buffer.from([255, 216, 1]).toString('base64') });
});

test('a thumb.wikimedia.org thumbnail is fetched too', async () => {
  let asked = null;
  const thumb = 'https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9a/W.jpg/1280px-W.jpg';
  const res = await mount(async (url) => {
    asked = url;
    return { ok: true, headers: new Map([['content-type', 'image/jpeg']]), arrayBuffer: async () => new Uint8Array([1]).buffer };
  })({ url: thumb });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(asked, thumb);
});

test('anything but an https Wikimedia file address is refused without fetching', async () => {
  const call = mount(async () => { throw new Error('should not be fetched'); });
  for (const url of [undefined, 'not a url', 'http://upload.wikimedia.org/a.jpg', 'https://example.com/a.jpg',
    'https://upload.wikimedia.org.evil.com/a.jpg', 'https://commons.wikimedia.org/a.jpg', 'file:///etc/passwd']) {
    assert.strictEqual((await call({ url })).code, 400, String(url));
  }
});

test('a refusal or a network failure answers 502, marked as already counted', async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    for (const f of [async () => ({ ok: false, status: 429 }), async () => { throw new Error('reset'); }]) {
      const res = await mount(f)({ url: FILE });
      assert.strictEqual(res.code, 502);
      assert.ok(res.locals.failureLogged);
    }
  } finally { console.warn = warn; }
});

test('a file over the size limit is refused: by its declared length, and when it only shows while reading', async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    let read = false;
    const declared = await mount(async () => ({ ok: true, headers: new Headers({ 'content-length': '30000001' }),
      arrayBuffer: async () => { read = true; return new ArrayBuffer(1); } }))({ url: FILE });
    assert.strictEqual(declared.code, 502);
    assert.strictEqual(read, false);
    let pulled = 0;
    const body = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(8_000_000)); } });
    const streamed = await mount(async () => ({ ok: true, headers: new Headers(), body }))({ url: FILE });
    assert.strictEqual(streamed.code, 502);
    assert.ok(pulled < 8, `read ${pulled} chunks`);
  } finally { console.warn = warn; }
});

test('a redirect off Wikimedia\'s file hosts is refused', async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    const res = await mount(async () => ({ ok: true, url: 'https://example.com/a.jpg', headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(1) }))({ url: FILE });
    assert.strictEqual(res.code, 502);
  } finally { console.warn = warn; }
});
