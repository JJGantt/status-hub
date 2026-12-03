'use strict';
// Withings measure groups -> weight_log rows (lib/withings.js weightRows), and the OAuth state check.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { weightRows, signState, checkState } = require('../lib/withings');
const { setTZ } = require('../lib/dates');

setTZ('America/New_York');
// 2026-12-03 12:30:15 UTC = 07:30:15 in New York.
const AT = Date.UTC(2026, 11, 3, 12, 30, 15) / 1000;
const grp = (over = {}) => ({ grpid: 555, attrib: 0, date: AT, category: 1, measures: [{ value: 82150, type: 1, unit: -3 }], ...over });

test('a weigh-in becomes one row: pounds to a tenth, stamped at local wall clock, keyed by group id', () => {
  const { rows, ambiguous } = weightRows([grp()]);
  assert.deepEqual(rows, [{ date: '2026-12-03', weight_lbs: 181.1, logged_at: '2026-12-03T07:30:15', source: 'withings', external_id: '555' }]);
  assert.deepEqual(ambiguous, []);
});
test('the local date is the day he stepped on, not the UTC one', () => {
  const late = Date.UTC(2026, 11, 4, 2, 0, 0) / 1000;  // 9pm on the 3rd in New York
  assert.equal(weightRows([grp({ date: late })]).rows[0].date, '2026-12-03');
});
test('goals and groups with no weight measure are skipped', () => {
  assert.deepEqual(weightRows([grp({ category: 2 }), grp({ measures: [{ value: 20, type: 6, unit: 0 }] })]).rows, []);
});
test('a reading Withings could not attribute is held out, not logged as his', () => {
  const { rows, ambiguous } = weightRows([grp({ attrib: 1 })]);
  assert.deepEqual(rows, []);
  assert.equal(ambiguous.length, 1);
});
test('manual entries in the Withings app count', () => {
  assert.equal(weightRows([grp({ attrib: 2 })]).rows.length, 1);
});
test('state: accepts its own signature for half an hour, nothing forged or stale', () => {
  const now = Date.now();
  const s = signState('k', now);
  assert.equal(checkState('k', s, now + 60e3), true);
  assert.equal(checkState('other', s, now), false);
  assert.equal(checkState('k', s, now + 31 * 60e3), false);
  assert.equal(checkState('k', s.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')), now), false);
  assert.equal(checkState('k', undefined, now), false);
});
