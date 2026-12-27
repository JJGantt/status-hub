'use strict';
// AT MOST `max` RUNS OF A JOB AT ONCE, for a job whose latest run makes the earlier ones redundant.
//
// A call past the cap is not queued as another run: all of them share ONE run that starts when a slot
// frees, after every change that asked for it, so none is lost. For the dashboard frame this matters when
// the hub is held to its shared-CPU baseline: a build that costs 0.2 s of CPU then takes seconds, writes
// keep arriving, and uncapped builds pile up (16 at once, 50-70 s each) and hold every other request back.
function atMost(max, job) {
  let running = 0, again = false;
  return function run() {
    if (running >= max) { again = true; return; }
    running++;
    Promise.resolve().then(job)
      .catch((e) => console.error('[atmost] a run failed:', e))
      .finally(() => { running--; if (again) { again = false; run(); } });
  };
}

module.exports = { atMost };
