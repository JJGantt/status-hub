'use strict';
// The live Mac screen on the phone when its connection drops (the phone changing networks): the page stops
// taking taps for it at once and opens a new share by itself, a blip mends without one, and a new share that
// cannot start is tried again. The hub's own page in a real headless Chrome, the WebRTC connection and the
// share's routes stubbed. Skipped where no Chrome is installed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, tap, open, close } = require('./phonepage');

const STUB = `(() => {
  window.__pcs = []; window.__reports = []; window.__failStarts = 0;
  const c = document.createElement('canvas'); c.width = 640; c.height = 400; const g = c.getContext('2d'); let n = 0;
  setInterval(() => { g.fillStyle = n++ % 2 ? '#c44' : '#4c4'; g.fillRect(0, 0, 640, 400); }, 50);
  window.RTCPeerConnection = class extends EventTarget {
    constructor() { super(); this.iceGatheringState = 'complete'; this.connectionState = 'new'; this.sent = []; window.__pcs.push(this); }
    addTransceiver() { return {}; }
    createDataChannel() { return this.dc = { readyState: 'open', send: (m) => this.sent.push(JSON.parse(m)) }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription() { this.ontrack({ track: c.captureStream(20).getVideoTracks()[0] }); this.go('connected'); }
    async getStats() { return new Map(); }
    go(s) { this.connectionState = s; this.onconnectionstatechange(); }
    close() { this.closed = true; }
  };
  const real = window.fetch.bind(window); let id = 0;
  const say = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  window.fetch = async (u, o) => {
    const p = String(u);
    if (!p.startsWith('/api/screen')) return real(u, o);
    if (p === '/api/screen/ice') return say({ iceServers: [] });
    if (p === '/api/screen') { if (window.__failStarts > 0) { window.__failStarts--; throw new TypeError('Load failed'); } return say({ id: 'share' + ++id }); }
    if (p.endsWith('/stats')) { window.__reports.push(JSON.parse(o.body)); return say({}); }
    return say({ status: 'live', answer: 'v=0' });
  };
})()`;
const LAST = 'window.__pcs[window.__pcs.length-1]';
const VEIL = `document.querySelector('.scr-veil').classList.contains('on')`;
const LIVE = `!!document.querySelector('.scr-veil') && !${VEIL} && ${LAST}.connectionState === 'connected'`;
const key = () => js(`[...document.querySelectorAll('.scr button')].find((b)=>b.textContent==='Esc').click()`);
const keys = (i) => js(`window.__pcs[${i}].sent.filter((m)=>m.t==='key').length`);

let supa, hub;
before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  const at = new Date().toISOString();
  supa.tables.desk_sessions = [{ id: 's1', claude_session_id: 'c1', status: 'resident', worker: 'desk', label: 'A session',
    started: at, active_at: at, reply_at: at, last_reply: 'done', last_prompt: 'do it' }];
  supa.rpc.desk_sessions_state = () => ({ numbers: { s1: 1 }, pins: [], focus: null });
  hub = await h.startHub(supa);
  await open(hub, STUB);
  await js(`window.__showPane('repos')`);
  await until(`!!document.querySelector('li.sess[data-id="s1"]')`, 'the session list');
  await sleep(700);
  await tap('li.sess[data-id="s1"]');
  await until(`!!document.querySelector('.sv-screen')`, 'the session opening');
  await js(`document.querySelector('.sv-screen').click()`);
  await until(LIVE, 'the picture showing');
});
after(async () => {
  try { await close(); }
  finally {   // a hub left running would keep the test process alive for good
    if (hub) await hub.stop();
    if (supa) supa.close();
  }
});

test('a blip covers the picture within 100 ms, sends nothing while down, and mends on the same share', opts, async () => {
  await key();
  assert.equal(await keys(0), 1);
  assert.ok(await js(`new Promise((ok)=>{const t=performance.now();${LAST}.go('disconnected');requestAnimationFrame(()=>ok(${VEIL} && performance.now()-t<100))})`));
  await key();
  assert.equal(await keys(0), 1);
  await js(`${LAST}.go('connected')`);
  assert.equal(await js(VEIL), false);
  await sleep(3000);
  assert.equal(await js('window.__pcs.length'), 1);
  await key();
  assert.equal(await keys(0), 2);
});

test('a connection that stays down is replaced by a new share, even when the first try cannot start', opts, async () => {
  await js(`window.__failStarts = 1; ${LAST}.go('disconnected')`);
  await sleep(6000);
  await until(LIVE, 'the picture coming back by itself');
  assert.equal(await js('window.__pcs.length'), 3);   // the dropped one, the one that could not start, the new one
  const r = await js('window.__reports[0]');
  assert.equal(r.why, 'disconnected');
  assert.equal(r.inputs_sent, 2);
  assert.equal(r.inputs_dropped, 1);
  await key();
  assert.equal(await keys(2), 1);
});

test('closing the view keeps the connection until the Mac has heard the bye, or 2 s', opts, async () => {
  const shut = async () => {
    const i = await js('window.__pcs.length - 1');
    await js(`[...document.querySelectorAll('.scr button')].find((b)=>b.textContent==='Close').click()`);
    assert.equal(await js(`window.__pcs[${i}].sent.at(-1).t`), 'bye');
    await sleep(300);
    assert.equal(!!(await js(`window.__pcs[${i}].closed`)), false);
    return i;
  };
  let i = await shut();
  await js(`window.__pcs[${i}].dc.onclose()`);
  await until(`window.__pcs[${i}].closed === true`, 'the connection closing once the Mac ended it');
  await js(`document.querySelector('.sv-screen').click()`);
  await until(LIVE, 'the picture showing again');
  i = await shut();
  await sleep(2200);
  assert.equal(await js(`window.__pcs[${i}].closed`), true);
});
