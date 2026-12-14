'use strict';
// POST /api/home-trace: a stored chunk answers ok; a failed write answers 502 (the app keeps the chunk and
// resends it) and is counted as one occurrence, never raised as an error by the route or the 5xx hook.
// Never the live responder: the reporter reads these before ~/.config/ops/env (as test/harness.js sets them).
const os = require('node:os');
const path = require('node:path');
Object.assign(process.env, { OPS_TOKEN: '', OPS_URLS: 'http://127.0.0.1:9',
  OPS_SPOOL: path.join(os.tmpdir(), `hometrace-route-test-${process.pid}.jsonl`) });
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { reportFailures } = require('../lib/httpfail');

const chunk = () => {
  const t = Date.now();
  return { started_at: new Date(t - 30000).toISOString(), ended_at: new Date(t).toISOString() };
};

async function serve(sbWrite) {
  const app = express();
  app.use(reportFailures());
  const gated = express.Router();
  app.use(gated);
  require('../routes/elevator')({ gated, sb: async () => [], sbWrite });
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}

function capture() {
  const out = { warn: [], error: [] };
  const w = console.warn, e = console.error;
  console.warn = (...a) => out.warn.push(a.join(' '));
  console.error = (...a) => out.error.push(a.join(' '));
  out.restore = () => { console.warn = w; console.error = e; };
  return out;
}

const post = (url, body) => fetch(`${url}/api/home-trace`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('a stored chunk answers ok and reports nothing', async () => {
  const rows = [];
  const s = await serve(async (table, method, row) => { rows.push([table, method, row]); });
  const c = capture();
  try {
    const r = await post(s.url, chunk());
    assert.strictEqual(r.status, 200);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0][0], 'home_trace');
    assert.deepStrictEqual([c.warn, c.error], [[], []]);
  } finally { c.restore(); await s.close(); }
});

test('a failed write answers 502 and is one occurrence, not an error', async () => {
  const s = await serve(async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    throw err;
  });
  const c = capture();
  try {
    const r = await post(s.url, chunk());
    assert.strictEqual(r.status, 502);
    await new Promise((res) => setTimeout(res, 20));
    assert.deepStrictEqual(c.error, []);
    assert.strictEqual(c.warn.length, 1);
    assert.match(c.warn[0], /storing a chunk failed.*fetch failed \(ECONNRESET\)/);
  } finally { c.restore(); await s.close(); }
});
