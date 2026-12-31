'use strict';
// The alarm clock (public/alarmclock.js) on its standalone page, in a real headless Chrome: it rings at the
// moment, an unreadable feed neither disarms nor silences it, STOP and SNOOZE answer at the press, and a timer
// can be stopped too, without covering the page.
// Skipped where no Chrome is installed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, tap, open, close } = require('./phonepage');

let supa, hub;
const ringing = `!!document.getElementById('alarmfire')`;
// `in_s` from now on the page's own clock, as the feed writes a moment.
const local = (in_s) => js(`(() => { const d = new Date(Date.now() + ${in_s} * 1000); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19); })()`);
const reload = () => js(`document.dispatchEvent(new Event('hub:stream'))`);
async function alarm(id, in_s, timer = false) {
  const due = await local(in_s);
  supa.tables.list_items = [{ id, list_id: 'l_alarms', list_name: 'Alarms', text: 'wake', title: 'Wake', due, scheduled_at: due,
    alarm: true, timer, deleted: false, completed_at: null, priority: -1 }];
  await js(`window.__net = 'real'`);
  await reload();
}

before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  hub = await h.startHub(supa);
  await open(hub, `(()=>{ const real = window.fetch.bind(window); window.__net = 'real'; window.__posts = [];
    window.fetch = (u, o) => {
      if (window.__net === 'feed500' && String(u).includes('due-widget')) return Promise.resolve(new Response('{"error":"x"}', { status: 500 }));
      if (window.__net === 'feedhang' && String(u).includes('due-widget')) return new Promise(() => {});
      if (o && o.method === 'POST') { window.__posts.push(String(u));
        if (window.__net === 'hang') return new Promise(() => {});
        if (window.__net === 'refuse') return Promise.resolve(new Response('{}', { status: 500 })); }
      return real(u, o); }; })()`, '/alarm', `!!document.getElementById('clock') && document.getElementById('clock').textContent !== '--:--'`);
});
after(async () => { await close(); if (hub) await hub.stop(); if (supa) supa.close(); });

test('it shows the next alarm and rings at its moment, though the feed has failed since', opts, async () => {
  await alarm('a1', 4);
  await until(`document.getElementById('next').textContent.includes('Wake')`, 'the next alarm');
  await js(`window.__net = 'feed500'`);
  await reload();
  await sleep(300);
  assert.equal(await js(ringing), false);
  await until(ringing, 'the ring');
  await reload();
  await sleep(300);
  assert.equal(await js(ringing), true, 'an unreadable feed ended the ring');
});

test('a ringing timer shows STOP in a bar that leaves the page usable, and STOP ends it at the press', opts, async () => {
  if (await js(ringing)) { supa.tables.list_items = []; await js(`window.__net = 'real'`); await reload(); await until(`!(${ringing})`, 'silence'); }
  await alarm('t1', -1, true);
  await until(ringing, 'the ring');
  const box = await js(`(() => { const r = document.getElementById('alarmfire').getBoundingClientRect(), s = document.querySelector('.af-stop').getBoundingClientRect();
    return { h: r.height, stop: [s.width, s.height], snooze: !!document.querySelector('.af-snooze'), under: document.elementFromPoint(196, 600).closest('#alarmfire') === null,
      hit: document.elementFromPoint(s.x + s.width / 2, s.y + s.height / 2).className, in: s.left >= 0 && s.right <= innerWidth && s.top >= 0 }; })()`);
  assert.ok(box.h < 200, `the bar is ${box.h} px high`);
  assert.ok(box.stop[0] >= 44 && box.stop[1] >= 44 && box.in, 'STOP is not a full-size target on screen');
  assert.equal(box.hit, 'af-stop');
  assert.equal(box.snooze, false);
  assert.equal(box.under, true, 'the page under the bar is covered');
  await js(`window.__net = 'hang', window.__posts = [], window.__t = 0, document.addEventListener('pointerup', () => { const t0 = performance.now();
    new MutationObserver((_, o) => { if (!(${ringing})) { o.disconnect(); window.__t = performance.now() - t0; } }).observe(document.body, { childList: true }); }, { once: true, capture: true })`);
  await tap('.af-stop');
  await until('window.__t > 0', 'the ring gone');
  const ms = await js('window.__t');
  assert.ok(ms < 100, `STOP showed in ${Math.round(ms)} ms`);
  assert.deepEqual(await js('window.__posts'), ['/api/todos/complete']);
});

// iOS suspends a backgrounded page and runs its overdue timers on waking. Here the page's thread is held through
// the moment, which is the same to the page: its timer runs late, holding the list from before.
const quietPage = async () => { supa.tables.list_items = []; await js(`window.__net = 'real'`); await reload(); await until(`!(${ringing})`, 'silence'); await sleep(300); };
const suspend = (ms) => js(`setTimeout(() => { const t = Date.now(); while (Date.now() - t < ${ms}); }, 0), 1`);
const watchRings = () => js(`window.__rang = 0, window.__mo && window.__mo.disconnect(), (window.__mo = new MutationObserver((l) => { for (const m of l) for (const n of m.addedNodes) if (n.id === 'alarmfire') window.__rang++; })).observe(document.body, { childList: true }), 1`);

test('a page suspended through a timer that has since ended does not ring it on waking', opts, async () => {
  await quietPage();
  await watchRings();
  await alarm('late1', 2, true);
  await until(`document.getElementById('next').textContent.includes('Wake')`, 'the timer held');
  supa.tables.list_items = [];
  await suspend(8500);
  await sleep(1500);
  assert.equal(await js('window.__rang'), 0, 'it rang a timer already over');
});

test('a page suspended through an alarm still in the feed rings it on waking, and with a hub that never answers too', opts, async () => {
  for (const net of ['real', 'feedhang']) {
    await quietPage();
    await alarm('late-' + net, 2);
    await until(`document.getElementById('next').textContent.includes('Wake')`, 'the alarm held');
    await js(`window.__net = '${net}'`);
    await suspend(8500);
    await until(ringing, `the ring (${net})`);
  }
  await quietPage();
});

for (const [name, sel, path] of [['STOP', '.af-stop', '/api/todos/complete'], ['SNOOZE', '.af-snooze', '/api/todos/snooze']]) {
  test(`${name} clears the ring at the press with a hub that never answers, and a refusal brings it back`, opts, async () => {
    if (!await js(ringing)) { await alarm('b' + name, -1); await until(ringing, 'the ring'); }
    await js(`window.__net = 'refuse', window.__posts = []`);
    await tap(sel);
    await until(`window.__posts.includes('${path}')`, 'the write');
    await until(ringing, 'the ring again');
    await js(`window.__net = 'hang', window.__t = 0, document.addEventListener('pointerup', () => { const t0 = performance.now();
      new MutationObserver((_, o) => { if (!(${ringing})) { o.disconnect(); window.__t = performance.now() - t0; } }).observe(document.body, { childList: true }); }, { once: true, capture: true })`);
    await tap(sel);
    await until('window.__t > 0', 'the ring gone');
    const ms = await js('window.__t');
    assert.ok(ms < 100, `${name} showed in ${Math.round(ms)} ms`);
  });
}

// The app's side of the page: what iOS holds (`__heldAlarms`), and the messages the page sends it.
const app = (held) => js(`window.__heldAlarms = ${JSON.stringify(held)}, window.__app = [], window.__plays = 0,
  window.webkit = { messageHandlers: { alarmHold: { postMessage: (m) => window.__app.push(m) }, alarmAudio: { postMessage: () => {} } } },
  window.__realPlay = window.__realPlay || HTMLMediaElement.prototype.play,
  HTMLMediaElement.prototype.play = function () { window.__plays++; return window.__playHangs ? new Promise(() => {}) : window.__realPlay.call(this); }, 1`);

test('an alarm iOS rings covers the page without a second sound, and STOP ends iOS\'s ring too', opts, async () => {
  await quietPage();
  await app([]);
  await alarm('h1', 3);
  await until(`window.__app.some((m) => m.sync)`, 'the app told of the new alarm');
  const key = 'h1:' + supa.tables.list_items[0].scheduled_at;
  await js(`window.__heldAlarms = [${JSON.stringify(key)}]`);
  await until(ringing, 'the overlay');
  await sleep(3500);
  assert.equal(await js('window.__plays'), 0, 'the page played over iOS');
  await tap('.af-stop');
  await until(`!(${ringing})`, 'the overlay gone');
  assert.deepEqual(await js('window.__app.filter((m) => m.stop)'), [{ stop: key }]);
});

test('a ring whose sound never starts is tried again, and again when the app comes to the front', opts, async () => {
  await quietPage();
  await app([]);
  await js('window.__playHangs = true');
  await alarm('q1', -1);
  await until(ringing, 'the ring');
  await sleep(3500);
  const tried = await js('window.__plays');
  assert.ok(tried >= 2, `played ${tried} time(s) in 3.5 s of silence`);
  await js(`window.__playHangs = false, document.dispatchEvent(new Event('visibilitychange'))`);
  assert.ok(await js('window.__plays') > tried, 'coming to the front did not start the sound');
  await quietPage();
});
