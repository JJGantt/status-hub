'use strict';
// The hub's CPU against the shared-VM line (lib/cpuwatch.js): what is read, and when it reports.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createCpuWatch, parseStat } = require('../lib/cpuwatch');

// A fake machine: `tick(min, busyFrac, stealFrac)` advances the clock and the counters one minute at a time.
function machine() {
  let t = 0, user = 0, idle = 0, steal = 0;
  const errors = [], logs = [], warns = [];
  let profiles = 0;
  const watch = createCpuWatch({
    profile: async () => { profiles++; return [{ fn: 'spin lib/x.js:3', pct: 91 }]; },
    read: () => `cpu  ${user} 0 0 ${idle} 0 0 0 ${steal} 0 0\ncpu0 0 0 0 0 0 0 0 0\n`,
    now: () => t,
    log: { error: (...a) => errors.push(a.join(' ')), log: (...a) => logs.push(a.join(' ')), warn: (...a) => warns.push(a.join(' ')) },
  });
  const tick = (minutes, busy, st = 0) => {
    let last;
    for (let i = 0; i < minutes; i++) {
      t += 60e3; user += 6000 * busy; steal += 6000 * st; idle += 6000 * (1 - busy - st);
      last = watch.sample();
    }
    return last;
  };
  return { tick, errors, logs, warns, profiles: () => profiles };
}

describe('reading /proc/stat', () => {
  test('busy counts user, nice, system, irq and softirq; steal is the eighth field', () =>
    assert.deepEqual(parseStat('cpu  10 1 2 100 3 4 5 6 0 0\n'), { busy: 22, steal: 6, total: 131 }));
  test('a file with no cpu line is nothing', () => assert.equal(parseStat('intr 1 2\n'), null));
  test('no /proc (a Mac) reads nothing and reports nothing', () => {
    const errors = [];
    const w = createCpuWatch({ read: () => { const e = new Error('no'); e.code = 'ENOENT'; throw e; }, log: { error: (m) => errors.push(m), log() {} } });
    assert.equal(w.sample(), null);
    assert.deepEqual(errors, []);
  });
  test('an unreadable file is reported once, not every minute', () => {
    const errors = [];
    const w = createCpuWatch({ read: () => 'garbage', log: { error: (m) => errors.push(m), log() {} } });
    w.sample(); w.sample(); w.sample();
    assert.equal(errors.length, 1);
  });
});

describe('the average against the line', () => {
  test('ordinary load (3% of a core, what the hub runs at on shared-cpu-1x) reports nothing and rides on the beat', () => {
    const m = machine();
    const info = m.tick(400, 0.03);
    assert.deepEqual(m.errors, []);
    assert.ok(Math.abs(info.cpu_avg - 0.03) < 1e-6);
    assert.equal(info.cpu_span_h, 6);
  });
  test('an average past 4.5% over six hours is raised once, and cleared when it falls back', () => {
    const m = machine();
    m.tick(120, 0.01);
    m.tick(400, 0.06);
    assert.equal(m.errors.length, 1);
    assert.match(m.errors[0], /averaged 4\.5\d% of a core .* past 4\.50%/);
    m.tick(400, 0.01);
    assert.equal(m.errors.length, 1);
    assert.ok(m.logs.some((l) => /back to/.test(l)));
    m.tick(400, 0.06);
    assert.equal(m.errors.length, 2, 'a second episode is raised again');
  });
  test('a busy first hour after a restart is not judged until an hour has passed', () => {
    const m = machine();
    m.tick(30, 0.2);
    assert.deepEqual(m.errors, []);
  });
  test("a restart's start-up is left out of the average: a minute of boot CPU then steady 3.5% is not raised", () => {
    const m = machine();
    m.tick(2, 0.5);                       // ~60 CPU-seconds of start-up
    const info = m.tick(80, 0.035);
    assert.deepEqual(m.errors, []);
    assert.ok(Math.abs(info.cpu_avg - 0.035) < 1e-6, `average ${info.cpu_avg}`);
  });
  test('the average counts only settled minutes, so it is judged an hour after start-up ends', () => {
    const m = machine();
    m.tick(70, 0.06);
    assert.deepEqual(m.errors, [], 'only 55 settled minutes so far');
    m.tick(10, 0.06);
    assert.equal(m.errors.length, 1);
  });
});

describe('steal', () => {
  test('any real steal over five minutes is raised once while it lasts', () => {
    const m = machine();
    m.tick(10, 0.01);
    m.tick(10, 0.06, 0.5);
    const steal = m.errors.filter((e) => /steal/.test(e));
    assert.equal(steal.length, 1);
    m.tick(10, 0.01);
    assert.ok(m.logs.some((l) => /steal is back/.test(l)));
  });
});

describe('naming what holds the CPU', () => {
  const settle = () => new Promise((r) => setImmediate(r));
  test('a busy minute is profiled and reported with its functions, not again within ten minutes', async () => {
    const m = machine();
    m.tick(2, 0.03); m.tick(3, 0.8); await settle();
    assert.equal(m.warns.length, 1);
    assert.match(m.warns[0], /wanted 80\.00% of a core.*91% spin lib\/x\.js:3/);
    m.tick(10, 0.8); await settle();
    assert.equal(m.profiles(), 2);
  });
  test('a throttled hub counts what was withheld from it', async () => {
    const m = machine();
    m.tick(1, 0.03); m.tick(1, 0.06, 0.9); await settle();
    assert.equal(m.profiles(), 1);
  });
  test('ordinary load is not profiled', async () => {
    const m = machine();
    m.tick(30, 0.05); await settle();
    assert.equal(m.profiles(), 0);
  });
  test('a real profile names the function that is spinning', async () => {
    const { profileSelf } = require('../lib/cpuprofile');
    function spinHard() { const end = Date.now() + 150; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); return x; }
    const p = profileSelf(200);
    await new Promise((r) => setTimeout(r, 30));
    spinHard();
    assert.ok((await p).some((f) => /spinHard/.test(f.fn)));
  });
});
