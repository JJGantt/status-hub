'use strict';
// The orchestrator's row on the phone opens the SAME view a session's row does: same parts in the same
// places, the same ways out. The real hub's page in a real headless Chrome at phone size, driven by touch
// over CDP. Skipped where no Chrome is installed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const WebSocket = require('ws');
const h = require('./harness');

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find((p) => fs.existsSync(p));
const opts = { skip: !CHROME && 'no Chrome installed' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let supa, hub, chrome, dir, ws, seq = 0;
const waiting = new Map();
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  waiting.set(id, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const js = async (expression) => {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
  return r.result.value;
};
async function until(expression, what) {
  for (let i = 0; i < 100; i++) { if (await js(expression)) return; await sleep(50); }
  assert.fail('never happened: ' + what + '\n' + await js('document.getElementById("repospane").innerHTML.slice(0,1500)'));
}
const touch = (type, x, y) => cdp('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
const middle = (sel) => js(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
async function tap(sel) { const p = await middle(sel); await touch('touchStart', p.x, p.y); await touch('touchEnd'); }
async function swipeRight() {
  await touch('touchStart', 60, 300);
  for (let x = 80; x <= 320; x += 40) await touch('touchMove', x, 302);
  await touch('touchEnd');
}
const LIST = `!!document.querySelector('#repospane .sessions li.orch') && !document.querySelector('.sv')`;
const OPEN = `document.querySelector('.sv-title') && document.querySelector('.sv-title').textContent`;
// Every fixed part of the view, and where it is.
const LAYOUT = `Object.fromEntries(['.sv','.sv-bar','.sv-back','.sv-title','.sv-speak','.sv-body','.sv-input','.sv-mic','.sv-clip','.sv-text','.sv-send'].map((s)=>{
  const r=document.querySelector(s).getBoundingClientRect();return [s,[r.x,r.y,r.height].map(Math.round)]}))`;

before(async () => {
  if (!CHROME) return;
  execFileSync(process.execPath, [path.join(__dirname, '../build.js')], { stdio: 'ignore' });
  supa = await h.fakeSupabase();
  const now = Date.now(), at = (min) => new Date(now - min * 60000).toISOString();
  supa.tables.desk_sessions = [{ id: 's1', claude_session_id: 'c1', status: 'resident', worker: 'desk', label: 'A session',
    started: at(30), active_at: at(5), reply_at: at(5), last_reply: 'done', last_prompt: 'do it' }];
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1 }, pins: [], focus: null });
  // Newest first: the fake does not sort. As many rows as the view ever asks for at once.
  supa.tables.voice_messages = Array.from({ length: 100 }, (_, i) => ({ id: 'm' + i, request_id: 'r' + (i >> 1), focus: 'hub',
    role: i % 2 ? 'user' : 'assistant', text: (i % 2 ? 'question ' : 'answer ') + (i >> 1), created_at: at(i + 1) }));
  hub = await h.startHub(supa);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchview-'));
  chrome = spawn(CHROME, ['--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0',
    `--user-data-dir=${dir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  // Chrome's own output, to say why when it never comes up (a CI runner's first start can be slow, or it can exit).
  let said = '', exited = null;
  chrome.stderr.on('data', (d) => { said = (said + d).slice(-4000); });
  chrome.once('exit', (code, sig) => { exited = sig || code; });
  const portFile = path.join(dir, 'DevToolsActivePort');
  for (let i = 0; i < 600 && exited === null && !fs.existsSync(portFile); i++) await sleep(50);
  await sleep(100);
  if (!fs.existsSync(portFile)) throw new Error(`Chrome did not start (${exited === null ? 'no port after 30 s' : 'exited ' + exited}): ${said}`);
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  ws.on('message', (d) => { const m = JSON.parse(d); const f = waiting.get(m.id); if (f) { waiting.delete(m.id); f(m); } });
  await new Promise((r) => ws.once('open', r));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 393, height: 852, deviceScaleFactor: 1, mobile: true });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  await cdp('Network.setCookie', { name: 'hub', value: h.DEVICE_TOKEN, url: hub.base });
  await cdp('Page.navigate', { url: hub.base + '/' });
  for (let i = 0; i < 100 && !(await js('!!window.__showPane').catch(() => false)); i++) await sleep(50);
  await js(`window.__showPane('repos')`);
  await until(LIST, 'the session list');
  await sleep(700);   // the pane's smooth scroll
});
after(async () => {
  if (ws) ws.close();
  if (chrome) { const gone = new Promise((r) => chrome.once('exit', r)); chrome.kill('SIGKILL'); await gone; }
  if (hub) await hub.stop();
  if (supa) supa.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('it opens the session view: every part where a session has it, on the newest message', opts, async () => {
  await tap('li.sess[data-id="s1"]');
  await until(`${OPEN} === 'A session'`, 'the session opening');
  const session = await js(LAYOUT);
  await swipeRight();
  await until(LIST, 'a swipe closing the session');
  await tap('li.sess.orch');
  await until(`${OPEN} === 'Orchestrator' && document.querySelector('.sv-body').textContent.includes('answer 0')`, 'the orchestrator opening');
  assert.deepEqual(await js(LAYOUT), session);
  assert.equal(await js(`document.getElementById('ph-chat').classList.contains('open')`), false);
  assert.ok(await js(`(()=>{const b=document.querySelector('.sv-body');return b.scrollHeight-b.scrollTop-b.clientHeight<8})()`), 'rests on the newest');
  assert.ok(supa.tables.app_settings.some((r) => r.key === 'orch_seen_at'), 'opening it reads it');
});

test('a swipe and the back button both return to the list', opts, async () => {
  await swipeRight();
  await until(LIST, 'a swipe closing the orchestrator');
  await tap('li.sess.orch');
  await until(`${OPEN} === 'Orchestrator'`, 'opening again');
  await tap('.sv-back');
  await until(LIST, 'the back button');
});

test('opening and sending show within 100 ms with a network that never answers', opts, async () => {
  await js(`(()=>{ window.__fetch = window.fetch; window.__posts = [];
    window.fetch = (u, o) => { if (o && o.body) window.__posts.push([String(u), o.body]); return new Promise(() => {}); };
    window.__took = (sel, ok) => new Promise((done) => { let t0 = 0;
      document.addEventListener('pointerdown', () => { t0 = performance.now(); }, { once: true, capture: true });
      const o = new MutationObserver(() => { if (t0 && ok()) { o.disconnect(); done(performance.now() - t0); } });
      o.observe(document.getElementById('repospane'), { childList: true, subtree: true }); }); })()`);
  await js(`void (window.__t = window.__took('', () => !!document.querySelector('.sv-reply')))`);
  await tap('li.sess.orch');
  const opened = await js('window.__t');
  assert.ok(opened < 100, `opened in ${opened} ms`);
  await js(`document.querySelector('.sv-text').value = 'typed here'`);
  await js(`void (window.__t = window.__took('', () => /typed here/.test(document.querySelector('.sv-body').textContent)))`);
  await tap('.sv-send');
  await tap('.sv-send');
  const sent = await js('window.__t');
  assert.ok(sent < 100, `sent in ${sent} ms`);
  await until(`window.__posts.some((p) => p[0] === '/api/voice-text')`, 'the words going to the hub');
  assert.deepEqual(await js(`window.__posts.filter((p) => /voice-text|followup/.test(p[0])).map((p) => [p[0], JSON.parse(p[1]).text])`),
    [['/api/voice-text', 'typed here']], 'one command to the hub, never a session follow-up');
  await js('window.fetch = window.__fetch');
});
