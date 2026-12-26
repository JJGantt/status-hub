'use strict';
// Opening the app to record (`window.__startVoiceCommand`, called by the app's widgets and controls through
// RecordLaunch): the real phone page with the app's recorder stubbed. When the app asks is
// apps/Sources/RecordLaunchRule.swift, tested in apps/tests/run-record-launch.sh.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { CHROME, opts, sleep, js, until, tap, open, close } = require('./phonepage');

const APP = `window.__sent = []; window.webkit = { messageHandlers: { nativeRec: { postMessage: (m) => window.__sent.push(m) } } };
  window.__app = (d) => document.dispatchEvent(new CustomEvent('hub:nativerec', { detail: { id: window.__sent.filter((m) => m.op === 'start').pop().id, ...d } }));`;
const MIC = '.navbar .wfab-fast';
const has = (c) => `document.querySelector('${MIC}').classList.contains('${c}')`;
const starts = `window.__sent.filter((m) => m.op === 'start').length`;

let supa, hub;
before(async () => {
  if (!CHROME) return;
  supa = await h.fakeSupabase();
  hub = await h.startHub(supa);
  await open(hub, APP);
  await until(`!!window.__startVoiceCommand`, 'the recorder mounting');
});
after(async () => {
  await close();
  if (hub) await hub.stop();
  if (supa) supa.close();
});

test('it starts the navbar microphone at once and brings its button on screen', opts, async () => {
  await tap('.navbar .nav-gear');
  await until(`!!document.querySelector('.settings-back')`, 'settings opening');
  await js(`window.__showPane('repos')`);
  const r = await js(`(() => { const t = performance.now(); const took = window.__startVoiceCommand();
    return { took, armed: ${has('armed')}, ms: performance.now() - t }; })()`);
  assert.equal(r.took, true);
  assert.ok(r.armed, 'the button shows it');
  assert.ok(r.ms < 50, `took ${r.ms} ms`);
  assert.equal(await js(`!!document.querySelector('.settings-back')`), false, 'settings is out of the way');
  await until(`(() => { const p = document.getElementById('wallpanes'); return Math.abs(p.scrollLeft - p.clientWidth) < 2; })()`, 'landing on home');
  await js(`window.__app({ state: 'rec', pauses: true })`);
  assert.ok(await js(has('rec')));
});

test('a recording already running is not replaced', opts, async () => {
  assert.equal(await js(`window.__startVoiceCommand()`), false);
  assert.equal(await js(starts), 1);
});

test('the microphone button sends it, and nothing starts while it is going up', opts, async () => {
  await js(`(() => { window.__fetch = window.fetch; window.fetch = () => new Promise(() => {}); })()`);
  await tap(MIC);
  assert.equal(await js(`window.__sent[window.__sent.length - 1].op`), 'stop');
  assert.equal(await js(`window.__startVoiceCommand()`), false);
  await js(`window.__app({ state: 'error', error: 'x' }); window.fetch = window.__fetch`);
  assert.equal(await js(`window.__startVoiceCommand()`), true, 'free again once it is over');
  assert.equal(await js(starts), 2);
  await js(`window.__app({ state: 'error', error: 'x' })`);
});

test('a page on its way out does not take a recording', opts, async () => {
  assert.equal(await js(`(() => { dispatchEvent(new Event('pagehide')); const r = window.__startVoiceCommand(); dispatchEvent(new Event('pageshow')); return r; })()`), false);
  assert.equal(await js(starts), 2);
});

const pane = `document.getElementById('wallpanes')`;
const offHome = `Math.abs(${pane}.scrollLeft - ${pane}.clientWidth)`;

test('a reset lands on home from any point of a slide to another pane, and stays there', opts, async () => {
  for (const ms of [20, 50, 100, 150, 200]) {
    await js(`(async () => { window.__showPane('repos'); await new Promise((r) => setTimeout(r, ${ms}));
      dispatchEvent(new CustomEvent('hubreset')); })()`);
    await sleep(600);
    const off = await js(offHome);
    assert.ok(off < 1, `${off} px off home after a reset ${ms} ms into the slide`);
  }
});

test('a pane asked for right after a reset is the one shown', opts, async () => {
  await js(`dispatchEvent(new CustomEvent('hubreset')); window.__showPane('repos')`);
  await until(`Math.abs(${pane}.scrollLeft - ${pane}.querySelector('.pane-repos').offsetLeft) < 2`, 'the sessions pane');
  await sleep(300);
  assert.ok(await js(`Math.abs(${pane}.scrollLeft - ${pane}.querySelector('.pane-repos').offsetLeft) < 2`), 'and it stays');
});
