'use strict';
// The alarms iOS itself holds on the phone (AlarmKit, apps/Sources/AlarmSync.swift), which ring with the app
// closed, through silent mode and a Focus. The phone reads which ones from /api/due-widget (`hold`) and answers
// with what it really holds (`alarm-held` in client_log). This is the hub's half: which alarms it may hold,
// waking it when that changes, and checking that it took them. One instance, made in server.js.

const SURF_TEXT = require('./surfalarm').ITEM_TEXT;
// After a wake, how long the phone is given before it is asked again; iOS drops background pushes.
const ASK_AGAIN_MS = [30000, 60000, 5 * 60000, 15 * 60000];

const keyOf = (r) => `${r.id}:${r.scheduled_at || r.due}`;
const whenOf = (key) => key.slice(key.indexOf(':') + 1);

function createPhoneAlarms({ sb, devices, configured, nowLocal, askAgainMs = ASK_AGAIN_MS, settleMs = 1000 }) {
  // Which of these rows iOS may hold. A timer is not one: the hub ends it ten seconds in, and a phone asleep
  // could not be told, so it would ring on. A surf alarm the hub may still move or drop overnight is not one
  // either, for the same reason; past its moment it is the user's, snoozes included.
  async function holdable(rows) {
    const alarms = rows.filter((r) => r.alarm && !r.timer && (r.scheduled_at || r.due));
    if (!alarms.some((r) => r.text === SURF_TEXT)) return new Set(alarms.map((r) => r.id));
    let moving;
    try {
      const now = nowLocal();
      const set = await sb(`surf_alarms?day=gte.${now.slice(0, 10)}&select=state`);
      moving = new Set(set.map((a) => a.state && a.state.item).filter((i) => i && i.id && !(i.at && i.at <= now)).map((i) => i.id));
    } catch (e) {
      console.error('[phone-alarms] surf alarms not read, so no surf alarm goes on the phone:', e);
      return new Set(alarms.filter((r) => r.text !== SURF_TEXT).map((r) => r.id));
    }
    return new Set(alarms.filter((r) => !moving.has(r.id)).map((r) => r.id));
  }

  const ahead = (keys, now) => keys.filter((k) => whenOf(k) > now).sort().join(' ');
  async function compare() {
    const [rows, last] = await Promise.all([
      sb('list_items?alarm=eq.true&deleted=eq.false&completed_at=is.null&due=not.is.null&select=id,text,due,scheduled_at,alarm,timer'),
      sb('client_log?src=eq.phone&ev=eq.alarm-held&order=at.desc&limit=1&select=at,data'),
    ]);
    const ok = await holdable(rows);
    const now = nowLocal();
    const said = last[0] && last[0].data;
    return { want: ahead(rows.filter((r) => ok.has(r.id)).map(keyOf), now), held: ahead((said && said.held) || [], now), state: said ? said.state : null };
  }

  let timer = null, tries = 0;
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(() => check().catch((e) => console.error('[phone-alarms] could not check what the phone holds:', e)), ms); timer.unref(); };

  // The phone holding exactly what it should ends it. Anything else wakes the phone and looks again.
  async function check() {
    const { want, held, state } = await compare();
    if (want === held) return;
    // In Guided Access an AlarmKit alarm shows nothing and takes the page's sound, so the phone holds none on purpose.
    if (state === 'guided') return;
    if (tries >= askAgainMs.length) {
      // No line at all is an app that has never held one (an older build): nothing to fix from here.
      const say = state ? console.error : console.log;
      return say('[phone-alarms] the phone does not hold the alarms it should', JSON.stringify({ want, held, state }));
    }
    const wait = askAgainMs[tries++];
    const all = await devices.list();
    const sent = await devices.sendTo(all, { payload: { alarms: 1 } });
    const failed = sent.filter((s) => !s.ok && !s.gone);
    if (failed.length) console.error(`[phone-alarms] wake not delivered: ${failed.map((s) => s.line).join(' ')}`);
    later(wait);
  }

  /** A dated item changed. Several changes together are one look. */
  function changed() {
    if (!configured()) return;
    tries = 0;
    later(settleMs);
  }

  return { holdable, changed };
}

module.exports = { createPhoneAlarms };
