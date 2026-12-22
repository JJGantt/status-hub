'use strict';
// public/heardpop.js: the heard-you pop plays only on screen and never while the app records, and a pop
// already under way stops the moment a recording starts, so it cannot interrupt the recording.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/heardpop.js'), 'utf8')));

function fakeAudio() {
  const a = { playing: false, currentTime: 0, plays: 0 };
  a.play = () => { a.playing = true; a.plays++; return Promise.resolve(); };
  a.pause = () => { a.playing = false; };
  return a;
}

test('it plays on screen, logs each pop, and is held while the app records', async () => {
  const { heardPop } = await load();
  const sound = fakeAudio(), logged = [];
  let shown = true, recording = false;
  const pop = heardPop(sound, { shown: () => shown, recording: () => recording, log: (f) => logged.push(f) });
  assert.equal(pop.play(), true);
  assert.equal(sound.plays, 1);
  recording = true;
  assert.equal(pop.play(), false);
  shown = false; recording = false;
  assert.equal(pop.play(), false);
  assert.equal(sound.plays, 1);
  assert.deepEqual(logged, [{ played: true }, { played: false, held: 'recording' }, { played: false }]);
});

test('a pop started just before a recording is stopped when the recording starts', async () => {
  const { heardPop } = await load();
  const sound = fakeAudio();
  const pop = heardPop(sound, { shown: () => true, recording: () => false, log: null });
  pop.play();
  sound.currentTime = 0.05;
  assert.equal(sound.playing, true);
  pop.stop();
  assert.equal(sound.playing, false);
  assert.equal(sound.currentTime, 0);
});

test('a failing media element never throws into the page', async () => {
  const { heardPop } = await load();
  const sound = { play: () => Promise.reject(new Error('NotAllowedError')), pause: () => { throw new Error('gone'); } };
  const pop = heardPop(sound, { shown: () => true, recording: () => false, log: null });
  assert.equal(pop.play(), true);
  pop.stop();
});
