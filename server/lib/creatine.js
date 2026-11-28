'use strict';
// The daily creatine check: at CHECK_AT local time, if no creatine is in today's nutrition log, push a
// reminder. Silent when it is already logged. Once a day, deduped by a `notifications` row keyed
// `creatine:<nutrition day>`, which is also what makes a restart after 8 PM fire (or skip) exactly once.
//
// What counts as creatine: any logged (not staged) entry today whose name, or any ingredient's food,
// contains the word. The pantry holds it as #52 "Creatine Monohydrate" (5 g, no macros), so a pantry
// log always carries the word in its ingredient's `food`; a hand-typed "creatine" carries it too, and
// so does one folded into a shake. Nothing else he eats has the word in it.
//
// Before CHECK_AT, and once the day is handled, a tick returns without a query: the minute tick it
// rides is a clock arrival, not a poll of the log.
const { nutritionWindow } = require('./dates');

const CHECK_AT = '20:00';
const TITLE = 'Creatine';
// His words for it.
const BODY = 'Hey dude, eat your fucking creatine. You didn\'t do it yet.';

function hasCreatine(entries) {
  const re = /creatine/i;
  return (entries || []).some((e) => !e.staged && (re.test(e.name || '')
    || (Array.isArray(e.ingredients) && e.ingredients.some((i) => re.test(i.food || '') || re.test(i.name || '')))));
}

function createCreatineCheck({ sb, sbInsert, pushAll, nowHM }) {
  let claimedDay = null;

  async function tick() {
    const win = nutritionWindow();
    if (claimedDay === win.day) return;
    // Between midnight and 4am the nutrition day is still yesterday's, but the clock reads under
    // CHECK_AT, so nothing fires: yesterday was settled at its own 8 PM.
    if (nowHM() < CHECK_AT) return;
    const key = `creatine:${win.day}`;
    try {
      if ((await sb(`notifications?dedupe_key=eq.${encodeURIComponent(key)}&select=id&limit=1`)).length) { claimedDay = win.day; return; }
    } catch (e) { console.error('[creatine] dedupe read failed:', e); return; }
    let entries;
    try {
      entries = await sb(`nutrition_entries?occurred_at=gte.${win.start}&occurred_at=lt.${win.end}&staged=eq.false&select=name,ingredients,staged`);
    } catch (e) { console.error('[creatine] nutrition read failed:', e); return; }
    if (hasCreatine(entries)) {
      await sbInsert('notifications', { kind: 'creatine', dedupe_key: key, ok: false, detail: 'skipped: creatine logged' });
      claimedDay = win.day;
      console.log(`[creatine] ${win.day}: logged, no push`);
      return;
    }
    // pushAll writes the dedupe key only on delivery, so a failed push is retried on the next tick.
    const r = await pushAll('reminder', TITLE, BODY, key, { emoji: '💊' });
    if (r && r.ok) { claimedDay = win.day; console.log(`[creatine] ${win.day}: not logged, pushed`); }
  }

  return { tick };
}

module.exports = { createCreatineCheck, hasCreatine, CHECK_AT };
