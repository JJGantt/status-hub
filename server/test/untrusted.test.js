'use strict';
// Model-written pages (lib/untrusted.js): what keeps their scripts from acting as the hub, and where the
// error reporter lands in each shape of page.
const test = require('node:test');
const assert = require('node:assert');
const { PAGE_CSP, PAGE_SANDBOX, PAGE_REPORTER, pageDoc } = require('../lib/untrusted');

const directives = Object.fromEntries(PAGE_CSP.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));

test('the page policy sandboxes into an opaque origin and never names the hub', () => {
  assert.deepStrictEqual(directives.sandbox, PAGE_SANDBOX.split(' '));
  assert.ok(!directives.sandbox.includes('allow-same-origin'));
  assert.ok(!directives.sandbox.includes('allow-forms'));
  assert.deepStrictEqual(directives['default-src'], ["'none'"]);
  assert.ok(!PAGE_CSP.includes("'self'"));
  // Requests go to the script CDNs only: no wildcard, no https: scheme source.
  for (const src of directives['connect-src']) assert.ok(/^(data:|blob:|https:\/\/[a-z.]+)$/.test(src), src);
  assert.deepStrictEqual(directives['form-action'], ["'none'"]);
});

test('a body fragment is wrapped, reporter first in the head', () => {
  const out = pageDoc('<p>hi</p>', { title: 'T', header: '<header>h</header>' });
  assert.ok(out.startsWith('<!doctype html>'));
  assert.ok(out.indexOf(PAGE_REPORTER) < out.indexOf('<title>'));
  assert.ok(out.includes('<header>h</header><p>hi</p>'));
});

test('a whole document is served as written, reporter first in its head', () => {
  const doc = '<!doctype html>\n<html lang=en><head><meta charset=utf-8><script>x()</script></head><body></body></html>';
  const out = pageDoc(doc);
  assert.strictEqual(out, doc.replace('<head>', '<head>' + PAGE_REPORTER));
  assert.ok(out.startsWith('<!doctype html>'), 'nothing goes before the doctype, or the page renders in quirks mode');
  assert.strictEqual(pageDoc('<html><body>b</body></html>'), `<html><head>${PAGE_REPORTER}</head><body>b</body></html>`);
  assert.strictEqual(pageDoc('<!DOCTYPE html><body>b</body>'), `<!DOCTYPE html>${PAGE_REPORTER}<body>b</body>`);
  assert.ok(pageDoc('  <!-- c -->\n<!doctype html><head></head>').includes('<head>' + PAGE_REPORTER));
});
