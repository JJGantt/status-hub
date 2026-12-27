'use strict';
// WHAT THE HUB'S OWN CODE WAS DOING while it was using the CPU: a few seconds of V8 profile, reduced to the
// functions that held it. Taken by lib/cpuwatch.js when a minute was busy, because a burn is over (and
// its logs gone) by the time anyone looks.
const inspector = require('node:inspector');

const PROFILE_MS = 5000;

/** The functions with the most self time: [{ fn, pct }], idle left out of the list but kept in the total. */
function topFunctions(profile, n = 6) {
  const byId = new Map(profile.nodes.map((x) => [x.id, x.callFrame]));
  const self = new Map();
  let total = 0;
  profile.samples.forEach((id, i) => {
    const us = Math.max(0, profile.timeDeltas[i] || 0);
    total += us;
    const f = byId.get(id);
    if (!f || f.functionName === '(idle)') return;
    const at = f.url ? ` ${f.url.replace(/^.*\/(?=[^/]+\/[^/]+$)/, '')}:${f.lineNumber + 1}` : '';
    const fn = (f.functionName || '(anonymous)') + at;
    self.set(fn, (self.get(fn) || 0) + us);
  });
  return [...self].sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([fn, us]) => ({ fn, pct: total ? Math.round((100 * us) / total) : 0 }));
}

/** Profiles this process for `ms` and answers topFunctions(). */
async function profileSelf(ms = PROFILE_MS) {
  const s = new inspector.Session();
  s.connect();
  const post = (m) => new Promise((res, rej) => s.post(m, (e, r) => (e ? rej(e) : res(r))));
  try {
    await post('Profiler.enable');
    await post('Profiler.start');
    await new Promise((r) => setTimeout(r, ms));
    return topFunctions((await post('Profiler.stop')).profile);
  } finally { s.disconnect(); }
}

module.exports = { profileSelf, topFunctions };
