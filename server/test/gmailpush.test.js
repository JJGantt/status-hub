'use strict';
// routes/gmailpush.js: a failed read of new mail is retried on its own, each miss an occurrence; only a
// read still failing after the last retry is an error, reported once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { arrivedAt } = require('../lib/gmail');   // the real one, taken before load() stubs the module

function load({ failures, configured = false, age = 0, heldFor = 0 }) {
  const sent = { report: [], context: [], occurrence: [], pins: [], errors: [] };
  const stub = (file, exports) => { const f = require.resolve(path.join(__dirname, '..', file)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
  let calls = 0;
  stub('lib/gmail.js', {
    configured: () => configured,
    api: async (p) => {
      if (p.startsWith('history')) {
        calls++;
        if (calls <= failures) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return { history: [{ messagesAdded: [{ message: { id: 'm1' } }] }], historyId: '200' };
      }
      if (p === 'watch') return { historyId: '200', expiration: String(Date.now()) };
      return { id: 'm1', internalDate: String(Date.now() - age - heldFor), labelIds: [], payload: { mimeType: 'text/plain', headers: [
        { name: 'Received', value: `by 2002:a05:7300 with SMTP id x; ${new Date(Date.now() - age).toUTCString()}` }, { name: 'Subject', value: '1234' }], body: { data: '' } } };
    },
    arrivedAt,
    parseMessage: (m) => ({ id: m.id, from: 'a@b', subject: '1234', body: '', labels: [] }),
  });
  stub('lib/report.js', { report: (m, o) => { sent.report.push(m); sent.context.push(o.context); }, occurrence: (m) => sent.occurrence.push(m) });
  const route = path.join(__dirname, '..', 'routes/gmailpush.js');
  delete require.cache[require.resolve(route)];
  let handler;
  let cursor = '100';
  process.env.GMAIL_PUSH_TOKEN = 'tok';
  require(route)({
    SUPABASE_KEY: 'k', SUPABASE_URL: 'http://x', gmailRetryMs: [5, 5],
    sb: async () => [{ value: cursor }],
    handlePin: async (p) => { sent.pins.push(p.pin); return 'ok'; },
    pub: { post: (_p, _j, h) => { handler = h; } },
  });
  const origFetch = global.fetch;
  global.fetch = async (_u, o) => { cursor = JSON.parse(o.body).value; return { ok: true }; };
  const push = () => handler({ params: { token: 'tok' }, body: { message: { data: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64') } } },
    { status: () => ({ end() {} }) });
  return { sent, push, cursor: () => cursor, done: () => { global.fetch = origFetch; } };
}
const settle = () => new Promise((r) => setTimeout(r, 60));

test('a read that times out is retried by itself and the PIN still arrives', async (t) => {
  const origLog = console.log; console.log = () => {}; t.after(() => { console.log = origLog; });
  const h = load({ failures: 1 });
  await h.push(); await settle(); h.done();
  assert.deepEqual(h.sent.pins, ['1234']);
  assert.equal(h.sent.occurrence.length, 1);
  assert.deepEqual(h.sent.report, []);
  assert.equal(h.cursor(), '200');
});

test('only a read still failing after the last retry is an error, reported once', async (t) => {
  const origLog = console.log; console.log = () => {}; t.after(() => { console.log = origLog; });
  const h = load({ failures: 99 });
  await h.push(); await settle(); h.done();
  assert.deepEqual(h.sent.pins, []);
  assert.equal(h.sent.occurrence.length, 2);
  assert.equal(h.sent.report.length, 1);
  assert.match(h.sent.report[0], /after 2 retries/);
  assert.equal(h.cursor(), '100');
});

const quiet = (t) => { const log = console.log; console.log = () => {}; t.after(() => { console.log = log; }); };

test('mail whose push never came is found when the watch is renewed and reported; its PIN opens nothing', async (t) => {
  quiet(t);
  const timers = [];
  t.mock.method(global, 'setInterval', () => 0);
  const real = global.setTimeout;
  t.mock.method(global, 'setTimeout', (f, ms) => (ms === 20e3 ? timers.push(f) : real(f, ms)));
  const h = load({ failures: 0, configured: true, age: 3600e3 });
  await timers[0](); await settle(); h.done();
  assert.equal(h.sent.report.length, 1);
  assert.match(h.sent.report[0], /1 message.*did not deliver/);
  assert.match(h.sent.context[0], /read by the daily or startup renewal, cursor 100 to 200\nm1: sent \S+Z, reached Gmail \S+Z, read \S+Z/);
  assert.deepEqual(h.sent.pins, []);
  assert.equal(h.cursor(), '200', 'reported once');
});

test('mail that has just arrived when the watch is renewed is read as usual', async (t) => {
  quiet(t);
  const timers = [];
  t.mock.method(global, 'setInterval', () => 0);
  const real = global.setTimeout;
  t.mock.method(global, 'setTimeout', (f, ms) => (ms === 20e3 ? timers.push(f) : real(f, ms)));
  const h = load({ failures: 0, configured: true });
  await timers[0](); await settle(); h.done();
  assert.deepEqual(h.sent.report, []);
  assert.deepEqual(h.sent.pins, ['1234']);
});

test("mail its sender's server held for 20 minutes is not a missed push; the old PIN in it opens nothing", async (t) => {
  quiet(t);
  const h = load({ failures: 0, heldFor: 20 * 60e3 });
  await h.push(); await settle(); h.done();
  assert.deepEqual(h.sent.report, []);
  assert.deepEqual(h.sent.pins, []);
  assert.equal(h.sent.occurrence.length, 1);
  assert.equal(h.cursor(), '200');
});

test("arrival is the topmost Received line's time, or internalDate without one", () => {
  const m = (headers) => ({ internalDate: '1798542445000', payload: { headers } });
  assert.equal(arrivedAt(m([
    { name: 'Received', value: 'by 2002:a05:7300 with SMTP id aj7; Tue, 29 Dec 2026 03:27:31 -0800 (PST)' },
    { name: 'Received', value: 'from [10.0.0.1] by mta with REST; Tue, 29 Dec 2026 11:07:25 +0000' },
  ])), Date.parse('2026-12-29T11:27:31Z'));
  assert.equal(arrivedAt(m([])), 1798542445000);
  assert.equal(arrivedAt(m([{ name: 'Received', value: 'garbled' }])), 1798542445000);
});
