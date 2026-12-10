'use strict';
// The rows /api/location/points stores (lib/locationrows.js): what is kept, what is dropped, and that
// every value fits its column, since one value Postgres refuses fails the whole batch on every resend.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { locationRows } = require('../lib/locationrows');

const NOW = '2026-12-10T21:50:00.000Z';
const fix = (o = {}) => ({ at: '2026-12-10T21:50:11Z', lat: 30.3, lon: -81.4, ...o });

test('a full fix keeps every field', () => {
  const [r] = locationRows('phone', [fix({ h_acc: 5, alt: 3.5, v_acc: 4, speed: 2.9, course: 272.8, floor: 4, source: 'move' })], NOW);
  assert.deepEqual(r, { device: 'phone', at: '2026-12-10T21:50:11.000Z', lat: 30.3, lon: -81.4, h_acc: 5, alt: 3.5,
    v_acc: 4, speed: 2.9, course: 272.8, floor: 4, source: 'move', received_at: NOW });
});

test('a value too small for a real column is stored as 0', () => {
  const [r] = locationRows('watch', [fix({ speed: 2.3278116611265505e-78, course: -1e-50, alt: 1e-30 })], NOW);
  assert.equal(r.speed, 0);
  assert.equal(r.course, 0);
  assert.equal(r.alt, 1e-30);
});

test('a value too large for its column, or not a finite number, is stored as null', () => {
  const [r] = locationRows('phone', [fix({ h_acc: 1e39, v_acc: -1e300, speed: NaN, course: '12', floor: 40000 })], NOW);
  assert.equal(r.h_acc, null);
  assert.equal(r.v_acc, null);
  assert.equal(r.speed, null);
  assert.equal(r.course, null);
  assert.equal(r.floor, null);
});

test('fixes without a position or a valid time are dropped, and a repeated instant is kept once', () => {
  const rows = locationRows('mac', [fix(), fix({ lat: 'x' }), fix({ at: 'nope' }), null, fix({ lat: 31 })], NOW);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lat, 30.3);
});

test('an unknown source is stored as null', () => {
  assert.equal(locationRows('phone', [fix({ source: 'teleport' })], NOW)[0].source, null);
});
