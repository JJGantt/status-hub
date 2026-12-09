// public/reqfail.js: how a failed request to the hub is reported, from the page's state at the failure.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// public/ is browser ESM inside a CommonJS package, so the file is loaded as a module from its own source.
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/reqfail.js'), 'utf8')));

const base = { hidden: false, leaving: false, now: 100000, startedAt: 90000, hiddenAt: 0, wokeAt: 0, noAnswer: false };

test('a failure met while the page is in front is raised', async () => {
  const { requestFailureVerdict } = await load();
  assert.strictEqual(requestFailureVerdict(base), 'error');
});

test('a hidden or unloading page reports nothing', async () => {
  const { requestFailureVerdict } = await load();
  assert.strictEqual(requestFailureVerdict({ ...base, hidden: true }), 'none');
  assert.strictEqual(requestFailureVerdict({ ...base, leaving: true }), 'none');
});

test('a request in flight when the page went hidden is counted once the page is back, however long after', async () => {
  const { requestFailureVerdict } = await load();
  // The fetch began, iOS suspended the app, and the cut body failed to parse on the way back.
  assert.strictEqual(requestFailureVerdict({ ...base, startedAt: 90000, hiddenAt: 91000, now: 400000 }), 'suspended');
  // The page went hidden and came back BEFORE this request began: a failure now is the page's own.
  assert.strictEqual(requestFailureVerdict({ ...base, startedAt: 90000, hiddenAt: 89000 }), 'error');
});

test('a failure just after a visible freeze is counted, one later is raised', async () => {
  const { requestFailureVerdict } = await load();
  assert.strictEqual(requestFailureVerdict({ ...base, wokeAt: base.now - 2000 }), 'frozen');
  assert.strictEqual(requestFailureVerdict({ ...base, wokeAt: base.now - 4000 }), 'error');
});

test('no HTTP answer at all is counted as the connection', async () => {
  const { requestFailureVerdict } = await load();
  assert.strictEqual(requestFailureVerdict({ ...base, noAnswer: true }), 'noanswer');
});

test('failing to read a 5xx answer is counted, a 2xx or 4xx one is raised', async () => {
  const { requestFailureVerdict } = await load();
  // Fly's proxy answered 502 with its own page while the hub restarted, and the card parsed it as JSON.
  assert.strictEqual(requestFailureVerdict({ ...base, status: 502 }), 'server');
  assert.strictEqual(requestFailureVerdict({ ...base, status: 200 }), 'error');
  assert.strictEqual(requestFailureVerdict({ ...base, status: 404 }), 'error');
  // A hidden page keeps its own verdict whatever the status.
  assert.strictEqual(requestFailureVerdict({ ...base, status: 502, hidden: true }), 'none');
});
