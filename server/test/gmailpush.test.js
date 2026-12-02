'use strict';
// routes/gmailpush.js: a failed read of new mail is retried on its own, each miss an occurrence; only a
// read still failing after the last retry is an error, reported once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

function load({ failures }) {
  const sent = { report: [], occurrence: [], pins: [], errors: [] };
  const stub = (file, exports) => { const f = require.resolve(path.join(__dirname, '..', file)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
  let calls = 0;
  stub('lib/gmail.js', {
    configured: () => false,
    api: async (p) => {
      if (p.startsWith('history')) {
        calls++;
        if (calls <= failures) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return { history: [{ messagesAdded: [{ message: { id: 'm1' } }] }], historyId: '200' };
      }
      return { id: 'm1', labelIds: [], payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: '1234' }], body: { data: '' } } };
    },
    parseMessage: (m) => ({ id: m.id, from: 'a@b', subject: '1234', body: '', labels: [] }),
  });
  stub('lib/report.js', { report: (m) => sent.report.push(m), occurrence: (m) => sent.occurrence.push(m) });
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
