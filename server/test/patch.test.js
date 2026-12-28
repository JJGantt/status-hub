'use strict';
// public/patch.js: what is sent of a selection, and how the answer goes back in its place.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/patch.js'), 'utf8')));

// A made-up scene with structure everywhere: a value at any point, so it can be drawn shifted and scaled.
const scene = (x, y) => 120 + 50 * Math.sin(x / 17) * Math.cos(y / 23) + ((Math.floor(x / 40) + Math.floor(y / 31)) % 2 ? 40 : -20);
function draw(w, h, at = (x, y) => [x, y], add = [0, 0, 0]) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) {
    const v = scene(...at(x, y));
    px[i] = v + add[0]; px[i + 1] = v * 0.8 + add[1]; px[i + 2] = v * 0.6 + add[2]; px[i + 3] = 255;
  }
  return px;
}
function block(px, w, x0, y0, x1, y1, c) {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set(c, (y * w + x) * 4);
  return px;
}

test('a selection is sent at a size the model can work with, in its own shape', async () => {
  const { sendPlan, LONG } = await load();
  for (const [w, h] of [[60, 40], [750, 580], [3000, 2000], [500, 1400]]) {
    const p = sendPlan(w, h);
    assert.equal(Math.max(p.W, p.H), LONG);
    assert.deepEqual([p.x, p.y, p.w, p.h], [0, 0, p.W, p.H], 'nothing added');
    assert.ok(Math.abs(p.W / p.H - w / h) < 0.005 * w / h);
  }
});

test('a shape past the model\'s limit is centred in one it keeps, both ways', async () => {
  const { sendPlan, MAX_RATIO } = await load();
  const p = sendPlan(1000, 100), q = sendPlan(100, 1000);
  assert.ok(Math.abs(p.W / p.H - MAX_RATIO) < 0.01);
  assert.ok(Math.abs(p.w / p.h - 10) < 0.05);
  assert.ok(Math.abs(p.y - (p.H - p.h) / 2) <= 1);
  assert.deepEqual([q.W, q.H, q.x, q.w, q.h], [p.H, p.W, p.y, p.h, p.w]);
});

test('the selection is found in an answer of any size, and in one with bands added', async () => {
  const { sendPlan, resultBox } = await load();
  const p = sendPlan(750, 580);
  assert.deepEqual(resultBox(p, 1426, 1103), { x: 0, y: 0, w: 1426, h: 1103 });
  const wide = { W: 1536, H: 473, x: 0, y: 0, w: 1536, h: 473 };   // the real answer to this was 2172x724
  const b = resultBox(wide, 2172, 724);
  assert.equal(b.w, 2172);
  assert.ok(Math.abs(b.y - 27.5) < 1 && Math.abs(b.h - 669) < 1);
  const s = resultBox(sendPlan(1000, 100), 2172, 749);
  assert.ok(Math.abs(s.w / s.h - 10) < 0.05 && s.y > 200);
});

test('an answer already in place is not moved, however much of it changed', async () => {
  const { align } = await load();
  const o = draw(400, 300), e = block(draw(400, 300), 400, 80, 60, 300, 240, [250, 120, 10, 255]);
  assert.deepEqual(align(o, e, 400, 300), { s: 1, dx: 0, dy: 0 });
  assert.deepEqual(align(o, new Uint8ClampedArray(400 * 300 * 4).fill(255), 400, 300), { s: 1, dx: 0, dy: 0 }, 'nothing left to line up');
});

test('an answer that drifted is put back within a pixel', async () => {
  const { align } = await load();
  // The edit shows the scene 2.5% larger about the centre, moved 9 right and 6 up.
  const at = (x, y) => [(x - 300 - 9) / 1.025 + 300, (y - 200 + 6) / 1.025 + 200];
  const a = align(draw(600, 400), block(draw(600, 400, at), 600, 250, 150, 380, 260, [255, 255, 255, 255]), 600, 400);
  assert.ok(Math.abs(a.s * 1.025 - 1) < 0.004, JSON.stringify(a));
  assert.ok(Math.abs(a.dx + 9 / 1.025) < 1.2 && Math.abs(a.dy - 6 / 1.025) < 1.2, JSON.stringify(a));
});

test('a slight colour cast is taken off; a change of colour he asked for is not', async () => {
  const { colourShift } = await load();
  const o = draw(300, 200);
  assert.deepEqual(colourShift(o, draw(300, 200, undefined, [6, -4, 3]), 300, 200).map((v) => Math.round(v)), [-6, 4, -3]);
  assert.deepEqual(colourShift(o, draw(300, 200, undefined, [60, 0, -50]), 300, 200), [0, 0, 0]);
});

test('the edit meets the original at the edge with no step, and is whole inside', async () => {
  const { patch, featherOf } = await load();
  const w = 200, h = 150, o = draw(w, h), e = new Uint8ClampedArray(w * h * 4).fill(255);
  const px = (p, x, y) => [...p.slice((y * w + x) * 4, (y * w + x) * 4 + 3)];
  const { out } = patch(o, e, w, h);
  for (let x = 0; x < w; x++) for (const y of [0, h - 1]) assert.deepEqual(px(out, x, y), px(o, x, y));
  for (let y = 0; y < h; y++) for (const x of [0, w - 1]) assert.deepEqual(px(out, x, y), px(o, x, y));
  const f = featherOf(w, h);
  assert.deepEqual(px(out, f, f), [255, 255, 255]);
  // On the photo's own edge there is nothing to blend into.
  const side = patch(o, e, w, h, { left: true, top: true }).out;
  assert.deepEqual(px(side, 0, 0), [255, 255, 255]);
  assert.deepEqual(px(side, w - 1, 50), px(o, w - 1, 50));
});

test('with a drawn shape only what is inside it changes, and it meets the photo at its line', async () => {
  const { patch, featherOf } = await load();
  const w = 240, h = 200, o = draw(w, h), inside = new Uint8Array(w * h), e = new Uint8ClampedArray(w * h * 4).fill(255);
  const away = (x, y) => Math.hypot(x - 120, y - 100);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (away(x, y) < 80) { inside[y * w + x] = 1; e.set([200, 20, 20, 255], (y * w + x) * 4); }
  const { out } = patch(o, e, w, h, {}, inside), f = featherOf(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, d = 80 - away(x, y), at = `${x},${y}`;
    if (!inside[i / 4]) assert.deepEqual([...out.slice(i, i + 4)], [...o.slice(i, i + 4)], at);
    else if (d > f * 1.15 + 3) assert.deepEqual([...out.slice(i, i + 3)], [200, 20, 20], at);
    else if (d < 1) assert.ok(Math.abs(out[i] - o[i]) < 12, `${at}: a step at the line`);
  }
});

test('a shape that runs to the photo\'s own edge is whole there', async () => {
  const { depthOf } = await load();
  const all = new Uint8Array(50 * 40).fill(1), at = (d, x, y) => d[y * 50 + x];
  const shut = depthOf(all, 50, 40), open = depthOf(all, 50, 40, { left: true });
  assert.deepEqual([at(shut, 0, 20), at(shut, 9, 20), at(shut, 49, 20)], [1, 10, 1]);
  assert.equal(at(open, 0, 20), 20, 'from the left the nearest edge is the top');
  assert.equal(at(open, 49, 20), 1);
});

test('several parts share one sheet: in order, at one scale, apart, in a shape the model keeps', async () => {
  const { layout, sendPlan, LONG, MAX_RATIO } = await load();
  const one = sendPlan(750, 580);
  assert.deepEqual(layout([{ w: 750, h: 580 }]), { W: one.W, H: one.H, at: [{ x: 0, y: 0, w: one.w, h: one.h }] }, 'one part has the picture to itself');
  for (const parts of [[[300, 300], [300, 300]], [[2000, 100], [1800, 90]], [[90, 1500], [80, 1400], [100, 900]], [[400, 300], [120, 500], [900, 200], [64, 64], [500, 500], [300, 100]]]) {
    const p = layout(parts.map(([w, h]) => ({ w, h }))), k = p.at[0].w / parts[0][0];
    assert.equal(Math.max(p.W, p.H), LONG);
    assert.ok(Math.max(p.W / p.H, p.H / p.W) < MAX_RATIO + 0.02, `${p.W}x${p.H}`);
    p.at.forEach((a, i) => {
      assert.ok(Math.abs(a.w - parts[i][0] * k) < 2 && Math.abs(a.h - parts[i][1] * k) < 2, 'one scale');
      assert.ok(a.x > 0 && a.y > 0 && a.x + a.w < p.W && a.y + a.h < p.H, 'on the sheet');
      p.at.slice(i + 1).forEach((b) => {
        assert.ok(b.x >= a.x + a.w + 10 || b.y >= a.y + a.h + 10, 'later ones are to the right or below, with a gap');
      });
    });
  }
  const far = layout([{ w: 300, h: 300 }, { w: 300, h: 300 }]);
  assert.ok(far.at[0].w > 600, 'two small parts are sent enlarged, however far apart they are');
});

test('a cover the model left black gives the photo back; one it filled in is part of the edit', async () => {
  const { patch } = await load();
  const w = 300, h = 200, o = draw(w, h), hidden = new Uint8Array(w * h);
  const at = (p, x, y) => [...p.slice((y * w + x) * 4, (y * w + x) * 4 + 3)];
  const fill = (n, x0, y0) => { for (let y = y0; y < y0 + 60; y++) for (let x = x0; x < x0 + 60; x++) hidden[y * w + x] = n; };
  fill(1, 40, 70); fill(2, 200, 70);
  const e = block(block(block(draw(w, h), w, 40, 70, 100, 130, [4, 3, 5, 255]), w, 200, 70, 260, 130, [30, 180, 220, 255]), w, 130, 80, 170, 120, [250, 120, 10, 255]);
  const { out, left } = patch(o, e, w, h, {}, null, hidden);
  assert.deepEqual(left, [1]);
  for (let y = 70; y < 130; y++) for (let x = 40; x < 100; x++) assert.deepEqual(at(out, x, y), at(o, x, y), `${x},${y}`);
  for (let y = 60; y < 140; y++) for (let x = 30; x < 110; x++) assert.ok(Math.abs(at(out, x, y)[0] - at(o, x, y)[0]) < 6, `no dark rim: ${x},${y}`);
  assert.deepEqual(at(out, 230, 100), [30, 180, 220], 'the filled one');
  assert.deepEqual(at(out, 150, 100), [250, 120, 10], 'the edit between them');
});
