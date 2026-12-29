'use strict';
// A ringer sounding a timer the hub has already ended is reported (lib/alarmlog.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAlarmLog } = require('../lib/alarmlog');

const req = { get: () => 'iPhone' };
const ring = (id) => ({ ev: 'alarmclock', at: 'ring', surface: 'phone', id, when: '2026-12-29T13:39:22' });

test('a ring for a timer already over is an error; one in time, one just crossing the end, and another item are not', () => {
  let now = 1e12;
  const errors = [], rows = [], real = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    const log = createAlarmLog({ sbWrite: async (_t, _m, row) => { rows.push(row); }, now: () => now });
    log.noteRinger(ring('t1'), req);
    log.alarmLog('hub', 'timer-end', {}, 't1');
    now += 1000; log.noteRinger(ring('t1'), req);
    now += 140000; log.noteRinger(ring('t2'), req);
    assert.deepEqual(errors, []);
    log.noteRinger(ring('t1'), req);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /phone@iphone rang a timer already over.*"over_s":141/);
    assert.equal(rows.filter((r) => r.ev === 'ring').length, 4, 'every ring is still logged');
  } finally { console.error = real; }
});
