'use strict';
// Front-door commands, Bluetooth first (docs/DOOR.md § Bluetooth commands). A command is a door_commands
// row (data-layer 00226). A door listener near the lock (the Mac or the Pi) claims it and sends it over
// Bluetooth; if none claims within CLAIM_MS, the hub claims it as 'cloud' itself and sends it through the
// SwitchBot cloud. A claimed command that fails over Bluetooth, or reports nothing within DONE_MS, goes
// through the cloud as well. Every fallback is reported, since a path that should have done the work did
// not: as an error when no listener took the command or one went silent with it, and as a counted
// occurrence when the lock's radio link failed a listener that said so (`handled`).
//
// Everything outside is passed in, so the timing rules are tested without a database or a lock:
//   insert(want, reason) -> row            claimAsCloud(id) -> true if the hub won the claim
//   read(id) -> row                         cloud(want) -> { body } (lib/switchbot.js command)
//   finish(id, patch)                       report(message, { handled })
//   listenersUp() -> true when some machine is live with its door listener beating (the responder's /live)
// and the realtime UPDATE handler calls changed(row).
const CLAIM_MS = 1500;
const DONE_MS = 15e3;

// Whether any door listener can take a command, from the responder's /live `machines`: its machine is up,
// its own beat is within its interval, and it is not away from the lock (`out_of_range`: the Mac taken out
// of the house beats, because it works, but hears no lock).
function listenerReady(machines) {
  return Object.values(machines || {}).some((m) => {
    const s = m.live && m.services && m.services['door-listener'];
    return !!s && s.ago_s <= s.every_s && !(s.info && s.info.out_of_range);
  });
}

function createDoorCommands({ insert, claimAsCloud, read, cloud, finish, report, listenersUp = async () => true, claimMs = CLAIM_MS, doneMs = DONE_MS }) {
  const waiting = new Map();   // id -> { onClaim, onDone }

  function changed(row) {
    const w = row && waiting.get(row.id);
    if (!w) return;
    w.last = row;   // a done that lands before run() is waiting for it (claim and done back to back) is kept here
    if (row.claimed_by && w.onClaim) w.onClaim(row);
    if (row.done_at && w.onDone) w.onDone(row);
  }

  const until = (ms, setup) => new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    setup((v) => { clearTimeout(t); resolve(v); });
  });

  async function viaCloud(id, want, why, { handled = false, steps = '' } = {}) {
    const t0 = Date.now();
    try {
      const { body } = await cloud(want);
      if (id != null) await finish(id, { ok: true, ms: Date.now() - t0 }).catch(() => {});
      if (why) report(`Front door ${want === 'locked' ? 'lock' : 'unlock'} went through the SwitchBot cloud: ${why}${steps && `\n${steps}`}`, { handled });
      return { body, via: 'cloud' };
    } catch (e) {
      if (id != null) await finish(id, { ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 300) }).catch(() => {});
      throw e;
    }
  }

  // { via: 'bluetooth', by, ms } or { via: 'cloud', body }. Throws only when the cloud fails too.
  async function run(want, reason) {
    // No listener ready (the Mac asleep, the Pi down): straight to the cloud, with no claim wait. Not a
    // fallback to report: a sleeping Mac is a normal state, and a dead listener reports itself.
    let up = true;
    try { up = await listenersUp(); } catch (e) { console.error('[doorcmd] reading which listeners are up failed:', e); up = true; }
    if (!up) return viaCloud(null, want, null);
    let row;
    try { row = await insert(want, reason); } catch (e) { return viaCloud(null, want, `the command row could not be written (${e.message || e})`); }
    const w = {};
    waiting.set(row.id, w);
    try {
      let claimed = await until(claimMs, (done) => { w.onClaim = done; });
      if (!claimed) {
        if (await claimAsCloud(row.id)) return await viaCloud(row.id, want, `no door listener claimed it within ${claimMs} ms`);
        claimed = await read(row.id);   // a listener did claim it; realtime did not say so
      }
      const seen = w.last && w.last.done_at ? w.last : null;
      let done = claimed.done_at ? claimed : seen || await until(doneMs, (d) => { w.onDone = d; });
      if (!done) done = await read(row.id);
      if (done && done.done_at && done.ok) return { via: 'bluetooth', by: done.claimed_by, ms: done.ms };
      if (!done || !done.done_at) return await viaCloud(null, want, `${claimed.claimed_by} claimed it and reported nothing within ${doneMs / 1000} s`);
      // The error's first line says what failed; the rest is what the listener's Bluetooth did, step by step.
      const [what, ...steps] = (done.error || 'no reason').split('\n');
      return await viaCloud(null, want, `${claimed.claimed_by} failed over Bluetooth (${what})`, { handled: true, steps: steps.join('\n') });
    } finally {
      waiting.delete(row.id);
    }
  }

  return { run, changed };
}

module.exports = { createDoorCommands, listenerReady, CLAIM_MS, DONE_MS };
