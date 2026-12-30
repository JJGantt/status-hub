'use strict';
// The live wind's upstream: what a failed fetch reports, and what stands in for the dock.
const test = require('node:test');
const assert = require('node:assert');
const { createLiveWind } = require('../lib/livewind');

const ago = (min) => new Date(Date.now() - min * 60000);
const dock = (min) => ({ data: [{ t: ago(min).toISOString().slice(0, 16).replace('T', ' '), s: '8', d: '90', g: '10' }] });
const metar = (min) => [{ obsTime: Math.floor(ago(min) / 1000), wspd: 12, wdir: 270 }];

async function run(t, { noaa, knrb = () => Response.json([]), seed }) {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const asked = [], warned = [], stored = [];
  globalThis.fetch = async (url) => {
    const dockFeed = String(url).includes('tidesandcurrents');
    asked.push(dockFeed ? 'dock' : 'KNRB');
    return dockFeed ? noaa() : knrb();
  };
  const wind = createLiveWind({ store: async (rows) => { stored.push(...rows); }, warn: (m) => warned.push(m), error: (m) => assert.fail(m) });
  if (seed != null) wind.seed([{ ts: ago(seed), wind_kts: 5, gust_kts: 6, wind_dir_deg: 90 }]);
  await wind.tick();
  return { wind, asked, warned, stored };
}

test('a gateway page is reported by its status alone', async (t) => {
  const { warned } = await run(t, { seed: 5, noaa: () => new Response('<html><h1>504 Gateway Time-out</h1></html>', { status: 504 }) });
  assert.deepEqual(warned, ['[live-wind] fetch failed: HTTP 504']);
});

test("a refusal carries the API's own reason", async (t) => {
  const { warned } = await run(t, { seed: 5, noaa: () => Response.json({ error: { message: ' No data was found. ' } }, { status: 400 }) });
  assert.deepEqual(warned, ['[live-wind] fetch failed: HTTP 400: No data was found.']);
});

test('a refusal in another shape carries its text, and a long one says it was cut', async (t) => {
  const { warned } = await run(t, { seed: 5, noaa: () => new Response('x'.repeat(500), { status: 400 }) });
  assert.equal(warned[0], `[live-wind] fetch failed: HTTP 400: ${'x'.repeat(200)}… (cut)`);
});

test('a failed fetch keeps a recent dock reading and leaves KNRB alone', async (t) => {
  const { wind, asked, stored } = await run(t, { seed: 10, noaa: () => new Response('', { status: 504 }) });
  assert.equal(wind.current().station, 'MYPF1');
  assert.deepEqual(asked, ['dock']);
  assert.equal(stored.length, 0);
});

test('KNRB stands in once the dock is old, and that is counted', async (t) => {
  const { wind, warned } = await run(t, { seed: 60, noaa: () => new Response('', { status: 504 }), knrb: () => Response.json(metar(20)) });
  assert.equal(wind.current().station, 'KNRB');
  assert.match(warned[1], /dock quiet — using KNRB/);
});

test('a good fetch stores the reading and warns of nothing', async (t) => {
  const { wind, warned, stored } = await run(t, { noaa: () => Response.json(dock(6)) });
  assert.equal(wind.current().kts, 8);
  assert.equal(stored.length, 1);
  assert.deepEqual(warned, []);
});
