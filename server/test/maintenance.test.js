'use strict';
// lib/maintenance.js: the daily calorie goal, worked out from food logged and weight measured. The people here are
// invented: a steady intake and a steady rate, so the true maintenance is known.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateMaintenance, estimateHistory, macroTargets } = require('../lib/maintenance');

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

test('a break in logging keeps the maintenance last measured in this phase, and new data takes over again', () => {
  const p = person(28, 1, -1), weigh = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ date: day(from + i), weight: 196 - (from + i) / 7 }));
  const gap = { ...p, today: day(6), weights: [...p.weights, ...weigh(1, 6)] };
  const seed = { start: day(-28), seed: 2200, hold: false };
  for (const phase of [null, seed]) {
    const m = estimateMaintenance({ ...gap, phase });
    assert.equal(m.source, 'held');
    assert.ok(Math.abs(m.maintenance - 3000) <= 10, m.maintenance);
  }
  // Nothing measured since the change of goal: the seed stands, not a measurement from before it.
  const flipped = estimateMaintenance({ ...gap, phase: { start: day(-3), seed: 2200, hold: false } });
  assert.deepEqual([flipped.source, flipped.maintenance], ['seeded', 2200]);
  const back = estimateMaintenance({ ...gap, today: day(24), weights: [...p.weights, ...weigh(1, 24)],
    intakeByDay: [...p.intakeByDay, ...Array.from({ length: 18 }, (_, i) => ({ date: day(6 + i), calories: 2500 }))] });
  assert.equal(back.source, 'live');
});

test('the history holds the last measurement through a break, and has none before the first', () => {
  const p = person(21, 1, -1);
  const h = estimateHistory({ ...p, today: day(8), weights: [...p.weights, { date: day(7), weight: 196 }] });
  assert.equal(h[0].maintenance, null);
  assert.ok(Math.abs(h.at(-1).maintenance - 3000) <= 10, h.at(-1).maintenance);
});

test('a weigh-in dated ahead of today is not counted yet', () => {
  const p = person(21, 1, 0), m = estimateMaintenance({ ...p, weights: [...p.weights, { date: day(30), weight: 120 }] });
  assert.deepEqual([m.source, m.maintenance, m.current_weight], ['live', 2500, 200]);
});
