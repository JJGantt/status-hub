// The screen view's Paste button: the phone's clipboard goes to the Mac as text, and what it holds is
// never logged.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/paste.js'), 'utf8')));

async function run(read) {
  const { pasteText } = await load();
  const got = { sent: [], busy: [], said: [], errors: [] };
  const done = pasteText({ read, send: (m) => got.sent.push(m), busy: (b) => got.busy.push(b),
    occurrence: (m) => got.said.push(m), error: (m) => got.errors.push(m) });
  got.atOnce = got.busy.slice();
  await done;
  return got;
}

test('the clipboard is sent as it is, and the press shows before it is read', async () => {
  const g = await run(async () => 'aB3!x Y z');
  assert.deepEqual(g.sent, [{ t: 'text', s: 'aB3!x Y z' }]);
  assert.deepEqual(g.atOnce, [true]);
  assert.deepEqual(g.busy, [true, false]);
  assert.deepEqual([...g.said, ...g.errors], []);
});

test('a trailing line break never presses Enter; ones inside stay', async () => {
  assert.equal((await run(async () => 'one\ntwo\r\n')).sent[0].s, 'one\ntwo');
});

test('an empty clipboard, a dismissed bubble and a failure send nothing and each says so', async () => {
  const empty = await run(async () => '');
  const no = await run(async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); });
  const broke = await run(() => { throw new TypeError('undefined'); });
  assert.deepEqual([empty.sent, no.sent, broke.sent], [[], [], []]);
  assert.equal(empty.said.length, 1); assert.equal(no.said.length, 1);
  assert.equal(broke.errors.length, 1);
  assert.deepEqual(broke.busy, [true, false]);
});

test('in the app the app reads the clipboard, in a browser the page does', async () => {
  const { readClipboard } = await load();
  const navigator = { clipboard: { readText: async () => 'page' } };
  assert.equal(await readClipboard({ navigator }), 'page');
  assert.equal(await readClipboard({ navigator, webkit: { messageHandlers: {} } }), 'page');
  assert.equal(await readClipboard({ navigator, webkit: { messageHandlers: { clipboard: { postMessage: async () => 'app' } } } }), 'app');
});

test("the app's refusal is counted, and any other failure of its read is an error", async () => {
  const no = await run(async () => { throw new Error('clipboard not allowed'); });
  assert.deepEqual([no.said.length, no.errors.length, no.sent.length], [1, 0, 0]);
  const other = await run(async () => { throw new Error('clipboard asked for by another page'); });
  assert.deepEqual([other.said.length, other.errors.length, other.sent.length], [0, 1, 0]);
});
