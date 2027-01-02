'use strict';
// The phone page's everyday controls in a real headless Chrome: each shows its effect within 100 ms of the
// press while the hub never answers, and puts it back when the hub refuses. Skipped where no Chrome is installed.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, tap, open, close } = require('./phonepage');

let supa, hub;
const text = (sel) => js(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent`);
const net = (mode) => js(`window.__net = '${mode}'`);
// Taps `sel` and gives the ms until `ok` holds, from the finger lifting: these act on a tap, which is not one
// until then, and how long the finger rests is the driver's.
async function took(sel, ok) {
  await js(`void (window.__t = new Promise((done, no) => { let t0 = 0;
    const see = () => { if (t0 && (${ok})) { o.disconnect(); done(performance.now() - t0); } };
    const o = new MutationObserver(see);
    document.addEventListener('pointerup', () => { t0 = performance.now(); }, { once: true, capture: true });
    o.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(() => no(new Error('nothing showed: ' + ${JSON.stringify(ok)})), 3000); }))`);
  await tap(sel);
  return js('window.__t');
}
const quick = (ms, what) => assert.ok(ms < 100, `${what} showed in ${Math.round(ms)} ms`);
const row = (id) => `#todopane section:nth-of-type(2) li.sw[data-id="${id}"]`;
const swipe = (id) => js(`document.querySelector('${row(id)}').scrollIntoView({ block: 'center' }), document.querySelector('${row(id)} .sc').scrollLeft = 200`);
const has = (id) => `!!document.querySelector('${row(id)}')`;

before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  supa.tables.lists = [{ id: 'l_todo', name: 'todo' }];
  supa.tables.list_items = Array.from({ length: 60 }, (_, i) => ({ id: 'i' + i, list_id: 'l_todo', list_name: 'todo', text: 'thing ' + i,
    due: null, deleted: false, completed_at: null, priority: 0 }));
  supa.tables.app_settings = [{ key: 'push_enabled', value: '1' }];
  supa.tables.device_status = [{ device: 'cat-feeder', status: 'standby', online: true, updated_at: new Date().toISOString(),
    data: { food_level: 'full', last_fed_at: '2026-01-01T12:00:00Z', schedule: [] } }];
  hub = await h.startHub(supa);
  // Set before the page's own scripts, so its reporting wrapper sits on top as it does for him.
  await open(hub, `(()=>{ const real = window.fetch.bind(window); window.__net = 'real'; window.__posts = []; window.__answers = {}; window.confirm = () => true;
    window.fetch = (u, o) => {
      const write = o && o.method && o.method !== 'GET' && !/clientlog|seen|read/.test(String(u));
      if (write) window.__posts.push([String(u), o.body]);
      if (window.__net === 'hang' || (write && window.__net === 'hangwrites')) return new Promise(() => {});
      const canned = !write && Object.keys(window.__answers).find((k) => String(u).startsWith(k));
      if (canned) return Promise.resolve(new Response(JSON.stringify(window.__answers[canned]), { status: 200 }));
      if (write && window.__net === 'refuse') return Promise.resolve(new Response('{}', { status: 500 }));
      return real(u, o); }; })()`);
  await until(`!!document.querySelector('#todopane li.sw')`, 'the lists');
});
after(async () => {
  await close();
  if (hub) await hub.stop();
  if (supa) supa.close();
});
beforeEach(async () => { if (CHROME) { await net('real'); await js('window.__posts = []'); } });

test('done and delete take the row away at once, one after another', opts, async () => {
  assert.equal(await js(`window.__openSection('cal')`), true);
  await sleep(500);
  await net('hang');
  await swipe('i0'); await sleep(200);
  quick(await took(row('i0') + ' .done', `!(${has('i0')})`), 'done');
  await swipe('i1'); await sleep(200);
  quick(await took(row('i1') + ' .del', `!(${has('i1')})`), 'delete');
  assert.deepEqual(await js('window.__posts.map((p) => p[0])'), ['/api/todos/complete', '/api/todos/clear'], 'neither waited for the other');
});

test('a refused done puts the row back', opts, async () => {
  await net('refuse');
  await swipe('i2'); await sleep(200);
  await tap(row('i2') + ' .done');
  await until('window.__posts.length === 1', 'the write');
  await until(has('i2'), 'the row back');
});

test('an added item is on the list at once, and refused words go back in the box', opts, async () => {
  const box = `document.querySelector('#todopane input[data-k="list:l_todo"]')`;
  const enter = `${box}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`;
  const listed = (t) => `[...document.querySelectorAll('#todopane .txt')].some((e) => e.textContent === '${t}')`;
  await net('hang');
  assert.equal(await js(`${box}.value = 'new thing', ${enter}, ${listed('new thing')}`), true);
  await net('refuse');
  await js(`${box}.value = 'refused thing', ${enter}`);
  await until(`!(${listed('refused thing')}) && ${box}.value === 'refused thing'`, 'the words back in the box');
  await js(`${box}.value = ''`);
});

test('a dated item names its list from the tap, and its own row arriving early is not drawn twice', opts, async () => {
  const twins = `[...document.querySelectorAll('#todopane .txt')].filter((e) => e.textContent === 'dentist').length`;
  await net('hangwrites');
  await js(`(()=>{ const w = document.querySelector('[data-k="due-at"]'), b = document.querySelector('[data-k="due"]'); w.value = '2099-01-01T09:00'; b.value = 'dentist';
    b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); })()`);
  assert.equal(await js(twins), 2, 'in Due and on its list');
  assert.equal(await js(`document.querySelector('#todopane li[data-id^="adding-"] .where').textContent`), 'todo');
  supa.tables.list_items.push({ id: 'dent', list_id: 'l_todo', list_name: 'todo', text: 'dentist', due: '2099-01-01T09:00',
    scheduled_at: '2099-01-01T09:00', deleted: false, completed_at: null, priority: 0 });
  await js(`document.dispatchEvent(new CustomEvent('hub:lists', { detail: {} }))`);
  await until(`!!document.querySelector('#todopane li[data-id="dent"]')`, 'the row');
  assert.equal(await js(twins), 2, 'the row alone, in the same two places');
});

test('an empty box being typed in keeps the keyboard when the lists repaint', opts, async () => {
  await js(`document.querySelector('[data-k="list:l_todo"]').focus()`);
  supa.tables.list_items.push({ id: 'late', list_id: 'l_todo', list_name: 'todo', text: 'late', due: null, deleted: false, completed_at: null, priority: 0 });
  await js(`document.dispatchEvent(new CustomEvent('hub:lists', { detail: {} }))`);
  await until(has('late'), 'the change');
  assert.equal(await js('document.activeElement.dataset.k'), 'list:l_todo');
  await js('document.activeElement.blur()');
});

test('a change made elsewhere reaches the list, and what is being typed survives it', opts, async () => {
  await js(`document.querySelector('#todopane input[data-k="list:l_todo"]').value = 'half a th'`);
  supa.tables.list_items.push({ id: 'voice', list_id: 'l_todo', list_name: 'todo', text: 'said aloud', due: null, deleted: false, completed_at: null, priority: 0 });
  await js(`document.dispatchEvent(new CustomEvent('hub:lists', { detail: {} }))`);
  await until(has('voice'), 'the new item');
  assert.equal(await js(`document.querySelector('#todopane input[data-k="list:l_todo"]').value`), 'half a th');
});

test('two quick taps on the month move two months', opts, async () => {
  await js(`document.querySelector('#calmonth').scrollIntoView()`);
  await until(`!!document.querySelector('#calmonth .cal-title').textContent`, 'the month');
  const now = new Date(await text('#calmonth .cal-title') + ' 1 UTC');
  await net('hang');
  quick(await took('#calmonth [data-go="next"]', `document.querySelector('#calmonth').classList.contains('cal-wait')`), 'next month');
  await net('real');
  await tap('#calmonth [data-go="next"]');
  const want = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
  await until(`document.querySelector('#calmonth .cal-title').textContent === '${want}' && !document.querySelector('.cal-wait')`, want);
  await js(`window.dispatchEvent(new Event('hubreset'))`);
});

test('settings are on screen at the tap', opts, async () => {
  await net('hang');
  await js(`void (window.__s = (()=>{ const t0 = performance.now(); document.querySelector('.settings-back') && 0; return t0; })())`);
  const gear = await js(`(()=>{ const b = [...document.querySelectorAll('button')].find((b) => /settings/i.test(b.getAttribute('aria-label') || b.title || '')); b.id = b.id || 'the-gear'; return '#' + b.id; })()`);
  quick(await took(gear, `!!document.querySelector('.settings-panel')`), 'the panel');
  await tap('.settings-x');
  await net('real');
  await tap(gear);
  await until(`!!document.querySelector('#set-push .on')`, 'the controls');
});

test('a switch moves at once, the last of several quick presses wins, and a refused one goes back', opts, async () => {
  await js(`document.querySelector('#set-push').scrollIntoView({ block: 'center' })`);
  const on = `document.querySelector('#set-push .on').dataset.v`;
  await net('hangwrites');
  quick(await took('#set-push [data-v="0"]', `${on} === '0'`), 'the switch');
  await js(`document.querySelector('.settings-x').click()`);   // scrolled out of the panel's view
  await net('real');
  await js(`document.getElementById('the-gear') ? document.getElementById('the-gear').click() : [...document.querySelectorAll('button')].find((b) => /settings/i.test(b.getAttribute('aria-label') || b.title || '')).click()`);
  await until(`!!document.querySelector('#set-push .on')`, 'the controls');
  await js(`document.querySelector('#set-push').scrollIntoView({ block: 'center' })`);
  for (const v of ['0', '1', '0', '1', '0']) await tap(`#set-push [data-v="${v}"]`);
  await sleep(500);
  assert.equal(supa.tables.app_settings.find((r) => r.key === 'push_enabled').value, '0');
  assert.equal(await js(on), '0');
  await net('refuse');
  await tap('#set-push [data-v="1"]');
  await until(`${on} === '0' && document.querySelector('.settings-err').textContent !== ''`, 'the switch going back');
  assert.equal(await js(`!!document.querySelector('.settings-panel #voicesys')`), true, 'the voice system stays in the panel');
});

test('an error raised with no network reaches the hub once it is back', opts, async () => {
  await js(`Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => window.__online !== false }), window.__online = false,
    window.__sent = [], navigator.sendBeacon = (u, b) => { b.text().then((t) => window.__sent.push(JSON.parse(t).msg)); return true; }`);
  await js(`console.error('broke in a tunnel')`);
  await sleep(100);
  assert.deepEqual(await js('window.__sent'), []);
  await js(`window.__online = true, window.dispatchEvent(new Event('online'))`);
  await until(`window.__sent.includes('broke in a tunnel')`, 'the held line');
});

const reset = async () => { await js(`(document.querySelector('.settings-x') || { click() {} }).click(), window.dispatchEvent(new Event('hubreset'))`); await sleep(600); };

test('a song removed, favorited or jumped to shows at the tap, and a refusal puts it back', opts, async () => {
  await reset();
  const song = (id, state) => ({ id, name: 'song ' + id, artist: 'someone', state, favorite: false });
  await js(`window.__answers['/api/music/queue'] = ${JSON.stringify({ play: 7, open: true, songs: [song('1', 'playing'), song('2', 'next'), song('3', 'next'), song('4', 'next')] })},
    document.dispatchEvent(new CustomEvent('hub:music')), window.dispatchEvent(new CustomEvent('hub:music')), window.__showPane('music')`);
  await until(`document.querySelectorAll('#musicpane .mq-row').length === 4`, 'the queue');
  await sleep(700);
  const r = (i) => `#musicpane .mq-row[data-i="${i}"]`;
  await net('hangwrites');
  quick(await took(r(1) + ' [data-op="remove"]', `!!document.querySelector('${r(1)}.mq-gone')`), 'remove');
  quick(await took(r(2) + ' [data-op="favorite"]', `!!document.querySelector('${r(2)} .mq-fav.on')`), 'favorite');
  quick(await took(r(3) + ' [data-op="jump"]', `!!document.querySelector('${r(3)}.mq-busy')`), 'jump');
  await tap(r(3) + ' [data-op="jump"]');
  assert.deepEqual(await js(`window.__posts.map((p) => { const b = JSON.parse(p[1]); return [b.op, b.song, b.index]; })`),
    [['remove', '2', 1], ['favorite', '3', 2], ['jump', '4', 3]], 'a second press on a busy row sends nothing');
  await js(`document.dispatchEvent(new CustomEvent('hub:music')), window.dispatchEvent(new CustomEvent('hub:music'))`);
  await until(`!document.querySelector('#musicpane .mq-gone')`, 'the queue read again');
  await net('refuse');
  await tap(r(1) + ' [data-op="favorite"]');
  await until(`window.__posts.length === 4 && !document.querySelector('${r(1)} .mq-fav.on')`, 'the heart going back');
});

test('a guide card and Feed now answer the tap, and say when they were refused', opts, async () => {
  await js(`window.__answers['/api/tv/guide'] = ${JSON.stringify({ shelves: [{ title: 'Picks', items: [{ id: 'g1', title: 'A film' }] }] })},
    document.dispatchEvent(new CustomEvent('hub:guide')), window.dispatchEvent(new CustomEvent('hub:guide')), window.__showPane('guide')`);
  await until(`!!document.querySelector('.gd-card[data-id="g1"]')`, 'the shelf');
  await sleep(700);
  await net('hangwrites');
  quick(await took('.gd-card[data-id="g1"]', `!!document.querySelector('.gd-card.gd-sent')`), 'the card');
  await net('refuse');
  await tap('.gd-card[data-id="g1"]');
  await until(`!!document.querySelector('.gd-card.gd-failed')`, 'the refusal');
  await reset();
  assert.equal(await js(`window.__openSection('util')`), true);
  await until(`!!document.querySelector('.sectsheet .feed-btn')`, 'the feeder');
  await sleep(500);
  await tap('.feed-btn');
  await until(`document.querySelector('.feed-btn').textContent === 'Failed'`, 'the refusal');
  await until(`document.querySelector('.feed-btn').textContent === 'Feed now'`, 'the button back');
  await net('hangwrites'); await js('window.__posts = []');
  quick(await took('.feed-btn', `document.querySelector('.feed-btn').disabled`), 'Feed now');
  await tap('.feed-btn');
  assert.equal(await js('window.__posts.length'), 1, 'one press feeds once');
  await reset();
});

test('Reset context clears the thread at the tap, and a refused one brings it back', opts, async () => {
  await js(`window.__answers['/api/voice-messages'] = [], document.querySelector('#ph-conv').click()`);
  await until(`document.querySelector('#ph-chat').getBoundingClientRect().top < 400`, 'the chat sheet');
  await sleep(400);
  await net('hangwrites');
  const status = `document.querySelector('.ai-shell').textContent`;
  quick(await took('#ai-reset', `${status}.includes('Context reset')`), 'reset');
  await net('refuse');
  await tap('#ai-reset');
  await until(`${status}.includes('Reset failed')`, 'the refusal');
});

// The chat sheet's pictures. Picks one, as the file sheet would.
const pick = () => js(`(async()=>{ const c = document.createElement('canvas'); c.width = c.height = 4; const b = await new Promise((r) => c.toBlob(r));
  const dt = new DataTransfer(); dt.items.add(new File([b], 'a.png', { type: 'image/png' }));
  const f = document.querySelector('.ai-input input[type=file]'); f.files = dt.files; f.dispatchEvent(new Event('change')); })()`);
const TRAY = `document.querySelectorAll('.ai-tray-item').length`;
const texts = `window.__posts.filter((p) => /voice-text/.test(p[0])).map((p) => { const b = JSON.parse(p[1]); return [b.text, b.attachments || []]; })`;
const box = `(document.querySelector('.ai-input textarea') || document.querySelector('.ai-input input:not([type=file])'))`;

test('a picture joins the chat tray at once, leaves it at the ✕, and its message waits for the upload', opts, async () => {
  await net('hangwrites');
  await pick();
  assert.equal(await js(TRAY), 1, 'in the tray before anything is uploaded');
  quick(await took('.ai-tray-x', `${TRAY} === 0`), 'the ✕');
  await pick();
  await js(`${box}.value = 'what is this', document.querySelector('.ai-send').click()`);
  await sleep(300);
  assert.deepEqual(await js(texts), [], 'nothing goes without its picture');
});

test('a chat picture whose upload fails keeps the words and the picture, and sends nothing', opts, async () => {
  await js(`document.querySelectorAll('.ai-tray-x').forEach((x) => x.click()), ${box}.value = ''`);
  await net('refuse');
  await pick();
  await until(`!!document.querySelector('.ai-tray-item.ai-fail')`, 'the failure marked');
  await js(`${box}.value = 'and this', document.querySelector('.ai-send').click()`);
  await until(`${box}.value === 'and this'`, 'the words back');
  assert.equal(await js(TRAY), 1);
  assert.deepEqual(await js(texts), []);
});

test('a typed message with a picture goes out with both, and a refused one is resent as the same message', opts, async () => {
  await js(`document.querySelectorAll('.ai-tray-x').forEach((x) => x.click()), ${box}.value = ''`);
  const ids = `window.__posts.filter((p) => /voice-text/.test(p[0])).map((p) => JSON.parse(p[1]).client_msg_id)`;
  // The upload answers; the message itself is refused, then taken.
  await js(`(()=>{ const f = window.fetch; window.__f = f; window.__take = false;
    window.fetch = (u, o) => {
      if (String(u).endsWith('/api/attach')) return Promise.resolve(new Response('{"path":"a.png"}', { status: 200 }));
      if (String(u).endsWith('/api/voice-text')) { window.__posts.push([String(u), o.body]); return Promise.resolve(new Response('{}', { status: window.__take ? 200 : 500 })); }
      return f(u, o); }; })()`);
  await pick();
  await js(`${box}.value = 'send this', document.querySelector('.ai-send').click()`);
  assert.equal(await js(`${box}.value`), '', 'the box clears at the press');
  await until(`${box}.value === 'send this'`, 'the refused words back');
  await js(`window.__take = true, document.querySelector('.ai-send').click()`);
  await until(`${TRAY} === 0`, 'the picture leaving the tray');
  assert.deepEqual(await js(texts), [['send this', ['a.png']], ['send this', ['a.png']]]);
  const [a, b] = await js(ids);
  assert.ok(a);
  assert.equal(a, b);
  await js('window.fetch = window.__f');
});
