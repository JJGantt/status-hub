'use strict';
// The day starts at 4am on the wall clock (lib/dates.js), the two days a year the clocks change included.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const dates = require('../lib/dates');

const at = (t, iso) => { t.mock.timers.enable({ apis: ['Date'], now: Date.parse(iso) }); return dates.nutritionWindow().day; };
for (const [name, iso, day] of [
  ['an ordinary day, before 4am', '2026-12-27T03:59:00-05:00', '2026-12-26'],
  ['an ordinary day, at 4am', '2026-12-27T04:00:00-05:00', '2026-12-27'],
  ['spring forward, before 4am', '2026-03-08T03:59:00-04:00', '2026-03-07'],
  ['spring forward, at 4am', '2026-03-08T04:00:00-04:00', '2026-03-08'],
  ['fall back, before 4am', '2026-11-01T03:59:00-05:00', '2026-10-31'],
  ['fall back, at 4am', '2026-11-01T04:00:00-05:00', '2026-11-01'],
]) test(name, (t) => {
  dates.setTZ('America/New_York');
  assert.equal(at(t, iso), day);
  assert.equal(dates.lastNTrainingDays(2)[1], day);
});

test('a logged time belongs to the 4am day it was logged in', () => {
  assert.equal(dates.dayBucketOf('2026-03-08T03:59:59'), '2026-03-07');
  assert.equal(dates.dayBucketOf('2026-03-08T04:00:00'), '2026-03-08');
  assert.equal(dates.dayBucketOf('2027-01-01T01:00:00'), '2026-12-31');
});
