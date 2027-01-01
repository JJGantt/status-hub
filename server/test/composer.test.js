'use strict';
// The session view's composer in a real headless Chrome: words and pictures never vanish. Skipped where no
// Chrome is installed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, still, tap, open, close } = require('./phonepage');

const zlib = require('node:zlib');

let supa, hub;
// A 90x160 picture, the shape of a phone screenshot.
const PNG = (() => {
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(90, 0); head.writeUInt32BE(160, 4); head[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(91 * 160))), chunk('IEND', Buffer.alloc(0))]);
})();
const OPEN = `document.querySelector('.sv-title') && document.querySelector('.sv-title').textContent`;
const LIST = `!!document.querySelector('#repospane .sessions li.sess') && !document.querySelector('.sv')`;
const sent = `window.__sent.map((b) => [b.text, b.attachments || []])`;
const enter = async (id, name) => { await tap(`li.sess[data-id="${id}"]`); await until(`${OPEN} === '${name}'`, name + ' opening'); };
const leave = async () => { await tap('.sv-back'); await until(LIST, 'the list'); };
const type = (t) => js(`document.querySelector('.sv-text').value = ${JSON.stringify(t)}`);
// Picks `n` pictures, as the file sheet would.
const pick = (n) => js(`(async()=>{ const dt = new DataTransfer();
  for (let i = 0; i < ${n}; i++) { const c = document.createElement('canvas'); c.width = c.height = 4;
    const b = await new Promise((r) => c.toBlob(r)); dt.items.add(new File([b], i + '.png', { type: 'image/png' })); }
  const f = document.querySelector('.sv-file'); f.files = dt.files; f.dispatchEvent(new Event('change')); })()`);

before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  const at = (min) => new Date(Date.now() - min * 60000).toISOString();
  supa.tables.desk_sessions = ['1', '2'].map((n) => ({ id: 's' + n, claude_session_id: 'c' + n, status: 'resident', worker: 'desk',
    label: 'Session ' + n, started: at(30), active_at: at(5), reply_at: at(5), last_reply: 'done', last_prompt: 'do it' }));
  // A session last sent a picture, and a command to the hub that carried one.
  supa.tables.desk_sessions.push({ ...supa.tables.desk_sessions[0], id: 's3', claude_session_id: 'c3', label: 'Session 3' });
  supa.tables.session_events = [{ conversation: 'c3', id: 'p1', seq: 1, kind: 'prompt', seen: true, turn: 't1', n: 1,
    text: '[Jared attached a picture: /Users/x/.claude-desk-prompts/shot.png — read it now.] why is this red' }];
  supa.tables.voice_messages = [{ id: 'm1', request_id: 'r1', focus: 'hub', role: 'user', text: 'and this', attachments: ['shot.png'], created_at: at(3) }];
  supa.storage = new Map([['voice-attachments/shot.png', PNG]]);
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1, s2: 2, s3: 3 }, pins: [], focus: null });
  hub = await h.startHub(supa);
  await open(hub);
  // The follow-up and the upload answer only when the test says so.
  await js(`(()=>{ const real = window.fetch; window.__sent = []; window.__up = []; let n = 0;
    const answer = (ok, body) => new Response(JSON.stringify(body), { status: ok ? 200 : 500 });
    window.fetch = (u, o) => {
      if (/sessions\\/followup/.test(u)) { window.__sent.push(JSON.parse(o.body)); return new Promise((r) => { window.__reply = (ok) => r(answer(ok, ok ? { ok: true } : { error: 'no' })); }); }
      if (/api\\/attach$/.test(u)) return new Promise((r) => window.__up.push((ok) => r(answer(ok, ok ? { path: 'p' + (++n) + '.jpg' } : {}))));
      return real(u, o); }; })()`);
  await js(`window.__showPane('repos')`);
  await until(LIST, 'the session list');
  await sleep(700);
});
// A tap on the picture at `sel` opens that picture full screen, at once, and the X closes it.
async function opens(sel, src) {
  await until(`(()=>{const i=document.querySelector('${sel} img');return !!i && i.getBoundingClientRect().height > 20})()`, 'the picture drawn');
  await js(`document.querySelector('${sel}').scrollIntoView({ block: 'center' })`);
  await still(sel);
  // The time from the finger lifting to the viewer being on the page, by the page's own clock.
  await js(`window.__t = {}; document.addEventListener('pointerup', () => { __t.up = performance.now(); }, { capture: true, once: true });
    new MutationObserver((_, o) => { if (document.querySelector('.md-imgview')) { __t.open = performance.now(); o.disconnect(); } }).observe(document.body, { childList: true }); 0`);
  await tap(sel);
  await until(`!!document.querySelector('.md-imgview')`, 'the viewer opening');
  assert.equal(await js(`document.querySelector('.md-imgview img').getAttribute('src')`), src);
  const ms = await js('__t.open - __t.up');
  assert.ok(ms < 100, `opened ${ms} ms after the tap`);
  await tap('.md-imgx');
  await until(`!document.querySelector('.md-imgview')`, 'the viewer closing');
}

after(async () => {
  await close();
  if (hub) await hub.stop();
  if (supa) supa.close();
});

test('a send that fails after the view was left puts the words back when it is next opened', opts, async () => {
  await enter('s1', 'Session 1');
  await type('do not lose me');
  await tap('.sv-send');
  await until('window.__sent.length === 1', 'the send');
  await leave();
  await js('window.__reply(false)');
  await enter('s2', 'Session 2');
  assert.equal(await js(`document.querySelector('.sv-text').value`), '', 'not into another session');
  await leave();
  await enter('s1', 'Session 1');
  assert.equal(await js(`document.querySelector('.sv-text').value`), 'do not lose me');
  await tap('.sv-send');
  await until('window.__sent.length === 2', 'the resend');
  const ids = await js('window.__sent.map((b) => b.client_msg_id)');
  assert.equal(ids[0], ids[1], 'one message, so a lost answer cannot type it twice');
  await js('window.__reply(true)');
  await until(`document.querySelector('.sv-text').value === ''`, 'the box clearing');
});

test('a message waits for its pictures, and one picked meanwhile stays in the tray', opts, async () => {
  await js('window.__sent = []');
  await pick(2);
  await until(`document.querySelectorAll('.sv-shot').length === 2 && window.__up.length === 1`, 'both in the tray');
  await type('look');
  await tap('.sv-send');
  await sleep(100);
  assert.equal(await js('window.__sent.length'), 0, 'nothing goes without its pictures');
  await js('window.__up[0](true)');
  await until('window.__up.length === 2', 'the second upload');
  await js('window.__up[1](true)');
  await until('window.__sent.length === 1', 'the send');
  assert.deepEqual(await js(sent), [['look', ['p1.jpg', 'p2.jpg']]]);
  await pick(1);
  await js('window.__reply(true)');
  await until(`document.querySelectorAll('.sv-shot').length === 1`, 'only the later picture left');
  await until('window.__up.length === 3', 'its upload');
  await js('window.__up[2](true)');
});

test('leaving while a picture goes up still sends the message', opts, async () => {
  await js(`window.__sent = []; window.__up = []; document.querySelector('.sv-shot-x').click()`);
  await pick(1);
  await until('window.__up.length === 1', 'the upload');
  await type('with a picture');
  await tap('.sv-send');
  await leave();
  await js('window.__up[0](true)');
  await until('window.__sent.length === 1', 'the send');
  assert.equal(await js('window.__sent[0].attachments.length'), 1);
  await js('window.__reply(true)');
});

test('a picture that fails to upload stops the send and keeps the words', opts, async () => {
  await js('window.__sent = []; window.__up = []');
  await enter('s1', 'Session 1');
  await pick(1);
  await until('window.__up.length === 1', 'the upload');
  await type('see this');
  await tap('.sv-send');
  await js('window.__up[0](false)');
  await until(`document.querySelector('.sv-status').textContent !== ''`, 'the failure showing');
  assert.equal(await js('window.__sent.length'), 0);
  assert.equal(await js(`document.querySelector('.sv-text').value`), 'see this');
});

const SHOT = '/api/attachment?path=shot.png';
test('a picture sent to a session opens full screen on a tap', opts, async () => {
  await leave();
  await enter('s3', 'Session 3');
  await opens('.sv-words .sent-img', SHOT);
  assert.equal(await js(OPEN), 'Session 3', 'the session is still open under it');
});

test('a picture sent to the hub opens the same way, in the session view and in the chat sheet', opts, async () => {
  await leave();
  await tap('li.sess.orch');
  await until(`${OPEN} === 'Orchestrator'`, 'the orchestrator opening');
  await opens('.sv-words .sent-img', SHOT);
  await leave();
  await js(`window.__showPane('home')`);
  await sleep(700);
  await js(`document.getElementById('ph-conv').click()`);
  await opens('#ph-chat .ai-msg-imgs .sent-img', SHOT);
});

test('a picture the hub no longer holds answers 404, and storage failing does not pass for that', opts, async () => {
  const get = async (n) => (await hub.req('/api/attachment?path=' + n, { headers: { 'X-Hub-Token': h.DEVICE_TOKEN } })).status;
  assert.equal(await get('shot.png'), 200);
  assert.equal(await get('swept.png'), 404);
  supa.storage.down = true;
  assert.ok(await get('shot.png') >= 500);
});
