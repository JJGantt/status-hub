'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { stagesOf, hubStage, hubStages, judge, makeTracker, RECENT_N } = require('../lib/latency');

const DAY = 86400000;
const NOW = Date.parse('2026-11-22T20:00:00Z');

test('stagesOf: hub time keyed by how the audio came, pickup, and time to first words', () => {
  assert.deepStrictEqual(stagesOf({
    hub_ms: 1400, audio_via: 'live', hub_received: '2026-11-22T13:57:36.000Z', hub_enqueued: '2026-11-22T13:57:37.400Z',
    worker_start: '2026-11-22T13:57:38.000Z', first_output: '2026-11-22T13:57:42.000Z',
  }), { 'hub:live': 1400, pickup: 600, first_output: 4000 });
  assert.deepStrictEqual(stagesOf({ hub_ms: 900 }), { 'hub:upload': 900 });
  // A clip over a minute is judged apart from short commands, per minute of audio.
  assert.deepStrictEqual(stagesOf({ hub_ms: 9000, audio_via: 'upload', clip_s: 900 }), { 'hub:upload:per-audio-min': 600 });
  assert.deepStrictEqual(hubStage('live', 1200, 120), ['hub:live:per-audio-min', 600]);
  assert.deepStrictEqual(hubStage(undefined, 1200, 30), ['hub:upload', 1200]);
  assert.deepStrictEqual(stagesOf({ hub_ms: 900, clip_s: 20 }), { 'hub:upload': 900 });
  // A clip of 30s to a minute is its own stage, judged whole.
  assert.deepStrictEqual(hubStage('live', 1720, 39.6), ['hub:live:30-60s', 1720]);
  assert.deepStrictEqual(hubStage('live', 1720, 60), ['hub:live:30-60s', 1720]);
  assert.deepStrictEqual(stagesOf(null), {});
  // A stamp missing or out of order is no sample, never a negative one.
  assert.deepStrictEqual(stagesOf({ hub_enqueued: '2026-11-22T13:57:37Z', worker_start: '2026-11-22T13:57:30Z' }), {});
});

const history = (n, value, ageDays = 3) => Array.from({ length: n }, (_, i) => ({ at: NOW - ageDays * DAY + i * 60000, ms: value }));

test('judge: several times slower than the fortnight before is slow', () => {
  const v = judge([...history(20, 3500), ...history(RECENT_N, 14000, 0)], NOW);
  assert.strictEqual(v.slow, true);
  assert.strictEqual(v.baseline, 3500);
  assert.strictEqual(v.recent, 14000);
});

test('judge: one slow command among normal ones is not a regression', () => {
  const recent = [...history(RECENT_N - 1, 3500, 0), { at: NOW, ms: 30000 }];
  assert.strictEqual(judge([...history(20, 3500), ...recent], NOW).slow, false);
});

test('judge: doubling a stage that takes milliseconds is not worth an incident', () => {
  assert.strictEqual(judge([...history(20, 200), ...history(RECENT_N, 600, 0)], NOW).slow, false);
});

test('judge: too little history, or only history from today, judges nothing', () => {
  assert.strictEqual(judge([...history(5, 3500), ...history(RECENT_N, 14000, 0)], NOW).slow, false);
  assert.strictEqual(judge([...history(20, 3500, 0.2), ...history(RECENT_N, 14000, 0)], NOW).slow, false);
  assert.strictEqual(judge([...history(20, 3500, 30), ...history(RECENT_N, 14000, 0)], NOW).slow, false);
});

test('tracker: reports a regression once, and again only after it recovered', () => {
  const said = [];
  let clock = NOW;
  const t = makeTracker({ report: (m) => said.push(m), now: () => clock });
  t.seed(Array.from({ length: 20 }, (_, i) => ({ id: 'old' + i, created_at: new Date(NOW - 3 * DAY + i * 60000).toISOString(), timing: { hub_ms: 3500 } })));
  for (let i = 0; i < 10; i++) t.sample('hub:upload', 14000);
  assert.strictEqual(said.length, 1);
  assert.match(said[0], /hub:upload median 14000ms .* against 3500ms/);
  for (let i = 0; i < RECENT_N; i++) t.sample('hub:upload', 3500);
  for (let i = 0; i < RECENT_N; i++) t.sample('hub:upload', 14000);
  assert.strictEqual(said.length, 2);
});

test('tracker: a regression already in the history it starts with is not reported again', () => {
  const said = [];
  let clock = NOW;
  const t = makeTracker({ report: (m) => said.push(m), now: () => clock });
  const row = (id, at, ms) => ({ id, created_at: new Date(at).toISOString(), timing: { hub_ms: ms } });
  t.seed([
    ...Array.from({ length: 20 }, (_, i) => row('old' + i, NOW - 3 * DAY + i * 60000, 3500)),
    ...Array.from({ length: RECENT_N }, (_, i) => row('slow' + i, NOW - 3600000 + i * 60000, 14000)),
  ]);
  t.sample('hub:upload', 2300);
  assert.strictEqual(said.length, 0);
  for (let i = 0; i < RECENT_N; i++) t.sample('hub:upload', 3500);
  for (let i = 0; i < RECENT_N; i++) t.sample('hub:upload', 14000);
  assert.strictEqual(said.length, 1);
});

test('tracker: a request is counted once its run has started answering, and only once', () => {
  const t = makeTracker({ report: () => {}, now: () => NOW });
  const row = { id: 'r1', timing: { hub_ms: 1000, hub_received: '2026-11-22T19:00:00Z', worker_start: '2026-11-22T19:00:02Z', first_output: '2026-11-22T19:00:05Z' } };
  t.request({ id: 'r1', timing: { hub_ms: 1000 } });   // enqueued, not yet answered
  t.request(row);
  t.request(row);
  assert.strictEqual(t._series.get('hub:upload').length, 1);
  assert.strictEqual(t._series.get('first_output').length, 1);
});

test('tracker: a run of half-minute commands among short ones is no regression', () => {
  // Live watch commands on 2026-12-08: short ones at ~0.5-0.9s, then three of 36-43s at 1.7-1.9s, which
  // is what clips of that length always take. Judged in one stage they read as a slowdown.
  const reports = [];
  let t = NOW - 5 * DAY;
  const tr = makeTracker({ report: (m) => reports.push(m), now: () => t });
  for (let i = 0; i < 20; i++) { t += 60000; tr.sample(...hubStage('live', 650, 8)); }
  for (let i = 0; i < 12; i++) { t += 60000; tr.sample(...hubStage('live', 1330, 45)); }
  t = NOW;
  for (const [clip, ms] of [[9.4, 511], [5.2, 621], [43.1, 1927], [36, 1807], [39.6, 1720]]) {
    t += 60000; tr.sample(...hubStage('live', ms, clip));
  }
  assert.deepStrictEqual(reports, []);
  // Half-minute commands taking three times as long are still reported.
  for (let i = 0; i < 5; i++) { t += 60000; tr.sample(...hubStage('live', 4000, 40)); }
  assert.strictEqual(reports.length, 1);
  assert.match(reports[0], /hub:live:30-60s/);
});

test('tracker: a run of longer dictations that each go faster per minute is no regression', () => {
  // Uploads over a minute from 2026-11-30 to 12-07: the recent five are 7-15 minute clips, whose
  // whole-clip times doubled the median while each took less time per minute of audio than before.
  const base = [[114.8, 2828], [69.7, 1221], [95.8, 1630], [439.2, 8092], [177.5, 2451], [67.1, 1762],
    [60.2, 2173], [392.3, 3007], [71.1, 1883], [124.3, 2328], [229, 4371]];
  const recent = [[417.5, 5272], [909, 10638], [83.7, 2130], [739.4, 7213], [564.6, 5846]];
  const reports = [];
  let t = NOW - 5 * DAY;
  const tr = makeTracker({ report: (m) => reports.push(m), now: () => t });
  for (const [clip, ms] of base) { t += 60000; tr.sample(...hubStage('upload', ms, clip)); }
  t = NOW;
  for (const [clip, ms] of recent) { t += 60000; tr.sample(...hubStage('upload', ms, clip)); }
  assert.deepStrictEqual(reports, []);
  // The same clips taking four times as long is reported: over twice the usual time per minute.
  for (const [clip, ms] of recent) { t += 60000; tr.sample(...hubStage('upload', ms * 4, clip)); }
  assert.strictEqual(reports.length, 1);
  assert.match(reports[0], /hub:upload:per-audio-min/);
});

// The commands of 2026-12-26: [enqueued, worker_start, finished]; the second and the last two were spoken
// while the one before was still running, and each was taken within about a second of that run's end.
const QUEUED = [
  ['16:15:05.617', '16:15:06.748', '16:15:31.200'],
  ['16:15:13.655', '16:15:32.443', '16:15:41.745'],
  ['16:42:30.628', '16:42:31.801', '16:43:03.100'],
  ['16:42:44.759', '16:43:04.685', '16:43:20.006'],
  ['16:43:16.419', '16:43:20.528', '16:43:39.100'],
];
const at = (hms) => `2026-12-26T${hms}Z`;
const command = (id, [enq, start, fin], worker = 'fly') => {
  const timing = { hub_ms: 500, hub_enqueued: at(enq), worker_start: at(start), first_output: new Date(Date.parse(at(start)) + 1500).toISOString(), worker };
  return { answering: { id, timing }, done: { id, timing: { ...timing, finished: at(fin) } } };
};
const pickupHistory = () => Array.from({ length: 20 }, (_, i) => {
  const e = Date.parse(at('12:00:00')) - 3 * DAY + i * 600000, iso = (ms) => new Date(ms).toISOString();
  return { id: 'old' + i, created_at: iso(e), timing: { hub_ms: 500, worker: 'fly', hub_enqueued: iso(e), worker_start: iso(e + 1000), first_output: iso(e + 2500), finished: iso(e + 9000) } };
});

test('tracker: commands spoken while the one before is running are no slow pickup', () => {
  const said = [];
  const t = makeTracker({ report: (m) => said.push(m), now: () => Date.parse(at('16:44:00')) });
  t.seed(pickupHistory());
  QUEUED.forEach((c, i) => { const r = command('q' + i, c); t.request(r.answering); t.request(r.done); });
  assert.deepStrictEqual(said, []);
  for (const s of t._series.get('pickup').slice(-RECENT_N)) assert.ok(s.ms < 1700, `pickup ${s.ms}`);
  // The wait itself is still measured, apart.
  assert.deepStrictEqual(t._series.get('pickup:queued').map((s) => s.ms), [18788, 19926, 4109]);
});

test('tracker: the same waits with nothing running ahead, or only on another worker, are reported', () => {
  for (const other of [false, true]) {
    const said = [];
    const t = makeTracker({ report: (m) => said.push(m), now: () => Date.parse(at('16:44:00')) });
    t.seed(pickupHistory());
    QUEUED.forEach((c, i) => {
      const r = command('q' + i, c);
      if (other) t.request({ id: 'p' + i, timing: { worker: 'pi', finished: at(c[2]) } });
      t.request(r.answering);
    });
    assert.ok(said.some((m) => /slower: pickup median 4109ms/.test(m)), said.join('\n'));
  }
});

test('tracker: a worker slow to take the next command once free is reported', () => {
  const said = [];
  const t = makeTracker({ report: (m) => said.push(m), now: () => Date.parse(at('16:44:00')) });
  t.seed([...pickupHistory(), { id: 'ahead', created_at: at('16:00:00'), timing: { hub_ms: 500, worker: 'fly', finished: at('16:00:10') } }]);
  for (let i = 0; i < RECENT_N; i++) t.request(command('s' + i, ['16:00:05', '16:00:20', '16:00:30']).answering);
  assert.strictEqual(said.filter((m) => /slower: pickup median 10000ms/.test(m)).length, 1);
});

test('a watch upload: its network and the hub work after it are separate stages', () => {
  assert.deepStrictEqual(stagesOf({ hub_ms: 2191, audio_in_ms: 1845, audio_via: 'upload', clip_s: 16.4 }, 'watch-cmd'),
    { 'hub:upload:watch': 346, 'arrive:upload:watch': 1845 });
  assert.deepStrictEqual(hubStages('upload', 1500, 50, 'watch-cmd', 1000), [['hub:upload:watch:30-60s', 500], ['arrive:upload:watch:30-60s', 1000]]);
  // A stream's audio_in is the hub's own wait and remux, and the web's arrival is not judged apart.
  assert.deepStrictEqual(hubStages('live', 1329, 15, 'watch-cmd', 1001), [['hub:live:watch', 1329]]);
  assert.deepStrictEqual(hubStages('upload', 900, 15, 'web', 40), [['hub:upload', 900]]);
  assert.deepStrictEqual(hubStages('upload', 900, 15, 'watch-cmd', undefined), [['hub:upload:watch', 900]]);
});

test('tracker: a watch network getting slower is counted; the hub getting slower on its uploads is raised', () => {
  const said = [], counted = [];
  const t = makeTracker({ report: (m) => said.push(m), count: (m) => counted.push(m), now: () => NOW });
  const row = (id, at, hub, arrive) => ({ id, created_at: new Date(at).toISOString(), source: 'watch-cmd',
    timing: { hub_ms: hub, audio_in_ms: arrive, audio_via: 'upload', first_output: '2026-11-22T13:57:42.000Z' } });
  t.seed(Array.from({ length: 20 }, (_, i) => row('old' + i, NOW - 3 * DAY + i * 60000, 900, 500)));
  for (let i = 0; i < RECENT_N; i++) t.request(row('net' + i, NOW, 2600, 2200));
  assert.strictEqual(said.length, 0);
  assert.match(counted[0], /arrive:upload:watch median 2200ms/);
  for (let i = 0; i < RECENT_N; i++) t.request(row('hub' + i, NOW, 5500, 500));
  assert.match(said[0], /hub:upload:watch median 5000ms/);
});
