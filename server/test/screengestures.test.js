'use strict';
// What his fingers do on the live Mac view (public/screen.js): the real page in a real headless Chrome,
// touched over CDP. The Mac is a stub in the page: a canvas for its picture, showing a list that scrolls as
// the `scroll` messages say, behind a stand-in for the peer connection. Skipped where no Chrome is installed.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, cdp, js, until, tap, open, close } = require('./phonepage');

const MAC = `(() => {
  const mac = window.__mac = { sent: [], at: 0, stuck: false, errors: [], stats: null, list: { x: 480, y: 240, w: 320, h: 280 } };
  const c = document.createElement('canvas'); c.width = 1280; c.height = 800;
  const g = c.getContext('2d');
  const draw = () => {
    g.fillStyle = '#fff'; g.fillRect(0, 0, 1280, 800);
    const l = mac.list; g.save(); g.beginPath(); g.rect(l.x, l.y, l.w, l.h); g.clip();
    g.fillStyle = '#ddd'; g.fillRect(l.x, l.y, l.w, l.h); g.fillStyle = '#000'; g.font = '20px sans-serif';
    for (let i = 0; i < 40; i++) g.fillText('Row number ' + i * 7919, l.x + 20, l.y + 28 + i * 40 - mac.at);
    g.restore();
  };
  setInterval(draw, 30); draw();
  mac.got = (m) => {
    mac.sent.push({ ...m, seen: performance.now() });
    const l = mac.list, x = m.x * 1280, y = m.y * 800;
    if (m.t === 'scroll' && !mac.stuck && x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + l.h) mac.at = Math.min(Math.max(mac.at - m.dy, 0), 1300);
  };
  window.RTCPeerConnection = class extends EventTarget {
    constructor() { super(); this.iceGatheringState = 'complete'; this.connectionState = 'new'; }
    addTransceiver() { return {}; }
    createDataChannel() { return this.ch = { readyState: 'open', send: (s) => { const m = JSON.parse(s); if (m.t === 'bye') this.ch.onclose && this.ch.onclose(); else mac.got(m); } }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription() {
      this.connectionState = 'connected'; this.onconnectionstatechange();
      this.ch.onmessage({ data: JSON.stringify({ t: 'display', w: 1280, h: 800 }) });
      this.ontrack({ track: c.captureStream(30).getVideoTracks()[0] });
    }
    async getStats() { return new Map(); }
    close() {}
  };
  const real = window.fetch;
  window.fetch = (u, o) => {
    const p = String(u), ok = (v) => Promise.resolve(new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } }));
    if (!p.includes('/api/screen')) return real(u, o);
    if (p.endsWith('/stats')) { mac.stats = JSON.parse(o.body); return ok({ ok: true }); }
    if (p.endsWith('/ice')) return ok({ iceServers: [] });
    return ok(o && o.method === 'POST' ? { id: 'x' } : { status: 'answered', answer: 'v=0' });
  };
  const err = console.error; console.error = (...a) => { mac.errors.push(a.join(' ')); err(...a); };
})()`;

let supa, hub;
// `n` fingers, each [x, y] on the page.
const fingers = (type, ...at) => cdp('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y], id) => ({ x, y, id })) });
// Where a point of the Mac's screen is on the page now, from the picture as it is drawn.
const onPage = (x, y) => js(`(()=>{const r=document.querySelector('.scr-video').getBoundingClientRect();return [r.x+${x}/1280*r.width,r.y+${y}/800*r.height]})()`);
const picture = () => js(`(()=>{const r=document.querySelector('.scr-video').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width}})()`);
const mac = (k) => js(`window.__mac.${k}`);
const PICTURE = `document.querySelector('.scr-veil') && !document.querySelector('.scr-veil').classList.contains('on')`;
const LIST = [640, 380];   // the middle of the Mac's list
async function swipe([x, y], dx, dy, steps = 10) {
  await fingers('touchStart', [x, y]);
  for (let i = 1; i <= steps; i++) { await fingers('touchMove', [x + dx * i / steps, y + dy * i / steps]); await sleep(12); }
  await fingers('touchEnd');
  await sleep(60);
}
async function zoomIn() {
  const [x, y] = await onPage(...LIST);
  await fingers('touchStart', [x - 20, y], [x + 20, y]);
  for (let d = 25; d <= 60; d += 5) await fingers('touchMove', [x - d, y], [x + d, y]);
  await fingers('touchEnd');
}

before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  const at = new Date(Date.now() - 60000).toISOString();
  supa.tables.desk_sessions = [{ id: 's1', claude_session_id: 'c1', status: 'resident', worker: 'desk', label: 'A session',
    started: at, active_at: at, reply_at: at, last_reply: 'done', last_prompt: 'do it' }];
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1 }, pins: [], focus: null });
  hub = await h.startHub(supa);
  await open(hub, MAC);
  await js(`window.__showPane('repos')`);
  await until(`!!document.querySelector('li.sess[data-id="s1"]')`, 'the session list');
  await sleep(700);
  await tap('li.sess[data-id="s1"]');
  await until(`!!document.querySelector('.sv-screen')`, 'the session opening');
  await tap('.sv-screen');
  await until(PICTURE, 'the picture');
});
after(async () => { await close(); if (hub) await hub.stop(); if (supa) supa.close(); });
beforeEach(async () => {
  if (!CHROME) return;
  await js(`(()=>{const m=window.__mac;m.sent=[];m.at=0;m.stuck=false;[...document.querySelectorAll('.scr .ho-btn')].find((b)=>b.textContent==='Fit').click()})()`);
  await sleep(80);
});

test('one finger scrolls the list it starts on, following the finger, and the picture stays put', opts, async () => {
  const from = await picture();
  const scale = 1280 / from.w;
  await swipe(await onPage(...LIST), 0, -60);
  const sent = await mac('sent');
  assert.ok(sent.length && sent.every((m) => m.t === 'scroll'), JSON.stringify(sent));
  assert.ok(Math.abs(await mac('at') - 60 * scale) <= 2, `the list moved ${await mac('at')} for a finger's ${60 * scale}`);
  assert.deepEqual(await picture(), from);
  await swipe(await onPage(...LIST), 0, 60);
  assert.ok(await mac('at') <= 2, 'and back');
});

test('the whole swipe goes to the list even once the finger has left it', opts, async () => {
  const p = await onPage(...LIST);
  await swipe(p, 6, -110);
  assert.ok(await onPage(0, 240).then(([, top]) => p[1] - 110 < top), 'the finger ended above the list');
  const sent = await mac('sent');
  assert.equal(new Set(sent.map((m) => `${m.x},${m.y}`)).size, 1);
  assert.ok(sent.every((m) => m.dx === 0), 'a slight sideways drift does not scroll sideways');
});

test('a sideways swipe scrolls sideways', opts, async () => {
  await swipe(await onPage(...LIST), -60, 8);
  const sent = await mac('sent');
  assert.ok(sent.reduce((n, m) => n + m.dx, 0) < -150);
  assert.ok(sent.every((m) => m.dy === 0));
});

test('zoomed in it still scrolls, a slow finger included, and two fingers pan', opts, async () => {
  const fit = await picture();
  await zoomIn();
  const zoomed = await picture();
  assert.ok(zoomed.w > fit.w * 2, `zoomed from ${fit.w} to ${zoomed.w}`);
  assert.deepEqual(await mac('sent'), [], 'zooming sends the Mac nothing');
  // Far enough in that a finger's single pixel is under half a point on the Mac.
  await zoomIn();
  const k = 1280 / (await picture()).w;
  assert.ok(k < 0.5, `zoomed far enough for this to mean anything (${k})`);
  const p = await onPage(...LIST), was = await picture();
  await fingers('touchStart', p);
  await fingers('touchMove', [p[0], p[1] - 12]);   // off before the long press
  for (let y = 13; y <= 52; y++) await fingers('touchMove', [p[0], p[1] - y]);
  await fingers('touchEnd'); await sleep(60);
  assert.ok(Math.abs(await mac('at') - 52 * k) <= 2, `moved ${await mac('at')} of ${52 * k}`);
  assert.deepEqual(await picture(), was);
  await js('window.__mac.sent=[]');
  await fingers('touchStart', [150, 300], [220, 300]);
  for (let i = 1; i <= 8; i++) await fingers('touchMove', [150 + i * 5, 300 + i * 4], [220 + i * 5, 300 + i * 4]);
  await fingers('touchEnd');
  const now = await picture();
  assert.ok(Math.abs(now.x - was.x - 40) < 3 && Math.abs(now.w - was.w) < 3, `panned ${now.x - was.x}`);
  assert.deepEqual(await mac('sent'), []);
});

test('a finger left over from a pinch neither scrolls nor clicks', opts, async () => {
  const [x, y] = await onPage(...LIST);
  await fingers('touchStart', [x - 20, y], [x + 20, y]);
  await fingers('touchMove', [x - 50, y], [x + 50, y]);
  await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: x - 50, y, id: 0 }] });
  for (let i = 1; i < 8; i++) await fingers('touchMove', [x - 50, y - i * 8]);
  await fingers('touchEnd');
  await sleep(60);
  assert.deepEqual(await mac('sent'), []);
});

test('a tap still clicks, and Drag still drags', opts, async () => {
  const p = await onPage(...LIST);
  await fingers('touchStart', p); await fingers('touchEnd');
  assert.deepEqual((await mac('sent')).map((m) => m.t), ['click']);
  const drag = `[...document.querySelectorAll('.scr .ho-btn')].find((b)=>b.textContent==='Drag').click()`;
  await js(drag); await js('window.__mac.sent=[]');
  await swipe(p, 0, -40);
  await js(drag);
  const kinds = (await mac('sent')).map((m) => m.t);
  assert.equal(kinds[0], 'down'); assert.equal(kinds.at(-1), 'up');
  assert.ok(!kinds.includes('scroll'));
});

test('it answers within 100 ms of the finger moving, every time', opts, async () => {
  const p = await onPage(...LIST);
  await js(`document.querySelector('.ho-stage').addEventListener('pointermove',(e)=>{window.__moved??=performance.now()},true)`);
  for (let i = 0; i < 4; i++) {
    await js('window.__moved=undefined;window.__mac.sent=[]');
    await swipe(p, 0, i % 2 ? 40 : -40, 3);
    const ms = await js('window.__mac.sent[0].seen-window.__moved');
    assert.ok(ms < 100, `${ms} ms`);
    assert.ok(await js(`document.querySelector('.scr .ho-mark').classList.contains('on')`), 'the mark shows where');
  }
});

test('scrolls that move nothing are reported, once, on the third in a row, and counted', opts, async () => {
  const close = `[...document.querySelectorAll('.scr .ho-btn')].find((b)=>b.textContent==='Close').click()`;
  await js(close);   // a share of its own, so its counts are this test's
  await until(`!document.querySelector('.scr')`, 'the view closing');
  await tap('.sv-screen');
  await until(PICTURE, 'the picture again');
  await sleep(300);
  await js('window.__mac.stats=null');
  await swipe(await onPage(...LIST), 0, -40); await sleep(1100);   // one that works
  const told = `window.__mac.errors.filter((e)=>e.includes('changed nothing'))`;
  await js('window.__mac.errors.length=0;window.__mac.stuck=true');
  const p = await onPage(...LIST);
  for (let i = 0; i < 2; i++) { await swipe(p, 0, -40); await sleep(1100); }
  assert.deepEqual(await js(told), []);
  for (let i = 0; i < 2; i++) { await swipe(p, 0, -40); await sleep(1100); }
  const said = await js(told);
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.match(said[0], /3 gestures in a row changed nothing, the last a scroll: .*zoom 1\.00/);
  await js(close);
  await until('!!window.__mac.stats', 'the end report');
  const g = (await mac('stats')).gestures;
  assert.deepEqual(g, { scroll: 5, scroll_still: 4, pan: 0, pan_still: 0 });
});
