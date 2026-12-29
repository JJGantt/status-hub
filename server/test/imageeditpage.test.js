'use strict';
// The /image-edit page in a real browser, by touch, with a photo the size a phone takes: only the box is sent, what
// comes back lands in the box and nowhere else, every control answers at once, and the saved file keeps every pixel.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const zlib = require('node:zlib');
const express = require('express');
const { fakeSide } = require('./imageeditfake');
const { opts, sleep, cdp, holding, js, touch, middle, tap, open, close } = require('./phonepage');

const W = 4032, H = 3024;
let side, answerWith = null, sent = [];

function crc(b) { let c, r = ~0; for (const x of b) { c = (r ^ x) & 255; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; r = (r >>> 8) ^ c; } return ~r >>> 0; }
function png(w, h, rgb) {
  const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]), o = Buffer.alloc(b.length + 8); o.writeUInt32BE(d.length); b.copy(o, 4); o.writeUInt32BE(crc(b), b.length + 4); return o; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const line = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(w).fill(Buffer.from(rgb)))]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(h).fill(line)))), chunk('IEND', Buffer.alloc(0))]);
}
function jpegSize(b) { for (let i = 2; ;) { const m = b[i + 1], n = b.readUInt16BE(i + 2); if (m >= 0xc0 && m <= 0xc3) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; i += 2 + n; } }

async function until(expression, what, tries = 200) {
  for (let i = 0; i < tries; i++) { if (await js(expression)) return; await sleep(50); }
  assert.fail(`never happened: ${what}: ${await js('document.body.innerText')}`);
}

before(async () => {
  if (opts.skip) return;
  const app = express();
  app.get('/image-edit', (q, r) => r.sendFile(path.join(__dirname, '../public/image-edit.html')));
  app.post('/api/clientlog', express.json({ type: () => true }), (q, r) => { (side.logs = side.logs || []).push(q.body); r.end(); });
  app.get('/healthz', (q, r) => r.send('ok 0000000'));
  app.use(express.static(path.join(__dirname, '../public')));
  side = await fakeSide(app);
  side.onAsk = (name) => {
    if (!name.endsWith('-in.jpg')) return;
    const bytes = side.files[name].bytes, id = name.replace('-in.jpg', '');
    sent.push(jpegSize(bytes));
    if (!answerWith) return;
    const [w, h] = sent.at(-1), how = answerWith;
    setTimeout(async () => {
      if (how.ok) side.files[`${id}-out.png`] = { bytes: how.make ? await how.make(name) : png(Math.round(w * 0.9), Math.round(h * 0.9), how.rgb), created_at: new Date().toISOString() };
      side.answer(id, how);
    }, 60);
  };
  await open(side, '',
    '/image-edit', '!!document.body && !!document.body.style.height');
  // A photo with noise, so any re-encoding or resampling of it would show.
  await js(`(async () => {
    const c = document.createElement('canvas'); c.width = ${W}; c.height = ${H};
    const x = c.getContext('2d'), d = x.createImageData(${W}, ${H}), u = new Uint32Array(d.data.buffer);
    let s = 1; for (let i = 0; i < u.length; i++) { s = (s * 1103515245 + 12345) >>> 0; u[i] = 0xff000000 | (0x404040 + ((s >> 9) & 0x3f3f3f)); }
    x.putImageData(d, 0, 0);
    window.__orig = u;
    const f = new File([await new Promise((r) => c.toBlob(r, 'image/png'))], 'beach.png', { type: 'image/png' });
    const t = new DataTransfer(); t.items.add(f);
    const i = document.getElementById('file'); i.files = t.files; i.dispatchEvent(new Event('change'));
  })()`);
  await until(`!document.getElementById('photo').hidden`, 'the photo', 600);
});
after(async () => { if (opts.skip) return; await close(); await side.close(); });

const box = () => js(`(() => { const e = document.querySelector('.sel'); if (!e || !e.checkVisibility()) return null; const s = e.getBoundingClientRect(); return { x: s.x, y: s.y, w: s.width, h: s.height }; })()`);
// The finger rests before it lifts, as one placing a box does: Chrome on Linux takes a lift at full speed for a fling, and
// the next tap for the one that stops it, which gets no click.
async function drag(x0, y0, x1, y1) {
  await touch('touchStart', x0, y0);
  for (let i = 1; i <= 5; i++) await touch('touchMove', x0 + (x1 - x0) * i / 5, y0 + (y1 - y0) * i / 5);
  await sleep(150);
  await touch('touchMove', x1, y1);
  await touch('touchEnd');
}
const type = (t) => js(`(() => { const w = document.getElementById('words'); w.value = ${JSON.stringify(t)}; w.dispatchEvent(new Event('input')); })()`);
/** ms from a press on `sel` to `shows`, by the page's own changes: a headless Chrome's frames can be 130 ms apart on an empty page. */
async function took(sel, shows) {
  await js(`void (window.__t = new Promise((done, no) => { let t0 = 0;
    const o = new MutationObserver(() => { if (t0 && (${shows})) { o.disconnect(); done(performance.now() - t0); } });
    document.addEventListener('pointerup', () => { t0 = performance.now(); }, { once: true, capture: true });
    o.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(() => no(new Error('nothing showed: ' + ${JSON.stringify(shows)})), 3000); }))`);
  await tap(sel);
  return js('window.__t');
}
const quick = (ms, what) => assert.ok(ms <= 100, `${what} took ${Math.round(ms)} ms`);
/** Photo pixels that differ from the original: how many, and the rectangle they are in. */
const changed = () => js(`(() => {
  const d = new Uint32Array(document.getElementById('full').getContext('2d').getImageData(0, 0, ${W}, ${H}).data.buffer), o = window.__orig;
  let n = 0, l = 1e9, t = 1e9, r = -1, b = -1;
  for (let i = 0; i < d.length; i++) if (d[i] !== o[i]) { n++; const x = i % ${W}, y = (i / ${W}) | 0; if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y; }
  return { n, l, t, r, b };
})()`);
const mid = async () => middle('#photo');

test('a drag draws the box, its handles size it, and its inside moves it', opts, async () => {
  assert.equal(await js(`document.getElementById('go').disabled`), true);
  const c = await mid();
  await drag(c.x - 60, c.y - 40, c.x + 60, c.y + 40);
  const a = await box();
  assert.ok(Math.abs(a.w - 120) < 5 && Math.abs(a.h - 80) < 5, JSON.stringify(a));
  await drag(a.x + a.w, a.y + a.h, a.x + a.w + 30, a.y + a.h + 20);
  const b = await box();
  assert.ok(Math.abs(b.w - 150) < 6 && Math.abs(b.h - 100) < 6 && Math.abs(b.x - a.x) < 2, JSON.stringify(b));
  await drag(b.x + b.w / 2, b.y + b.h / 2, b.x + b.w / 2 - 40, b.y + b.h / 2 - 10);
  const d = await box();
  assert.ok(Math.abs(d.x - (b.x - 40)) < 3 && Math.abs(d.w - b.w) < 3, JSON.stringify(d));
  assert.equal(await js(`document.getElementById('go').disabled`), true, 'no words yet');
  await type('a red door');
  assert.equal(await js(`document.getElementById('go').disabled`), false);
});

test('Apply answers at once with the hub silent, and Stop ends the wait at once', opts, async () => {
  answerWith = null;
  quick(await took('#go', `document.querySelector('#go .spin') && document.getElementById('stage').classList.contains('busy')`), 'Apply');
  for (let i = 0; !sent.length && i < 100; i++) await sleep(50);
  quick(await took('#go', `document.getElementById('go').textContent === 'Apply'`), 'Stop');
  for (let i = 0; i < 3; i++) await tap('#go');
  assert.equal(await js(`document.getElementById('stage').classList.contains('busy')`), true, 'three quick presses: on, off, on');
  await tap('#go');
  assert.equal(await js(`document.getElementById('stage').classList.contains('busy')`), false);
  assert.equal((await changed()).n, 0);
});

test('only the box is sent, in its own shape, and only the box changes', opts, async () => {
  sent = [];
  answerWith = { ok: true, rgb: [220, 30, 200] };
  const b = await box(), p = await js(`(() => { const r = document.getElementById('photo').getBoundingClientRect(); return { x: r.x, y: r.y, k: ${W} / r.width }; })()`);
  const long = await holding(async () => {
    await tap('#go');
    await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place');
  });
  assert.ok(Math.abs(sent[0][0] / sent[0][1] - b.w / b.h) < 0.03, JSON.stringify([sent, b]));
  assert.equal(Math.max(...sent[0]), 1536);
  const d = await changed();
  const at = { l: (b.x - p.x) * p.k, t: (b.y - p.y) * p.k, r: (b.x + b.w - p.x) * p.k, b: (b.y + b.h - p.y) * p.k };
  for (const s of ['l', 't']) assert.ok(d[s] >= at[s] - 1 && d[s] < at[s] + 12, `${s}: ${JSON.stringify([d, at])}`);
  for (const s of ['r', 'b']) assert.ok(d[s] <= at[s] + 1 && d[s] > at[s] - 12, `${s}: ${JSON.stringify([d, at])}`);
  assert.ok(d.n > 0.9 * (d.r - d.l) * (d.b - d.t));
  const layer = await js(`(() => { const e = document.querySelector('#edits img').getBoundingClientRect(); return { x: e.x, y: e.y, w: e.width, h: e.height }; })()`);
  for (const k of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(layer[k] - b[k]) < 1, `on screen: ${JSON.stringify([layer, b])}`);
  assert.deepEqual(long, [], 'nothing held the page over 50 ms');
});

test('Before shows the photo as it was only while held', opts, async () => {
  const p = await middle('#before'), hidden = `getComputedStyle(document.getElementById('edits')).visibility === 'hidden'`;
  await touch('touchStart', p.x, p.y);
  await until(hidden, 'the original');
  await touch('touchEnd');
  await until(`!(${hidden})`, 'the edit again');
});

/** Presses Save: the file's name and size, and whether every pixel of it is the page's own copy's (and the original's). */
async function save() {
  await js('window.__saved = null');
  await js(`HTMLAnchorElement.prototype.click = function () { window.__saved = { name: this.download, url: this.href }; }; Object.defineProperty(navigator, 'canShare', { value: () => false, configurable: true }); 0`);
  quick(await took('#save', `document.querySelector('#save .spin') || window.__saved`), 'Save');
  await until('!!window.__saved', 'the file', 600);
  return js(`(async () => {
    const b = await createImageBitmap(await (await fetch(window.__saved.url)).blob());
    const c = new OffscreenCanvas(b.width, b.height), x = c.getContext('2d'); x.drawImage(b, 0, 0);
    const a = new Uint32Array(x.getImageData(0, 0, b.width, b.height).data.buffer), d = new Uint32Array(document.getElementById('full').getContext('2d').getImageData(0, 0, ${W}, ${H}).data.buffer);
    return [window.__saved.name, b.width, b.height, a.every((v, i) => v === d[i]), a.every((v, i) => v === window.__orig[i])];
  })()`);
}

test('the saved file is the photo at its full size with every pixel kept', opts, async () => {
  assert.deepEqual(await save(), ['beach-edit.png', W, H, true, false]);
});

test('Undo puts every pixel back at once, with the box where it was', opts, async () => {
  quick(await took('#undo', `document.getElementById('undo').disabled`), 'Undo');
  assert.equal((await changed()).n, 0);
  assert.equal(await js(`document.getElementById('edits').childElementCount`), 0);
  assert.ok(await box());
});

test('a long thin box is sent in a shape the model keeps', opts, async () => {
  const c = await mid();
  await drag(20, c.y - 90, 21, c.y - 90);     // a tap-sized drag outside the box leaves it alone
  await tap('.sel button');
  assert.equal(await box(), null);
  await drag(c.x - 150, c.y - 60, c.x + 150, c.y - 40);
  sent = [];
  await tap('#go');
  await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place');
  assert.ok(sent[0][0] / sent[0][1] < 3, JSON.stringify(sent));
  const d = await changed();
  assert.ok((d.r - d.l) / (d.b - d.t) > 10, JSON.stringify(d));
  await tap('#undo');
});

test('an edit that ends without a picture says why and changes nothing', opts, async () => {
  const noCredits = side.openai;
  for (const [how, text] of [[{ ok: false, code: 'limit', resets_at: new Date(Date.now() + 1000).toISOString() }, /^Image limit · [^·]+$/], [{ ok: false, code: 'limit', resets_at: new Date(Date.now() + 1000).toISOString(), said: 'No API credits' }, /^Image limit · [^·]+ · No API credits$/],
    [{ ok: false, code: 'refused' }, /^Refused$/],
    [{ ok: false, code: 'refused', stage: 'input', categories: ['sexual', 'self-harm'] }, /^Refused · Request · sexual, self harm$/],
    [{ ok: false, code: 'refused', stage: 'output', categories: ['other'] }, /^Refused · Result · other$/], [{ ok: false, said: 'I can not make that.' }, /^Failed · I can not make that\.$/], [{ ok: false }, /^Failed$/]]) {
    side.openai = how.said ? noCredits : () => new Response('down', { status: 500 });   // what the API says once the plan is used up
    answerWith = how;
    await tap('#go');
    await until(`!document.getElementById('err').hidden && document.getElementById('go').textContent === 'Apply'`, String(text));
    assert.match(await js(`document.getElementById('err').textContent`), text);
  }
  assert.equal((await changed()).n, 0);
  assert.equal(await js(`document.getElementById('words').value`), 'a red door', 'his words are still there');
});

test('two fingers zoom the photo and leave the box on its place in it', opts, async () => {
  const c = await mid(), w0 = (await box()).w;
  const two = (d) => cdp('Input.dispatchTouchEvent', { type: d.type, touchPoints: d.g ? [{ x: c.x - d.g, y: c.y, id: 1 }, { x: c.x + d.g, y: c.y, id: 2 }] : [] });
  await two({ type: 'touchStart', g: 40 });
  for (const g of [50, 65, 80]) await two({ type: 'touchMove', g });
  await two({ type: 'touchEnd' });
  assert.ok(Math.abs((await box()).w / w0 - 2) < 0.1, `${(await box()).w} / ${w0}`);
});

test('zoomed in, what shows is the photo itself', opts, async () => {
  const near = `document.getElementById('photo').classList.contains('near') && getComputedStyle(document.querySelector('#photo img')).display !== 'none'`;
  assert.equal(await js(near), false);
  const c = await mid();
  await js(`document.getElementById('stage').dispatchEvent(new WheelEvent('wheel', { deltaY: -300, ctrlKey: true, clientX: ${c.x}, clientY: ${c.y}, bubbles: true, cancelable: true })); 0`);
  assert.equal(await js(near), true);
});

/** The bytes of picture `name` as [r, g, b] at points given as fractions of it. */
const colours = (name, points) => js(`(async () => {
  const b = await createImageBitmap(new Blob([Uint8Array.from(atob('${side.files[name].bytes.toString('base64')}'), (c) => c.charCodeAt(0))]));
  const x = new OffscreenCanvas(b.width, b.height).getContext('2d'); x.drawImage(b, 0, 0);
  return ${JSON.stringify(points)}.map(([u, v]) => [...x.getImageData(Math.floor(u * (b.width - 1)), Math.floor(v * (b.height - 1)), 1, 1).data].slice(0, 3));
})()`);
const addRefs = (...colors) => js(`(async () => {
  const t = new DataTransfer();
  for (const color of ${JSON.stringify(colors)}) {
    const c = new OffscreenCanvas(3000, 2000), x = c.getContext('2d'); x.fillStyle = color; x.fillRect(0, 0, 3000, 2000);
    t.items.add(new File([await c.convertToBlob({ type: 'image/jpeg' })], color + '.jpg', { type: 'image/jpeg' }));
  }
  const i = document.getElementById('reffile'); i.files = t.files; i.dispatchEvent(new Event('change'));
})()`);
const numbers = () => js(`[...document.querySelectorAll('.ref b')].map((b) => b.textContent)`);

test('reference photos show their numbers at once, and go with the edit under those numbers', opts, async () => {
  await js(`document.getElementById('undo').click()`);
  const t = await js(`(() => new Promise((done) => {
    const c = document.createElement('canvas'); c.width = c.height = 40;
    c.toBlob((b) => { const t = new DataTransfer(); t.items.add(new File([b], 'a.png', { type: 'image/png' }));
      const i = document.getElementById('reffile'), t0 = performance.now(); i.files = t.files; i.dispatchEvent(new Event('change'));
      done([performance.now() - t0, document.querySelectorAll('.ref b').length]); });
  }))()`);
  quick(t[0], 'a reference photo');
  assert.equal(t[1], 1);
  await addRefs('red', 'blue', 'lime', 'black');   // the strip's first tile is the photo itself, with no number
  assert.deepEqual(await numbers(), ['1', '2', '3', '4'], 'four at most');
  assert.equal(await js(`document.getElementById('refb').hidden`), true);
  await until(`document.querySelectorAll('.ref img').length === 4`, 'the thumbnails');
  quick(await took('.ref:nth-child(2) button', `document.querySelectorAll('.ref b').length === 3`), 'removing one');
  assert.deepEqual(await numbers(), ['2', '3', '4'], 'the others keep their numbers');
  await tap('.ref:nth-child(4) button');
  sent = []; answerWith = { ok: true, rgb: [10, 200, 30] };
  await tap('#go');
  await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place');
  const { args } = side.rows.at(-1);
  assert.deepEqual(args.refs.map((r) => r.slice(37)), ['ref2.jpg', 'ref3.jpg']);
  const [red] = await colours(args.refs[0], [[0.5, 0.5]]), [blue] = await colours(args.refs[1], [[0.5, 0.5]]);
  assert.ok(red[0] > 240 && red[2] < 20 && blue[2] > 240 && blue[0] < 20, JSON.stringify([red, blue]));
  assert.deepEqual(jpegSize(side.files[args.refs[0]].bytes), [1536, 1024]);
  assert.deepEqual(await numbers(), ['2', '3'], 'they stay for the next edit');
  await js(`document.getElementById('undo').click()`);
  assert.equal((await changed()).n, 0);
});

test('the lasso sends the piece on white, and changes only what is inside the line', opts, async () => {
  const on = `document.getElementById('lasso').getAttribute('aria-pressed')`;
  quick(await took('#lasso', `${on} === 'true'`), 'Lasso');
  for (let i = 0; i < 2; i++) await tap('#lasso');
  assert.equal(await js(on), 'true');
  await js(`document.getElementById('stage').dispatchEvent(new WheelEvent('wheel', { deltaY: 3000, ctrlKey: true, clientX: 200, clientY: 300, bubbles: true, cancelable: true }))`);
  await tap('.sel button');
  const c = await mid(), R = 70, at = (i) => [c.x + R * Math.cos(i * Math.PI / 12), c.y + R * Math.sin(i * Math.PI / 12)];
  await touch('touchStart', ...at(0));
  for (let i = 1; i < 24; i++) await touch('touchMove', ...at(i));
  await sleep(150);
  await touch('touchEnd');
  assert.equal(await js(`document.getElementById('loop').hasAttribute('hidden')`), false);
  assert.equal(await js(`document.querySelectorAll('.sel').length === 1 && document.querySelector('.sel').classList.contains('line')`), true);
  sent = []; answerWith = { ok: true, rgb: [220, 30, 200] };
  const held = await holding(async () => {
    await tap('#go');
    await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place');
  });
  assert.deepEqual(held, [], 'nothing held the page over 50 ms');
  const { args } = side.rows.at(-1);
  assert.match(args.prompt, /hand-drawn line/);
  const [tl, br, middleOf] = await colours(args.input, [[0.02, 0.02], [0.98, 0.98], [0.5, 0.5]]);
  assert.ok(Math.min(...tl, ...br) > 250, `white outside: ${JSON.stringify([tl, br])}`);
  assert.ok(Math.max(...middleOf) < 160, `the photo inside: ${middleOf}`);
  // Round the middle of the photo: nothing past the line has moved, and well inside it everything has.
  const k = await js(`${W} / document.getElementById('photo').getBoundingClientRect().width`);
  const [outside, still] = await js(`(() => {
    const d = new Uint32Array(document.getElementById('full').getContext('2d').getImageData(0, 0, ${W}, ${H}).data.buffer), o = window.__orig;
    let out = 0, still = 0;
    for (let i = 0; i < d.length; i++) { const r = Math.hypot(i % ${W} - ${W / 2}, ((i / ${W}) | 0) - ${H / 2}); if (r > ${R * k + 4}) out += d[i] !== o[i]; else if (r < ${R * k * 0.85}) still += d[i] === o[i]; }
    return [out, still];
  })()`);
  assert.equal(outside, 0);
  assert.equal(still, 0);
  await js(`document.getElementById('undo').click()`);
  await restored();
  assert.equal(await js(`document.getElementById('loop').hasAttribute('hidden')`), false, 'the line is back');
});

const parts = () => js(`[...document.querySelectorAll('.sel')].map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, n: e.querySelector('b').hidden ? '' : e.querySelector('b').textContent }; })`);

test('several parts are numbered, sent as one sheet, and each changes in its own place and nowhere else', opts, async () => {
  await tap('#lasso');
  await tap('.sel button');
  const c = await mid();
  await drag(c.x - 150, c.y - 90, c.x - 90, c.y - 40);
  assert.deepEqual((await parts()).map((p) => p.n), [''], 'one has no number');
  await drag(c.x + 60, c.y + 30, c.x + 150, c.y + 90);
  await drag(c.x - 100, c.y + 50, c.x - 50, c.y + 95);
  assert.deepEqual((await parts()).map((p) => p.n), ['1', '2', '3']);
  quick(await took('.sel:nth-child(2) button', `document.querySelectorAll('.sel').length === 2`), 'removing a part');
  await drag(c.x + 60, c.y - 90, c.x + 150, c.y - 30);
  const on = await parts();
  assert.deepEqual(on.map((p) => p.n), ['1', '2', '3']);
  const p = await js(`(() => { const r = document.getElementById('photo').getBoundingClientRect(); return { x: r.x, y: r.y, k: ${W} / r.width }; })()`);
  sent = []; answerWith = { ok: true, rgb: [220, 30, 200] };
  const asked = side.rows.length;
  const held = await holding(async () => {
    await tap('#go');
    await until(`document.getElementById('stage').classList.contains('done')`, 'the edits in place');
  });
  assert.deepEqual(held, [], 'nothing held the page over 50 ms');
  assert.equal(side.rows.length, asked + 1, 'one edit for all of them');
  assert.match(side.rows.at(-1).args.prompt, /sheet of 3 parts/);
  const [corner] = await colours(side.rows.at(-1).args.input, [[0.005, 0.005]]);
  assert.ok(Math.min(...corner) > 250, `white round them: ${corner}`);
  const rects = on.map((r) => [(r.x - p.x) * p.k, (r.y - p.y) * p.k, (r.x + r.w - p.x) * p.k, (r.y + r.h - p.y) * p.k]);
  const [outside, inside] = await js(`(() => {
    const d = new Uint32Array(document.getElementById('full').getContext('2d').getImageData(0, 0, ${W}, ${H}).data.buffer), o = window.__orig, rects = ${JSON.stringify(rects)};
    let out = 0; const n = rects.map(() => 0);
    for (let i = 0; i < d.length; i++) if (d[i] !== o[i]) { const x = i % ${W}, y = (i / ${W}) | 0, at = rects.findIndex(([l, t, r, b]) => x >= l - 2 && x <= r + 2 && y >= t - 2 && y <= b + 2); if (at < 0) out++; else n[at]++; }
    return [out, n.map((v, i) => v / ((rects[i][2] - rects[i][0]) * (rects[i][3] - rects[i][1])))];
  })()`);
  assert.equal(outside, 0);
  assert.ok(inside.every((v) => v > 0.85), JSON.stringify(inside));
  quick(await took('#undo', `document.getElementById('undo').disabled`), 'Undo');
  assert.equal((await changed()).n, 0, 'one Undo takes them all back');
  assert.equal((await parts()).length, 3, 'and they are marked again');
});

test('parts that overlap keep both edits, and Undo still puts every pixel back', opts, async () => {
  for (let i = 0; i < 3; i++) await tap('.sel button');
  const c = await mid();
  await drag(c.x - 140, c.y - 80, c.x - 40, c.y);
  await drag(c.x + 40, c.y - 40, c.x + 140, c.y + 40);
  await drag(c.x + 90, c.y, c.x - 20, c.y);    // the second, moved over the first's side
  const [a, b] = await parts();
  assert.ok(b.x < a.x + a.w - 20, JSON.stringify([a, b]));
  answerWith = { ok: true, rgb: [220, 30, 200] };
  await tap('#go');
  await until(`document.getElementById('stage').classList.contains('done')`, 'the edits in place');
  const p = await js(`(() => { const r = document.getElementById('photo').getBoundingClientRect(); return { x: r.x, y: r.y, k: ${W} / r.width }; })()`);
  // Just inside the second's left side, where it fades into what is under it: the first's edit, not the photo.
  const x = Math.round((b.x - p.x) * p.k) + 3, y = Math.round((a.y + a.h - 15 - p.y) * p.k);
  const seam = await js(`[...document.getElementById('full').getContext('2d').getImageData(${x}, ${y}, 1, 1).data]`);
  assert.ok(seam[0] > 190 && seam[1] < 60, String(seam));
  await tap('#undo');
  assert.equal((await changed()).n, 0);
});

test('a reference opens on a tap, and with parts marked on it only those are sent', opts, async () => {
  quick(await took('.ref:nth-child(2)', `document.querySelector('.ref:nth-child(2)').getAttribute('aria-pressed') === 'true' && !document.getElementById('refphoto').hidden && document.getElementById('photo').hidden`), 'opening a reference');
  assert.equal((await parts()).length, 0, 'the photo\'s marks are not shown on it');
  const r = await middle('#refphoto');
  await drag(r.x - 120, r.y - 60, r.x - 40, r.y + 20);
  await drag(r.x + 30, r.y - 60, r.x + 110, r.y + 20);
  assert.equal((await parts()).length, 2);
  quick(await took('.ref:nth-child(1)', `!document.getElementById('photo').hidden && document.getElementById('refphoto').hidden`), 'back to the photo');
  assert.ok((await parts()).length >= 1);
  await tap('.ref:nth-child(2)');
  assert.equal((await parts()).length, 2, 'they are kept');
  answerWith = { ok: true, rgb: [10, 200, 30] };
  await tap('#go');
  assert.equal(await js(`document.getElementById('photo').hidden`), false, 'Apply shows the photo');
  await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place');
  const { args } = side.rows.at(-1);
  assert.match(args.prompt, /Attached image 2 is reference image 2: 2 parts cut out of one photo.*Attached image 3 is reference image 3\./);
  // Two squares are stacked, one above the other.
  const [corner, part] = await colours(args.refs[0], [[0.005, 0.5], [0.5, 0.25]]);
  assert.ok(Math.min(...corner) > 250 && part[0] > 240 && part[1] < 20, JSON.stringify([corner, part]));
  await tap('#undo');
  assert.equal((await changed()).n, 0);
});

// The fake model: what it was sent, with every pixel that is not black painted `rgb`, and the black left or painted too.
// It paints in a worker of its own: on the page's thread its work would count as the page held up by the edit.
const model = (rgb, fill) => async (input) => {
  const b64 = side.files[input].bytes.toString('base64');
  return Buffer.from(await js(`new Promise((done, no) => {
    const paint = async ({ data: { b64, rgb, fill } }) => {
      const b = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
      const c = new OffscreenCanvas(b.width, b.height), x = c.getContext('2d'); x.drawImage(b, 0, 0);
      const d = x.getImageData(0, 0, b.width, b.height);
      for (let i = 0; i < d.data.length; i += 4) if (fill || d.data[i] > 40) d.data.set(rgb, i);
      x.putImageData(d, 0, 0);
      const u = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
      let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); postMessage(btoa(s));
    };
    const w = new Worker(URL.createObjectURL(new Blob(['onmessage = ' + paint])));
    w.onmessage = (e) => { w.terminate(); done(e.data); };
    w.onerror = (e) => no(new Error('the fake model failed: ' + e.message));
    w.postMessage({ b64: '${b64}', rgb: ${JSON.stringify(rgb)}, fill: ${!!fill} });
  })`), 'base64');
};
const photoAt = () => js(`(() => { const r = document.getElementById('photo').getBoundingClientRect(); return { x: r.x, y: r.y, k: ${W} / r.width }; })()`);
/** How much of a rectangle on screen, shrunk by `by` photo pixels, still is the photo's own: 0 to 1. */
const own = async (r, by) => {
  const p = await photoAt(), [l, t, w, h] = [(r.x - p.x) * p.k + by, (r.y - p.y) * p.k + by, r.w * p.k - 2 * by, r.h * p.k - 2 * by].map(Math.round);
  return js(`(() => { const d = new Uint32Array(document.getElementById('full').getContext('2d').getImageData(${l}, ${t}, ${w}, ${h}).data.buffer); let n = 0;
    for (let i = 0; i < d.length; i++) n += d[i] === window.__orig[(${t} + ((i / ${w}) | 0)) * ${W} + ${l} + i % ${w}]; return n / d.length; })()`);
};

/** Every pixel is the photo's again: a big part is painted back in strips, so not all at once. */
async function restored() {
  for (let i = 0; i < 100 && (await changed()).n; i++) await sleep(50);
  assert.equal((await changed()).n, 0);
}

test('with only a blackout the whole photo is sent with it black, and what was under it comes back', opts, async () => {
  while (await box()) await tap('.sel button');
  assert.equal(await js(`document.getElementById('go').disabled`), true);
  const on = `document.getElementById('black').getAttribute('aria-pressed')`;
  quick(await took('#black', `${on} === 'true'`), 'Black out');
  for (let i = 0; i < 2; i++) await tap('#black');
  assert.equal(await js(on), 'true');
  const c = await mid();
  await drag(c.x - 60, c.y - 50, c.x + 60, c.y + 50);
  const cover = await box();
  assert.equal(await js(`document.querySelectorAll('#blacks path').length`), 1);
  assert.equal(await js(`document.getElementById('go').disabled`), false);
  sent = []; answerWith = { ok: true, make: model([220, 30, 200, 255]) };
  await js(`window.__given = [];
    { const post = Worker.prototype.postMessage; Worker.prototype.postMessage = function (m, t) { if (m.data instanceof ArrayBuffer) window.__given.push(m.data.byteLength); return post.call(this, m, t); }; }`);
  const held = await holding(async () => {
    await tap('#go');
    await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place', 600);
  });
  // The time is only as good as the machine; that no one step carries the whole photo holds on all of them.
  const most = await js('Math.max(...window.__given)');
  assert.ok(most > 0 && most <= 8.1e6, `the worker is given the photo in strips: ${most} bytes in one`);
  // Every canvas on screen is copied whole for each frame that changes, so an edit's layer must not be one.
  assert.deepEqual(await js(`[...document.getElementById('edits').children].map((e) => [e.tagName, e.naturalWidth, e.naturalHeight])`), [['IMG', W, H]]);
  assert.deepEqual(held, [], 'a whole photo is put in without holding the page over 50 ms');
  assert.deepEqual(sent.at(-1), [1536, 1152], 'all of it');
  const { args } = side.rows.at(-1), [under, beside] = await colours(args.input, [[0.5, 0.5], [0.1, 0.1]]);
  assert.ok(Math.max(...under) < 6 && Math.min(...beside) > 50, JSON.stringify([under, beside]));
  assert.match(args.prompt, /solid black shapes/);
  assert.equal(await own(cover, 6), 1, 'every pixel under the cover is the photo\'s');
  assert.ok(await own({ x: cover.x - 60, y: cover.y, w: 40, h: 60 }, 0) < 0.01, 'the rest is the edit');
  quick(await took('#undo', `document.getElementById('undo').disabled`), 'Undo');
  await restored();
  assert.equal(await js(`document.querySelectorAll('#blacks path').length`), 1, 'it is marked again');
});

test('Save pressed while a whole photo is still being put back holds all of it', opts, async () => {
  for (const rgb of [[220, 30, 200, 255], [10, 200, 30, 255]]) {
    answerWith = { ok: true, make: model(rgb) };
    await tap('#go');
    await until(`document.getElementById('stage').classList.contains('busy')`, 'the edit asked for');
    await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place', 600);
  }
  await js(`document.getElementById('undo').click()`);
  assert.deepEqual((await save()).slice(1), [W, H, true, false], 'the first edit, whole');
  await tap('#undo');
  await restored();
});

test('a black lasso inside a part goes with that part, and one the model fills in is kept', opts, async () => {
  await tap('.sel button');
  await tap('#black');                        // off: a part to send
  const c = await mid();
  await drag(c.x - 140, c.y - 90, c.x + 140, c.y + 90);
  await tap('#black'); await tap('#lasso');   // a black line drawn inside it, without moving it
  const part = await box(), R = 40, at = (i) => [c.x + R * Math.cos(i * Math.PI / 12), c.y + R * Math.sin(i * Math.PI / 12)];
  await touch('touchStart', ...at(0));
  for (let i = 1; i < 24; i++) await touch('touchMove', ...at(i));
  await sleep(150);
  await touch('touchEnd');
  assert.deepEqual(await box(), part, 'the part stayed where it was');
  assert.deepEqual((await parts()).map((p) => p.n), ['', ''], 'a cover has no number');
  answerWith = { ok: true, make: model([10, 200, 30, 255], true) };
  await tap('#go');
  await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place');
  const { args } = side.rows.at(-1), [middleOf, inBox, corner] = await colours(args.input, [[0.5, 0.5], [0.5 - 36 / 280, 0.5 - 36 / 180], [0.05, 0.05]]);
  assert.ok(Math.max(...middleOf) < 6 && Math.min(...inBox) > 40 && Math.min(...corner) > 40, `a round cover: ${JSON.stringify([middleOf, inBox, corner])}`);
  assert.doesNotMatch(args.prompt, /sheet/);
  assert.equal(await own({ x: c.x - 25, y: c.y - 25, w: 50, h: 50 }, 0), 0, 'the filling is in the photo');
  await tap('#undo');
  await restored();
});

test('a reference with only a blackout is sent whole, with it black', opts, async () => {
  await tap('#lasso');
  await tap('.ref:nth-child(3)');
  const r = await middle('#refphoto');
  await drag(r.x - 50, r.y - 40, r.x + 50, r.y + 40);
  answerWith = { ok: true, rgb: [10, 200, 30] };
  await tap('#go');
  await until(`document.getElementById('stage').classList.contains('done')`, 'the edit in place');
  const { args } = side.rows.at(-1), [under, beside] = await colours(args.refs[1], [[0.5, 0.5], [0.1, 0.1]]);
  assert.ok(Math.max(...under) < 6 && beside[2] > 240, JSON.stringify([under, beside]));
  assert.match(args.prompt, /reference image 3\. The solid black shapes in it/);
  await tap('#undo');
  await restored();
});

test('nothing on the page failed along the way', opts, () => {
  assert.deepEqual((side.logs || []).filter((l) => l.ev === 'error'), []);
});
