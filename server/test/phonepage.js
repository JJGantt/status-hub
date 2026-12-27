'use strict';
// The hub's own phone page in a real headless Chrome at phone size, driven by touch over CDP. `opts` skips a
// test where no Chrome is installed.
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

let chrome, dir, ws, seq = 0;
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

/** Builds the client and opens the page on `hub`; `inject` is a script run before the page's own; `at` another page, up once `ready` holds. */
async function open(hub, inject, at = '/', ready = '!!window.__showPane') {
  execFileSync(process.execPath, [path.join(__dirname, '../build.js')], { stdio: 'ignore' });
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
  if (inject) { await cdp('Page.enable'); await cdp('Page.addScriptToEvaluateOnNewDocument', { source: inject }); }
  await cdp('Page.navigate', { url: hub.base + at });
  const up = () => js(ready).catch(() => false);
  for (let i = 0; i < 600; i++) { if (await up()) return; await sleep(50); }
  throw new Error('the page never started in 30 s: ' + await js(`JSON.stringify({ url: location.href, state: document.readyState,
    scripts: performance.getEntriesByType('resource').filter((r) => r.initiatorType === 'script').map((r) => [r.name, r.responseStatus]) })`));
}
async function close() {
  if (ws) ws.close();
  if (chrome) { const gone = new Promise((r) => chrome.once('exit', r)); chrome.kill('SIGKILL'); await gone; }
  // Chrome's helper processes outlive it for a moment and can still be writing in the profile.
  for (let i = 0; dir; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; }
    catch (e) { if (i >= 50) throw e; await sleep(100); }
  }
}

module.exports = { CHROME, opts, sleep, cdp, js, until, touch, middle, tap, open, close };
