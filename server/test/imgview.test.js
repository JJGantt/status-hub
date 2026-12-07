'use strict';
// public/imgview.js: the full-screen image viewer's zoom math — a pinch zooms about the point between
// the fingers wherever they are on the screen, the picture never slides off the screen, and a tap closes
// the viewer only when it lands off the picture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// public/ is browser ESM inside a CommonJS package, so the file is loaded as a module from its own source.
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/imgview.js'), 'utf8')));

const C = { x: 200, y: 400 };                            // the screen's centre, where the fitted picture is centred
// Where a layout point of the picture is drawn under a view.
const shown = (v, q) => ({ x: C.x + v.tx + v.s * (q.x - C.x), y: C.y + v.ty + v.s * (q.y - C.y) });
const near = (a, b) => assert.ok(Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9, JSON.stringify([a, b]));

test('a pinch keeps the content between the fingers between them, wherever on the screen it starts', async () => {
  const { pinchTo } = await load();
  const v0 = { s: 1, tx: 0, ty: 0 };
  // Fingers well above a wide strip, over the black: the point there still anchors the zoom.
  const m0 = { x: 120, y: 150 };
  const v = pinchTo(v0, C, m0, 100, m0, 300);
  assert.equal(v.s, 3);
  near(shown(v, m0), m0);
  // Fingers moving apart AND sliding: the anchored point follows their midpoint.
  const m1 = { x: 180, y: 260 };
  const w = pinchTo(v0, C, m0, 100, m1, 250);
  near(shown(w, m0), m1);
});

test('a pinch carries on from a zoom already reached', async () => {
  const { pinchTo } = await load();
  const v0 = pinchTo({ s: 1, tx: 0, ty: 0 }, C, { x: 50, y: 50 }, 100, { x: 50, y: 50 }, 200);
  const m = { x: 300, y: 600 };
  const q = { x: C.x + (m.x - C.x - v0.tx) / v0.s, y: C.y + (m.y - C.y - v0.ty) / v0.s };   // what is under m now
  const v = pinchTo(v0, C, m, 100, m, 150);
  assert.equal(v.s, 3);
  near(shown(v, q), m);
});

test('zoom stays between fitted and the maximum', async () => {
  const { pinchTo, MIN_SCALE, MAX_SCALE } = await load();
  assert.equal(pinchTo({ s: 1, tx: 0, ty: 0 }, C, C, 100, C, 20).s, MIN_SCALE);
  assert.equal(pinchTo({ s: 2, tx: 0, ty: 0 }, C, C, 10, C, 1000).s, MAX_SCALE);
});

test('the picture never slides off the screen', async () => {
  const { bound } = await load();
  // A 400x100 strip on a 400x800 screen at 4x is 1600x400: it slides 600 either way across, and not at all
  // up or down, since at 400 tall it still fits.
  assert.deepEqual(bound({ s: 4, tx: 900, ty: 50 }, 400, 100, 400, 800), { s: 4, tx: 600, ty: 0 });
  assert.deepEqual(bound({ s: 4, tx: -900, ty: -50 }, 400, 100, 400, 800), { s: 4, tx: -600, ty: 0 });
  assert.deepEqual(bound({ s: 4, tx: 120, ty: 0 }, 400, 100, 400, 800), { s: 4, tx: 120, ty: 0 });
  // Fitted, it is centred.
  assert.deepEqual(bound({ s: 1, tx: 30, ty: -30 }, 400, 100, 400, 800), { s: 1, tx: 0, ty: 0 });
});

test('a tap closes only off the picture as it is drawn', async () => {
  const { offPicture } = await load();
  const r = { left: 0, right: 400, top: 350, bottom: 450 };
  assert.equal(offPicture(r, 200, 400), false);
  assert.equal(offPicture(r, 200, 100), true);
  assert.equal(offPicture(r, 200, 700), true);
  assert.equal(offPicture({ left: -600, right: 1000, top: -400, bottom: 1200 }, 5, 5), false);   // filling the screen: only the X closes it
});
