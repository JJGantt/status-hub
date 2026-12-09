'use strict';
// buildUsage: the newest claude_usage row turned into the fills the wall bars, the phone and the watch draw.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUsage } = require('../lib/usage');

const { buildUsage } = createUsage({ sb: async () => [] });
const inMin = (m) => new Date(Date.now() + m * 60000).toISOString();

test('both windows: each fill with its minutes to reset', () => {
  const u = buildUsage({ five_hour_pct: 16, five_hour_resets_at: inMin(107), seven_day_pct: 96,
    seven_day_resets_at: inMin(6327), observed_at: 'x' });
  assert.equal(u.five_hour.pct, 16);
  assert.equal(u.five_hour.resets_in_min, 107);
  assert.equal(u.seven_day.pct, 96);
  assert.equal(u.observed_at, 'x');
});

test('a plan with no 5-hour limit: five_hour is null, the weekly window is drawn alone', () => {
  const u = buildUsage({ five_hour_pct: null, five_hour_resets_at: null, seven_day_pct: 0,
    seven_day_resets_at: inMin(6326), observed_at: 'x' });
  assert.equal(u.five_hour, null);
  assert.equal(u.seven_day.pct, 0);
  assert.equal(u.seven_day.resets_in_min, 6326);
});

test('a window whose reset has passed reads empty', () => {
  const u = buildUsage({ five_hour_pct: 92, five_hour_resets_at: inMin(-1), seven_day_pct: 40,
    seven_day_resets_at: inMin(60), observed_at: 'x' });
  assert.deepEqual(u.five_hour, { pct: 0, resets_at: null, resets_in_min: null });
  assert.equal(u.seven_day.pct, 40);
});

test('no reading at all is null', () => {
  assert.equal(buildUsage(null), null);
});
