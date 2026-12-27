'use strict';
// The app icon's badge: the overdue count, pushed to every iOS device whenever it changes.

function createBadge({ apns, devices, overdueCount }) {
  // An item can be completed from anywhere (the hub UI, a voice command, the data MCP), so every
  // `list_items` change, and a slow backstop, calls this. Only a device whose icon shows another number is
  // sent one; the push shows nothing, it corrects the icon.
  let shown = new Map();   // device token -> the count it last took
  let running = null, again = false;

  // One run at a time, so an older count never lands after a newer one. A call during a run reads again
  // once it ends.
  function syncBadge() {
    if (running) { again = true; return running; }
    running = (async () => {
      try { do { again = false; await run(); } while (again); } finally { running = null; }
    })();
    return running;
  }

  async function run() {
    if (!apns.configured()) return;
    const n = await overdueCount();
    if (!Number.isInteger(n)) return;
    let all;
    try { all = await devices.list(); } catch (e) { console.error('[badge] device token read failed:', e); return; }
    shown = new Map([...shown].filter(([token]) => all.some((d) => d.token === token)));
    const stale = all.filter((d) => shown.get(d.token) !== n);
    if (!stale.length) return;
    const sent = await devices.sendTo(stale, { badge: n });
    // A device that did not take it keeps its old count here, so the next sync sends it again.
    for (const s of sent) if (s.ok) shown.set(s.token, n);
    const failed = sent.filter((s) => !s.ok && !s.gone);
    if (failed.length) console.error(`[badge] ${n} not delivered: ${failed.map((s) => s.line).join(' ')}`);
    else console.log(`[badge] -> ${n}`);
  }

  return { syncBadge };
}

module.exports = { createBadge };
