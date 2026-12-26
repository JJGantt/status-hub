'use strict';
// COMMANDS GETTING SLOWER IS A FAILURE, even when every one of them succeeds. Nothing throws when a
// stage that took 3s starts taking 14s — the damaged-capture probe did exactly that for days — so the
// only way to see it is to compare each command against the ones before it.
//
// Every command's stages are read from `voice_requests.timing` (HUB-INTERNALS.md § Command timing), plus
// the hub stage of a dictation, which has no row and is fed straight from /api/voice-command. When a
// stage's RECENT median (its last RECENT_N samples) is at least SLOW_RATIO times its BASELINE median
// (samples between one and fourteen days old) and at least SLOW_MIN_MS more, it is reported as an
// error, which makes the ops responder open an incident. Once per regression: it is reported again
// only after that stage has come back under RECOVER_RATIO. The thresholds are a first guess; the
// incident agent that investigates a false alarm is the one that tunes them.

const RECENT_N = 5;
const BASELINE_MIN_N = 10;
const SLOW_RATIO = 2;
const RECOVER_RATIO = 1.5;
const SLOW_MIN_MS = 1000;
const DAY = 86400000;
const BASELINE_FROM = 14 * DAY;   // oldest sample the baseline uses
const BASELINE_TO = DAY;          // the last day is "recent", never the baseline it is judged against
const KEEP = 2000;                // samples held per stage; far more than fourteen days of commands

const ms = (a, b) => {
  const x = Date.parse(a), y = Date.parse(b);
  return Number.isFinite(x) && Number.isFinite(y) && y >= x ? y - x : null;
};

// The hub stage of one clip, as [stage, ms]. A stage is keyed by how the audio arrived, because a
// streamed command and an uploaded one take different paths through the hub. A clip over a minute is
// judged per minute of audio, as `hub:<via>:per-audio-min`: its hub time is mostly transcription and
// grows with its length, so whole-clip times of one-minute and fifteen-minute clips in one window read
// a run of long dictations as a regression. A clip of 30s to a minute is its own stage,
// `hub:<via>:30-60s`: under a minute the hub's fixed cost (the stream's end, the remux, the request)
// still outweighs transcription, so per minute it reads slow, yet whole it takes about twice what a
// short command does (live medians over a fortnight: 618ms up to 15s, 1326ms at 30-60s), so a run of
// three such commands among short ones read as a regression.
// A clip from the watch is its own stage too, `hub:<via>:watch…`: its body arrives over the watch's own
// network, which takes most of a second where the phone and the web take tens of milliseconds (live
// medians over a fortnight of uploads: watch 790ms, web-quick 573ms, web 454ms, and a watch day runs
// 1.1-1.5s), so a run of five watch dictations judged against a baseline of mostly web uploads read as
// the hub doubling.
// A watch UPLOAD is split in two, because the watch uploads mostly when its own network has just broken the
// stream: `hub:upload:watch…` is the hub's work once the clip is in, and `arrive:upload:watch…` the body's
// time on that network, which says nothing about the hub. A slower arrival is sent as an occurrence.
const fromWatch = (source) => /^watch/.test(String(source || ''));
function hubStage(via, hubMs, clipS, source) {
  const v = (via || 'upload') + (fromWatch(source) ? ':watch' : '');
  if (clipS > 60) return [`hub:${v}:per-audio-min`, (hubMs / clipS) * 60];
  if (clipS > 30) return [`hub:${v}:30-60s`, hubMs];
  return [`hub:${v}`, hubMs];
}

// The stages of one command, as { stage: ms }. `source` is the row's own column (watch-cmd, web-quick…).
// `finishes` is when the same worker's earlier runs ended, in epoch ms. A worker runs one command at a
// time, so a command spoken while one is running waits for it to end: its `pickup` is timed from that
// end, and the whole wait is its own stage, `pickup:queued`. Counted as pickup, three quick follow-ups
// in a window read as the worker being slow when it took each within a second of being free.
function hubStages(via, hubMs, clipS, source, audioInMs) {
  const v = via || 'upload';
  if (v !== 'upload' || !fromWatch(source) || !(audioInMs >= 0 && audioInMs <= hubMs)) return [hubStage(via, hubMs, clipS, source)];
  const [arrive, ms] = hubStage(via, audioInMs, clipS, source);
  return [hubStage(via, hubMs - audioInMs, clipS, source), [arrive.replace(/^hub:/, ARRIVE), ms]];
}
const ARRIVE = 'arrive:';

function stagesOf(timing, source, finishes = []) {
  const t = timing || {};
  const out = {};
  if (Number.isFinite(t.hub_ms)) {
    for (const [k, v] of hubStages(t.audio_via, t.hub_ms, t.clip_s, source, t.audio_in_ms)) out[k] = v;
  }
  const pickup = ms(t.hub_enqueued, t.worker_start);
  if (pickup != null) {
    const enqueued = Date.parse(t.hub_enqueued), start = Date.parse(t.worker_start);
    const free = Math.max(enqueued, ...finishes.filter((f) => f <= start));
    out.pickup = start - free;
    if (free > enqueued) out['pickup:queued'] = pickup;
  }
  // From the worker's start, not the hub's receipt: everything before it is already the hub and pickup
  // stages, and counting it again reports one slow upload or long clip under two stages, in a window
  // that a single delayed upload can double.
  const first = ms(t.worker_start, t.first_output);
  if (first != null) out.first_output = first;
  return out;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// `samples`: one stage's [{ at, ms }] oldest first. Answers { slow, recovered, recent, baseline, n }.
function judge(samples, now = Date.now()) {
  const recentS = samples.slice(-RECENT_N);
  const base = samples.slice(0, -RECENT_N)
    .filter((s) => now - s.at <= BASELINE_FROM && now - s.at >= BASELINE_TO).map((s) => s.ms);
  const recent = recentS.length === RECENT_N ? median(recentS.map((s) => s.ms)) : null;
  const baseline = base.length >= BASELINE_MIN_N ? median(base) : null;
  if (recent == null || baseline == null) return { slow: false, recovered: false, recent, baseline, n: base.length };
  return {
    slow: recent >= baseline * SLOW_RATIO && recent - baseline >= SLOW_MIN_MS,
    recovered: recent < baseline * RECOVER_RATIO,
    recent, baseline, n: base.length,
  };
}

function makeTracker({ report = (msg) => console.error(msg), count = (msg) => console.warn(msg), now = () => Date.now() } = {}) {
  const series = new Map();   // stage → [{ at, ms }] oldest first
  const flagged = new Set();  // stages reported and not yet recovered
  const seenIds = new Set();  // a request's update arrives more than once
  const finishes = new Map(); // worker → when its latest runs ended, epoch ms

  // Every update of a row passes here, counted already or not: a run's end is stamped after its first output.
  function noteFinish(timing) {
    const at = Date.parse(timing && timing.finished);
    if (!timing || !timing.worker || !Number.isFinite(at)) return;
    const f = finishes.get(timing.worker) || [];
    if (!f.includes(at)) f.push(at);
    if (f.length > KEEP) f.shift();
    finishes.set(timing.worker, f);
  }
  const stages = (row) => stagesOf(row.timing, row.source, finishes.get(row.timing && row.timing.worker));

  function add(stage, at, value) {
    const s = series.get(stage) || [];
    s.push({ at, ms: value });
    if (s.length > KEEP) s.splice(0, s.length - KEEP);
    series.set(stage, s);
  }
  function check(stage) {
    const v = judge(series.get(stage) || [], now());
    if (v.slow && !flagged.has(stage)) {
      flagged.add(stage);
      (stage.startsWith(ARRIVE) ? count : report)(`[latency] voice commands are slower: ${stage} median ${Math.round(v.recent)}ms over the last ` +
        `${RECENT_N}, against ${Math.round(v.baseline)}ms normally (${v.n} commands, 1-14 days old)`);
    } else if (flagged.has(stage) && v.recovered) {
      flagged.delete(stage);
      console.log(`[latency] ${stage} is back to normal: ${Math.round(v.recent)}ms against ${Math.round(v.baseline)}ms`);
    }
  }
  return {
    // History, oldest first: what the process was started into. A stage already slow in it is a
    // regression the previous process saw and reported, so it is flagged and counted as an occurrence
    // rather than raised again: a restart forgets both the flag and the dictation samples (which write
    // no row) that may have shown it recovering, and would otherwise re-report the same samples.
    seed(rows) {
      for (const r of rows) if (r) noteFinish(r.timing);
      for (const r of rows) {
        if (!r || !r.id || seenIds.has(r.id)) continue;
        const st = stages(r);
        if (!st.first_output && !Object.keys(st).some((k) => k.startsWith('hub:'))) continue;
        seenIds.add(r.id);
        const at = Date.parse(r.created_at) || now();
        for (const [k, v] of Object.entries(st)) add(k, at, v);
      }
      for (const [stage, s] of series) {
        const v = judge(s, now());
        if (v.slow && !flagged.has(stage)) {
          flagged.add(stage);
          console.warn(`[latency] ${stage} was already slow in the history this process started with: ` +
            `median ${Math.round(v.recent)}ms over the last ${RECENT_N}, against ${Math.round(v.baseline)}ms`);
        }
      }
    },
    // A voice_requests row as realtime delivers it. Counted once, when the worker has stamped its first
    // output (the run is far enough along that every stage is known).
    request(row) {
      if (row) noteFinish(row.timing);
      if (!row || !row.id || seenIds.has(row.id) || !row.timing || !row.timing.first_output) return;
      seenIds.add(row.id);
      if (seenIds.size > KEEP * 4) seenIds.clear();
      const st = stages(row);
      for (const [k, v] of Object.entries(st)) add(k, now(), v);
      for (const k of Object.keys(st)) check(k);
    },
    // A dictation's hub stage, which writes no row.
    sample(stage, value) { add(stage, now(), value); check(stage); },
    _series: series,
  };
}

// The hub's one tracker: fed by realtime (lib/realtime.js) and by dictations (routes/voice.js).
const latency = makeTracker();

module.exports = { latency, stagesOf, hubStage, hubStages, judge, makeTracker, RECENT_N, BASELINE_MIN_N, SLOW_RATIO, SLOW_MIN_MS };
