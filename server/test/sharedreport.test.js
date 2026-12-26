'use strict';
// A report shared by link (routes/reports.js GET /shared/:token): the token opens that page signed out, and
// nothing else does.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const TOKEN = 'Abcdefghijklmnopqrstu-_9';
let server, base, asked = [], down = false;
const quiet = console.error;
before(async () => {
  console.error = () => {};
  const app = express(), pub = express.Router();
  require('../routes/reports')({ pub, gated: express.Router(), sbUpsert: async () => {},
    sb: async (q) => {
      asked.push(q);
      if (down) throw new Error('down');
      return q.includes(`share_token=eq.${TOKEN}&`) ? [{ title: 'Menu', html: '<!doctype html><html><head></head><body>the page</body></html>' }] : [];
    } });
  app.use(pub);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/shared/`;
});
after(() => { console.error = quiet; server.close(); });

test('the token serves the page, sandboxed and unindexed', async () => {
  const r = await fetch(base + TOKEN);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /the page/);
  assert.match(r.headers.get('content-security-policy'), /^sandbox (?!.*allow-same-origin)/);
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
});
test('an unknown token is a 404', async () => assert.equal((await fetch(base + 'x'.repeat(24))).status, 404));
test('a malformed token is refused without a read, so it can never be a filter of its own', async () => {
  asked = [];
  for (const t of ['short', 'null', encodeURIComponent(`${TOKEN}&id=neq.x`), 'a'.repeat(65)]) {
    assert.equal((await fetch(base + t)).status, 404, t);
  }
  assert.deepEqual(asked, []);
});
test('a failed read is an error, not a missing page', async () => {
  down = true;
  assert.equal((await fetch(base + TOKEN)).status, 502);
  down = false;
});
