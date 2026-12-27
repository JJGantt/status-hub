'use strict';
// THE HUB'S OWN CPU, against the line a shared Fly VM is held to.
//
// A shared-cpu VM is guaranteed 1/16 of each core (6.25%) and bursts above it on a credit that refills
// while it averages below that line; once the credit is spent Fly holds it to the line, the rest shows as
// steal, and every request waits (health WATCHLIST, "Status hub CPU throttled"). So two things are reported,
// each once per episode, as errors the responder turns into an incident:
//   - the average over the last WINDOW climbing past HIGH, about three quarters of the line, before any
//     credit runs out (credit drains only above the line). Ordinary load on shared-cpu-1x is 2-3% of a
//     core (about 0.7% of it the 30 s dashboard rebuild), so half the line (3.13%) sat on normal use;
//   - steal at all over the last STEAL_WINDOW, which is the throttle (or a neighbour) actually biting.
// And a minute in which the machine wanted more than half a core (used or withheld) has the hub profile
// itself (lib/cpuprofile.js) and name the functions that held the CPU, as an occurrence: the hub can spend
// its whole credit in under a minute.
// Read from /proc/stat at the heartbeat the hub already sends every minute (lib/jobs.js), since an average
// is a reading over time and no event carries it.
const fs = require('fs');
const { profileSelf } = require('./cpuprofile');

const BASELINE = 0.0625;
const HIGH = 0.045;
const WINDOW_MS = 6 * 3600e3;
const MIN_SPAN_MS = 3600e3;          // an average is judged once it spans an hour of settled load
// A restart spends about a minute of CPU loading modules, filling caches and compiling hot code, which
// alone adds ~1.8 points to an hour's average (5.9% read against ~3.5% steady). A deploy restarts the
// hub several times a day, so an average that began at boot was mostly that start-up: the average
// starts this long after the watch does. Steal is still read from boot.
const SETTLE_MS = 15 * 60e3;
const STEAL_WINDOW_MS = 5 * 60e3;
const BURN = 0.5;                    // of the machine's one core, used or withheld, over one beat
const PROFILE_EVERY_MS = 10 * 60e3;
const STEAL_HIGH = 0.005;            // half a percent of the machine's time withheld

/** The first line of /proc/stat as cumulative ticks: { busy, steal, total }, or null when unreadable. */
function parseStat(text) {
  const line = String(text || '').split('\n').find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  if (f.length < 8 || f.some((n) => !Number.isFinite(n))) return null;
  // user nice system idle iowait irq softirq steal [guest guest_nice — already counted in user/nice]
  const [user, nice, system, idle, iowait, irq, softirq, steal] = f;
  const busy = user + nice + system + irq + softirq;
  return { busy, steal, total: busy + idle + iowait + steal };
}

/**
 * The rule, pure: given the samples so far ({ t, busy, steal, total }, oldest first) and what is already
 * raised, what the readings are and which reports are now due.
 */
function judge(samples, raised = {}, settledAt = -Infinity) {
  const now = samples[samples.length - 1];
  const since = (ms) => samples.find((s) => s.t >= now.t - ms) || samples[0];
  const frac = (a, b, key) => (b.total - a.total > 0 ? (b[key] - a[key]) / (b.total - a.total) : 0);
  const first = samples.find((s) => s.t >= now.t - WINDOW_MS && s.t >= settledAt) || now;
  const span = now.t - first.t;
  const avg = frac(first, now, 'busy');
  const stealNow = frac(since(STEAL_WINDOW_MS), now, 'steal');
  const high = span >= MIN_SPAN_MS && avg > HIGH;
  const stealing = now.t - since(STEAL_WINDOW_MS).t > 0 && stealNow > STEAL_HIGH;
  return {
    avg, span, steal: stealNow,
    raiseHigh: high && !raised.high, clearHigh: !high && !!raised.high,
    raiseSteal: stealing && !raised.steal, clearSteal: !stealing && !!raised.steal,
  };
}

const pct = (x) => (100 * x).toFixed(2) + '%';

function createCpuWatch({ read = () => fs.readFileSync('/proc/stat', 'utf8'), now = Date.now, log = console, profile = profileSelf } = {}) {
  const samples = [];
  const raised = { high: false, steal: false };
  const settledAt = now() + SETTLE_MS;
  let unreadable = false, profiledAt = -Infinity;
  /** Names what is holding the CPU when the beat just ended was a busy one. */
  function explain(prev, s, t) {
    const span = s.total - prev.total;
    const want = span > 0 ? (s.busy + s.steal - prev.busy - prev.steal) / span : 0;
    if (want <= BURN || t - profiledAt < PROFILE_EVERY_MS) return;
    profiledAt = t;
    Promise.resolve().then(() => profile()).then(
      (top) => log.warn(`[cpuwatch] the hub wanted ${pct(want)} of a core over the last beat; holding it now:`, top.map((f) => `${f.pct}% ${f.fn}`).join(', ') || 'nothing'),
      (e) => log.error('[cpuwatch] profiling a busy hub failed:', e.message));
  }
  /** One reading; answers the figures to ride on the heartbeat, or null where there is no /proc (a Mac). */
  function sample() {
    let s;
    try { s = parseStat(read()); }
    catch (e) {
      if (e.code === 'ENOENT') return null;   // not Linux: local development
      if (!unreadable) log.error('[cpuwatch] /proc/stat could not be read:', e.message);
      unreadable = true;
      return null;
    }
    if (!s) {
      if (!unreadable) log.error('[cpuwatch] /proc/stat had no cpu line it could read');
      unreadable = true;
      return null;
    }
    unreadable = false;
    const t = now();
    if (samples.length) explain(samples[samples.length - 1], s, t);
    samples.push({ t, ...s });
    while (samples.length > 2 && samples[1].t <= t - WINDOW_MS) samples.shift();
    const j = judge(samples, raised, settledAt);
    if (j.raiseHigh) log.error(`[cpuwatch] the hub's CPU averaged ${pct(j.avg)} of a core over the last ${(j.span / 3600e3).toFixed(1)} h, past ${pct(HIGH)}: a shared-cpu-1x VM is held to ${pct(BASELINE)} once its burst credit is spent`);
    if (j.clearHigh) log.log(`[cpuwatch] the hub's CPU average is back to ${pct(j.avg)}`);
    if (j.raiseSteal) log.error(`[cpuwatch] Fly withheld ${pct(j.steal)} of the hub's CPU time over the last 5 min (steal): its shared-CPU burst credit is spent, or a neighbour is taking the core`);
    if (j.clearSteal) log.log(`[cpuwatch] steal is back to ${pct(j.steal)}`);
    if (j.raiseHigh || j.clearHigh) raised.high = j.raiseHigh;
    if (j.raiseSteal || j.clearSteal) raised.steal = j.raiseSteal;
    return { cpu_avg: +j.avg.toFixed(4), cpu_span_h: +(j.span / 3600e3).toFixed(2), cpu_steal: +j.steal.toFixed(4) };
  }
  return { sample };
}

module.exports = { createCpuWatch, parseStat, judge, BASELINE, HIGH, SETTLE_MS };
