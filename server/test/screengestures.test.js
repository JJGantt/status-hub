'use strict';
// What his fingers and the phone's keyboard do on the live Mac view (public/screen.js): the real page in a real headless Chrome,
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
    if (m.first) mac.ch.onmessage({ data: JSON.stringify({ t: 'over', app: 'Google Chrome', menu: mac.stuck }) });
    const l = mac.list, x = m.x * 1280, y = m.y * 800;
    if (m.t === 'scroll' && !mac.stuck && x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + l.h) mac.at = Math.min(Math.max(mac.at - m.dy, 0), 1300);
  };
  window.RTCPeerConnection = class extends EventTarget {
    constructor() { super(); this.iceGatheringState = 'complete'; this.connectionState = 'new'; }
    addTransceiver() { return {}; }
    createDataChannel() { return mac.ch = this.ch = { readyState: 'open', send: (s) => { const m = JSON.parse(s); if (m.t === 'bye') this.ch.onclose && this.ch.onclose(); else mac.got(m); } }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription() {
      this.connectionState = 'connected'; this.onconnectionstatechange();
      this.ch.onmessage({ data: JSON.stringify({ t: 'display', w: 1280, h: 800 }) });
      this.ontrack({ track: c.captureStream(30).getVideoTracks()[0] });
    }
    async getStats() { return new Map([['v', { type: 'inbound-rtp', kind: 'video', framesDecoded: 2, bytesReceived: 900, packetsLost: 0 }]]); }
    close() {}
  };
  // The phone's keyboard covers the page: the layout stays, the visual viewport shrinks (and can pan).
  const vv = Object.assign(new EventTarget(), { height: 852, width: 393, offsetTop: 0, offsetLeft: 0, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { value: vv });
  mac.keyboard = (h, pan = 0) => { vv.height = 852 - h; vv.offsetTop = pan; vv.dispatchEvent(new Event('resize')); };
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
const button = (label) => `[...document.querySelectorAll('.scr .ho-btn')].find((b)=>b.textContent===${JSON.stringify(label)}||b.getAttribute('aria-label')===${JSON.stringify(label)})`;
const shows = (label) => js(`${button(label)}.getBoundingClientRect().width>0`);
async function press(label) {
  const [x, y] = await js(`(()=>{const r=${button(label)}.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
  await fingers('touchStart', [x, y]); await fingers('touchEnd');
}
const typing = () => js(`document.activeElement===document.querySelector('.scr-input')`);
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
  await js(`(()=>{const m=window.__mac;m.sent=[];m.at=0;m.stuck=false;document.activeElement.blur();m.keyboard(0);${button('Fit')}.click()})()`);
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

test('a tap clicks; held still, a finger right-clicks as it lifts, or drags as it moves', opts, async () => {
  const p = await onPage(...LIST);
  await fingers('touchStart', p); await fingers('touchEnd');
  assert.deepEqual((await mac('sent')).map((m) => m.t), ['click']);
  await js('window.__mac.sent=[]');
  await fingers('touchStart', p); await sleep(700);
  assert.ok(await js(`document.querySelector('.scr .ho-mark').classList.contains('held')`), 'it shows it is held');
  assert.deepEqual(await mac('sent'), []);
  await fingers('touchEnd');
  assert.deepEqual((await mac('sent')).map((m) => [m.t, m.button]), [['click', 'right']]);
  await js('window.__mac.sent=[]');
  await fingers('touchStart', p); await sleep(700);
  for (let i = 1; i <= 10; i++) await fingers('touchMove', [p[0], p[1] - i * 30]);   // ends well off the picture
  await fingers('touchEnd');
  const sent = await mac('sent');
  assert.equal(sent[0].t, 'down'); assert.equal(sent.at(-1).t, 'up');
  assert.ok(sent.slice(1, -1).every((m) => m.t === 'move'), JSON.stringify(sent));
  assert.deepEqual([sent.at(-1).x, sent.at(-1).y], [sent.at(-2).x, sent.at(-2).y], 'let go where it left the picture');
  assert.ok(!await js(`document.querySelector('.scr .ho-mark').classList.contains('held')`));
});

test('a second finger after a hold neither drags nor right-clicks', opts, async () => {
  const [x, y] = await onPage(...LIST);
  await fingers('touchStart', [x, y]); await sleep(700);
  await fingers('touchStart', [x, y], [x + 40, y]);
  await fingers('touchMove', [x - 20, y], [x + 60, y]);
  await fingers('touchEnd'); await sleep(60);
  assert.deepEqual(await mac('sent'), []);
});

test('the controls are one slim row, and Fit is there only once the picture has been moved', opts, async () => {
  assert.ok(await js(`document.querySelector('.scr .ho-bar').getBoundingClientRect().height`) <= 46);
  for (const l of ['Keyboard', 'Paste', 'Close']) assert.ok(await shows(l), l);
  for (const l of ['Fit', 'More keys', 'esc']) assert.ok(!await shows(l), l);
  const fit = await picture();
  await zoomIn();
  assert.ok(await shows('Fit'));
  await press('Fit');
  assert.deepEqual(await picture(), fit);
  assert.ok(!await shows('Fit'));
});

test('with the keyboard up the whole picture is above it, however iOS pans the page', opts, async () => {
  const before = await js(`document.querySelector('.ho-stage').getBoundingClientRect().height`);
  await press('Keyboard');
  assert.ok(await typing());
  for (const pan of [0, 120]) {
    await js(`window.__mac.keyboard(380,${pan})`); await sleep(80);
    const [pic, bar] = await js(`['.scr-video','.scr .ho-bar'].map((q)=>{const r=document.querySelector(q).getBoundingClientRect();return {top:r.top,bottom:r.bottom,h:r.height}})`);
    assert.ok(pic.top >= pan - 1 && pic.bottom <= bar.top + 1 && pic.h > 200, JSON.stringify([pan, pic, bar]));
    assert.ok(bar.bottom <= pan + 472 + 1 && bar.h <= 46, JSON.stringify(bar));
  }
  assert.ok(!await shows('Close'));
  await press('Keyboard'); await js('window.__mac.keyboard(0)'); await sleep(80);
  assert.ok(!await typing());
  assert.equal(await js(`document.querySelector('.ho-stage').getBoundingClientRect().height`), before);
});

test('tapping the Mac or a control keeps the keyboard up, and zoomed in, what he tapped stays in view', opts, async () => {
  await zoomIn();
  const field = [640, 500];
  const p = await onPage(...field);
  await fingers('touchStart', p); await fingers('touchEnd');
  await press('Keyboard'); await js('window.__mac.keyboard(380)'); await sleep(80);
  const q = await onPage(...field);
  const s = await js(`(()=>{const r=document.querySelector('.ho-stage').getBoundingClientRect();return [r.top,r.bottom]})()`);
  assert.ok(q[1] > s[0] && q[1] < s[1], `${q[1]} in ${s}`);
  await fingers('touchStart', q); await fingers('touchEnd');
  assert.ok(await typing(), 'after a tap on the picture');
  await press('More keys');
  assert.ok(await typing(), 'after a control');
});

test('typing goes to the Mac, delete and return as keys, and the extra keys are behind one button', opts, async () => {
  await press('Keyboard');
  await cdp('Input.insertText', { text: 'a' }); await cdp('Input.insertText', { text: 'B' });
  for (const k of ['Backspace', 'Enter']) {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: k === 'Enter' ? 13 : 8 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k });
  }
  await press('More keys');
  assert.ok(await js(`document.querySelector('.scr .ho-bar').getBoundingClientRect().height`) <= 46);
  await press('esc'); await press('⌘');
  await cdp('Input.insertText', { text: 'v' });
  await press('More keys');
  assert.ok(!await shows('esc'));
  assert.deepEqual((await mac('sent')).map(({ seen, ...m }) => m), [{ t: 'text', s: 'a' }, { t: 'text', s: 'B' }, { t: 'key', k: 'backspace' },
    { t: 'key', k: 'enter' }, { t: 'key', k: 'escape' }, { t: 'key', k: 'v', mods: ['cmd'] }]);
});

test('each control answers its press within 100 ms, and quick presses all count', opts, async () => {
  await js(`window.__down=0;document.querySelector('.scr .ho-bar').addEventListener('pointerdown',()=>{window.__down=performance.now()},true);
    new MutationObserver(()=>{window.__drew=performance.now()}).observe(document.querySelector('.scr'),{attributes:true,subtree:true})`);
  const quick = async (l) => { await press(l); const ms = await js('window.__drew-window.__down'); assert.ok(ms >= 0 && ms < 100, `${l}: ${ms} ms`); };
  for (let i = 0; i < 5; i++) await quick('Keyboard');
  assert.ok(await typing(), 'an odd number of presses leaves it up');
  for (let i = 0; i < 3; i++) await quick('More keys');
  assert.ok(await shows('esc'));
  await quick('⌘');
});

test('a keyboard that leaves no picture to type into is reported', opts, async () => {
  await js('window.__mac.errors.length=0');
  await press('Keyboard'); await js('window.__mac.keyboard(760)'); await sleep(1200);
  assert.equal(await js(`window.__mac.errors.filter((e)=>e.includes('the keyboard leaves')).length`), 1);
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
  const close = `${button('Close')}.click()`;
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
  const [head, how] = said[0].split('\n');
  assert.match(head, /3 gestures in a row changed nothing, the last a scroll: .*zoom 1\.00/);
  assert.match(how, /^(scroll 0,-?[1-9]\d* at 0\.\d\d,0\.\d\d over a menu of Google Chrome(; )?){3} \(/);
  await js(close);
  await until('!!window.__mac.stats', 'the end report');
  const end = await mac('stats'), g = end.gestures;
  for (const k of ['asked', 'answered', 'connected']) assert.ok(end.steps[k] >= 0, `${k}: ${JSON.stringify(end.steps)}`);
  assert.deepEqual(end.at_first, { frames: 2, bytes: 900, lost: 0 });
  assert.deepEqual(g, { scroll: 5, scroll_still: 4, pan: 0, pan_still: 0 });
});
