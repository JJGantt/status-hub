'use strict';
// lib/maintenance.js: the daily calorie goal, worked out from food logged and weight measured. The people here are
// invented: a steady intake and a steady rate, so the true maintenance is known.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateMaintenance, macroTargets } = require('../lib/maintenance');

const T = '2026-06-30';
const day = (n) => new Date(Date.parse(T + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
// `n` days of 2500 kcal, weighing in every `every` days, changing `rate` lb a week.
const person = (n, every, rate) => ({
  today: T,
  intakeByDay: Array.from({ length: n }, (_, i) => ({ date: day(i - n), calories: 2500 })),
  weights: Array.from({ length: n + 1 }, (_, i) => ({ date: day(i - n), weight: 200 + (rate / 7) * i })).filter((_, i) => i % every === 0),
});

test('maintenance is right for a cut and for a bulk, however long the window and however far apart the weigh-ins', () => {
  // A pound a week lost is 500 kcal a day; a pound a week gained is 357 (2500 a lb).
  for (const [n, every, rate, truth] of [[21, 1, 0, 2500], [14, 1, -2, 3500], [14, 1, -1, 3000], [21, 1, -1, 3000],
    [21, 3, -2, 3500], [21, 7, -2, 3500], [14, 1, 1, 2143], [21, 1, 1, 2143]]) {
    const m = estimateMaintenance(person(n, every, rate));
    assert.equal(m.source, 'live');
    assert.ok(Math.abs(m.maintenance - truth) <= 10, `${n} days, every ${every}, ${rate} lb/wk: ${m.maintenance}, not ${truth}`);
    assert.ok(Math.abs(m.trend_lb_per_week - rate) <= 0.02, `trend ${m.trend_lb_per_week}, not ${rate}`);
  }
});

test('the goal is maintenance plus the surplus, protein and fat follow bodyweight and carbs take the rest', () => {
  const m = estimateMaintenance({ ...person(21, 1, 0), surplus: 150 });
  assert.deepEqual(m.target_macros, { calories: 2650, protein_g: 200, fat_g: 80, carbs_g: 283 });
  assert.equal(macroTargets(4000, 150).fat_g, 89);   // never under a fifth of the calories
});

test('at a change of goal the window starts at the change, and the seed holds until the new phase has its own data', () => {
  const p = person(28, 1, -1), seed = 2900;
  const early = estimateMaintenance({ ...p, phase: { start: day(-6), seed, hold: false } });
  assert.deepEqual([early.source, early.maintenance, early.window_start], ['seeded', seed, day(-6)]);
  const later = estimateMaintenance({ ...p, phase: { start: day(-16), seed, hold: false } });
  assert.deepEqual([later.source, later.window_start], ['live', day(-16)]);
  assert.ok(Math.abs(later.maintenance - 3000) <= 10, later.maintenance);
});
