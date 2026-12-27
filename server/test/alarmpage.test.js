'use strict';
// The alarm clock (public/alarmclock.js) on its standalone page, in a real headless Chrome: it rings at the
// moment, an unreadable feed neither disarms nor silences it, and STOP and SNOOZE answer at the press.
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
async function alarm(id, in_s) {
  const due = await local(in_s);
  supa.tables.list_items = [{ id, list_id: 'l_alarms', list_name: 'Alarms', text: 'wake', title: 'Wake', due, scheduled_at: due,
    alarm: true, timer: false, deleted: false, completed_at: null, priority: -1 }];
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
