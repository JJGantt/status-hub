'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { stateOf, backstopMayRecord, BACKSTOP_SETTLE_MS } = require('../lib/door');

test('SwitchBot spellings normalise', () => {
  assert.deepEqual(stateOf({ lockState: 'LOCKED', doorState: 'OPENED' }), { lock: 'locked', door: 'opened' });
  assert.deepEqual(stateOf({ lockState: 'unlocked', doorState: 'close' }), { lock: 'unlocked', door: 'closed' });
  assert.deepEqual(stateOf({ lockState: 'JAMMED' }), { lock: 'jammed', door: null });
  assert.deepEqual(stateOf({}), { lock: null, door: null });
});

test('the backstop compares a cloud read only once no door event has landed for the settle time', () => {
  const now = Date.parse('2026-12-11T16:33:28.849Z');
  // The case it exists for: the Pi recorded the door opening 171 ms before the cloud still said closed.
  assert.equal(backstopMayRecord(Date.parse('2026-12-11T16:33:28.678Z'), now), false);
  assert.equal(backstopMayRecord(now - BACKSTOP_SETTLE_MS + 1, now), false);
  assert.equal(backstopMayRecord(now - BACKSTOP_SETTLE_MS, now), true);
  assert.equal(backstopMayRecord(now - 10 * 60e3, now), true);
  assert.equal(backstopMayRecord(null, now), true);
});
