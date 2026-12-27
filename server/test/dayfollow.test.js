'use strict';
// The day a heat-map card's detail follows (public/dayfollow.js): today until a day is picked, and
// still today after the 4am rollover.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../public/dayfollow.js'), 'utf8');
const load = import('data:text/javascript,' + encodeURIComponent(src));

test('nothing picked shows today', async () => {
  const { followToday } = await load;
  assert.equal(followToday(null, null, '2026-12-27'), '2026-12-27');
});
test('showing today moves to the new day when the day rolls over', async () => {
  const { followToday } = await load;
  assert.equal(followToday('2026-12-27', '2026-12-27', '2026-12-28'), '2026-12-28');
});
test('a day picked on purpose is kept, across frames and across the rollover', async () => {
  const { followToday } = await load;
  assert.equal(followToday('2026-12-20', '2026-12-27', '2026-12-27'), '2026-12-20');
  assert.equal(followToday('2026-12-20', '2026-12-27', '2026-12-28'), '2026-12-20');
});
test('today stays selected while the day does not change, and a frame without a date changes nothing', async () => {
  const { followToday } = await load;
  assert.equal(followToday('2026-12-27', '2026-12-27', '2026-12-27'), '2026-12-27');
  assert.equal(followToday('2026-12-27', '2026-12-27', undefined), '2026-12-27');
});
