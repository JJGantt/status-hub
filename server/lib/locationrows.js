'use strict';
// The location_points rows for one batch of fixes (routes/healthdata.js, docs/LOCATION.md).
//
// h_acc, alt, v_acc, speed and course are `real` (float4) columns, and Postgres rejects the whole upsert
// when one value is outside float4: CoreLocation can report a speed like 2.3e-78, which is zero, and one
// such value would refuse the batch on every resend. So a magnitude below float4's smallest normal is
// stored as 0, and one past its largest as null (unknown).
const DEVICES = new Set(['phone', 'watch', 'mac']);
// Which event produced a point (data-layer 00165); anything else is stored as null.
const SOURCES = new Set(['arrive', 'depart', 'move', 'fix']);
const FLOAT4_MIN = 1.1754943508222875e-38;
const FLOAT4_MAX = 3.4028234663852886e38;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const real = (v) => {
  const n = num(v);
  if (n == null || Math.abs(n) > FLOAT4_MAX) return null;
  return Math.abs(n) < FLOAT4_MIN ? 0 : n;
};

function locationRows(device, points, now) {
  const seen = new Set();
  return (Array.isArray(points) ? points : [])
    .filter((p) => p && num(p.lat) != null && num(p.lon) != null && typeof p.at === 'string' && !Number.isNaN(Date.parse(p.at)))
    .map((p) => ({ device, at: new Date(p.at).toISOString(), lat: p.lat, lon: p.lon, h_acc: real(p.h_acc), alt: real(p.alt),
      v_acc: real(p.v_acc), speed: real(p.speed), course: real(p.course),
      floor: Number.isInteger(p.floor) && Math.abs(p.floor) <= 32767 ? p.floor : null,
      source: SOURCES.has(p.source) ? p.source : null, received_at: now }))
    // One upsert cannot touch a row twice, and two fixes stamped the same millisecond would.
    .filter((r) => !seen.has(r.at) && seen.add(r.at));
}

module.exports = { locationRows, LOCATION_DEVICES: DEVICES };
