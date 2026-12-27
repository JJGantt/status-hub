'use strict';
// The client bundle (build.js): every page's script is there, whole, at every moment of a rebuild, because a
// page can be loading while one runs; and a bundle whose page is gone is removed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'public/dist');
const build = () => new Promise((resolve) => {
  spawn(process.execPath, [path.join(ROOT, 'build.js')], { stdio: 'ignore' }).once('exit', resolve);
});

test('builds running over each other never leave a bundle missing or cut short', async () => {
  assert.equal(await build(), 0);
  const names = fs.readdirSync(path.join(ROOT, 'public/pages')).filter((f) => f.endsWith('.js'));
  const size = Object.fromEntries(names.map((n) => [n, fs.statSync(path.join(DIST, n)).size]));
  let running = true, reads = 0;
  const bad = new Set();
  const done = Promise.all([build(), build(), build()]).then((codes) => { running = false; return codes; });
  while (running) {
    for (const n of names) {
      let got = 'missing';
      try { got = fs.statSync(path.join(DIST, n)).size; } catch (_) { /* counted as missing */ }
      if (got !== size[n]) bad.add(`${n}: ${got}`);
    }
    reads++;
    await new Promise((r) => setImmediate(r));
  }
  assert.deepEqual(await done, [0, 0, 0]);
  assert.ok(reads > 10, 'the bundles were watched while the builds ran');
  assert.deepEqual([...bad], []);
});

test('a bundle whose page is gone is removed', async () => {
  const stale = path.join(DIST, 'no-such-page.js');
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(stale, '');
  assert.equal(await build(), 0);
  assert.equal(fs.existsSync(stale), false);
});
