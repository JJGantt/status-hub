'use strict';
// A tap on a picture in a model-written page (a report, an HTML session tab) opens it in the hub's
// full-screen viewer: the page's reporter (lib/untrusted.js) posts it to the framing page, which opens only
// an address the hub page could load as an image (public/pageframe.js `openableSrc`).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { PAGE_REPORTER } = require('../lib/untrusted');

// Runs the reporter in a stub window and returns its click handler and what it posted.
function page() {
  const handlers = {};
  const posted = [];
  const win = { addEventListener: (t, f) => { handlers[t] = f; }, parent: { postMessage: (m) => posted.push(m) } };
  win.window = win;
  vm.runInNewContext(PAGE_REPORTER.replace(/^<script>|<\/script>$/g, ''), win);
  return { click: (e) => handlers.click(e), posted };
}
const img = (src, inside = null) => ({ tagName: 'IMG', src, currentSrc: src, closest: (sel) => (inside && sel.split(',').includes(inside) ? {} : null) });

test('a tapped picture is posted to the framing page', () => {
  const p = page();
  p.click({ target: img('https://jared-status-hub.fly.dev/img/a.png') });
  p.click({ target: img('data:image/png;base64,AAAA') });
  assert.deepEqual(p.posted.map((m) => m.src), ['https://jared-status-hub.fly.dev/img/a.png', 'data:image/png;base64,AAAA']);
  assert.ok(p.posted.every((m) => m.hubOpenImage === 1));
});

test('a picture the page already uses, or that the hub could not load, is left alone', () => {
  const p = page();
  p.click({ target: img('https://x/a.png', 'a') });
  p.click({ target: img('https://x/a.png', 'button') });
  p.click({ target: img('https://x/a.png'), defaultPrevented: true });
  p.click({ target: img('blob:null/123') });
  p.click({ target: img('javascript:alert(1)') });
  p.click({ target: { tagName: 'DIV', closest: () => null } });
  assert.deepEqual(p.posted, []);
});

test('the framing page opens only an https address or an inline image', () => {
  // pageframe.js imports browser modules; its rule is checked from its own source.
  const src = fs.readFileSync(path.join(__dirname, '../public/pageframe.js'), 'utf8');
  const line = src.match(/export const openableSrc = .*/)[0].replace('export ', '');
  const openableSrc = vm.runInNewContext(`${line}; openableSrc`);
  for (const u of ['https://a/b.png', 'data:image/jpeg;base64,AA']) assert.equal(openableSrc(u), true, u);
  for (const u of ['http://a/b.png', 'javascript:alert(1)', 'data:text/html,x', 'blob:null/1', null]) assert.equal(openableSrc(u), false, String(u));
});
