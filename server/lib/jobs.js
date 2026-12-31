'use strict';
// The hub's scheduled work: dated items coming due, exempt items closing, published reports announced,
// the badge backstop, the retention sweep, the daily weigh-in reminder and the 8 PM creatine check. One instance, made in
// server.js; `start` arms the timers once the server is listening.
const ops = require('./report');
const weightReminder = require('./weightReminder');
const { createCpuWatch } = require('./cpuwatch');
const { createCreatineCheck } = require('./creatine');
const { taskDeadline } = require('./score');
const { createListAudio, itemAudioPaths, KEEP_REMOVED_DAYS } = require('./listaudio');
const { etStringAt } = require('./dates');
const { pushRetried } = require('./pushretry');
const { whatRang } = require('./alarmlog');

function createJobs(ctx) {
  const {
    SUPABASE_KEY, SUPABASE_URL, alarmLog, apns, broadcast, dirtyRows, etNowString, itemTitle, pushAll, pushLists,
    ringerReport, sb, sbInsert, sbWrite, settingsAll, syncBadge,
  } = ctx;

  // ---- reminder firing: app-push a reminder once its due time (local) has passed. Dedupe via a
  // `notifications` row keyed `reminder:<id>` so it fires exactly once. Date-only dues fire at 9am local.
  // A date-only due FIRES at 9am local that day; otherwise the stored local-naive timestamp is the moment.
  // This is when it notifies and nothing else — whether it is late is `lateMoment`.
  function dueMoment(due) {
    const d = String(due);
    return /T\d/.test(d) ? d : d.slice(0, 10) + 'T09:00:00';
  }

  // ---- what happens when a dated item comes due ----
  //
  // The scheduler below finds due items; it does not deliver them. Delivery is a named handler, so a
  // second channel is a new entry here rather than surgery on the loop. Today there is exactly one —
  // APNs.
  //
  // Handlers receive the whole item and the dedupe key. They must be idempotent-safe to skip: the
  // ledger check happens before dispatch, not inside them.
  // A dated item now comes from a named list, so the notification leads with WHICH:
  //
  //     ⏰ Amazon — Order water filter
  //     Order the replacement before the current one runs out
  //
  // One headline, list first, em dash, then what the thing is. The old fixed "Reminder" title carried
  // no information at all — it was only ever there because reminders had no list to come from.
  const listLabel = (name) => {
    const n = String(name || '').trim();
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : 'Reminder';
  };
  const notifyHeadline = (item) => `${listLabel(item.list_name)} \u2014 ${itemTitle(item)}`;

  // The body carries the DETAIL, and only when there is any: itemTitle() is already the short label
  // (the explicit `title`, or the text up to its first em dash), so repeating the whole text under a
  // headline that says the same thing is just noise. Empty is fine — apns.js only treats a push as
  // silent when title AND body are both absent.
  const NOTIFY_BODY_MAX = 180;
  const itemBody = (item) => {
    const full = String(item.text || '').trim();
    const label = itemTitle(item);
    if (!full || full === label) return '';
    // When the label was DERIVED from this text (cut at the first em dash), the body is what the cut
    // removed — not the whole string again with the headline repeated at the front of it.
    const rest = full.startsWith(label) ? full.slice(label.length).replace(/^\s*[\u2014-]\s*/, '').trim() : full;
    if (!rest) return '';
    return rest.length > NOTIFY_BODY_MAX ? rest.slice(0, NOTIFY_BODY_MAX - 1).trimEnd() + '\u2026' : rest;
  };

  const DUE_HANDLERS = {
    // category + the row id give the notification its Done button and tell the
    // app which item an action refers to. `reminder_id` keeps its name: the app's notification
    // actions and the APNs category are built around it, and renaming it would break every
    // notification already sitting in Notification Centre on the phone. An ALARM gets its own
    // category, whose buttons are Stop and Snooze rather than Done (docs/ALARMS.md).
    push: (item, dedupeKey) =>
      // `emoji` overrides NOTIFY_STYLE.reminder's clock — pushAll merges `extra` over the style, so a
      // list's own mark wins and a list without one falls back to ⏰ automatically.
      pushAll('reminder', notifyHeadline(item), itemBody(item), dedupeKey,
              { category: item.alarm ? 'ALARM' : 'REMINDER', payload: { reminder_id: item.id },
                ...(item.emoji ? { emoji: item.emoji } : {}) }),
  };

  // THE NEXT MOMENT anything here has to happen, spelled the way everything below compares — an ET
  // `YYYY-MM-DDTHH:MM:SS` string. Between now and then there is nothing to do, so the minute tick costs
  // no queries at all; a `list_items` change dirties it through the realtime subscription. The clock
  // stays because a moment arriving is not a row changing — but the QUERY goes: this read every open
  // dated item 1,440 times a day, overwhelmingly to learn that 9am has still not come.
  // How long a timer rings before the hub ends it. An alarm has no such limit: it rings until stopped.
  const TIMER_RING_MS = 10000;
  let dueNextAt = '';
  let dueDirty = true;
  // A list_items change re-reads within a second rather than at the next minute tick, so an item due
  // in 30 seconds is seen (and its timer armed) in time. Debounced: a burst of writes is one read.
  let dirtyTimer = null;
  const dirtyDue = () => {
    dueDirty = true;
    if (dirtyTimer) return;
    dirtyTimer = setTimeout(() => { dirtyTimer = null; dueTick().catch((e) => console.error('[due] error', e.message)); }, 1000);
  };
  const earlierOf = (a, b) => (!a ? (b || '') : (!b || a <= b ? a : b));

  // Due times carry seconds, and the minute tick alone would fire up to 59s late, so the soonest moment
  // gets a timer of its own. The gap is wall-clock arithmetic on the two naive strings; across a DST
  // change that is an hour off, which the minute tick still covers (an early wake just re-arms).
  // Capped so a far-off moment cannot overflow setTimeout.
  let dueTimer = null;
  function armDue() {
    clearTimeout(dueTimer);
    dueTimer = null;
    if (!dueNextAt) return;
    const ms = Date.parse(`${dueNextAt.slice(0, 19)}Z`) - Date.parse(`${etNowString()}Z`);
    if (isNaN(ms)) return;
    // A quarter second past the moment, and forced to read: a wake that lands a hair early would
    // otherwise meet the not-yet-due early return and leave the push to the minute tick.
    dueTimer = setTimeout(() => {
      dueTimer = null;
      dueDirty = true;
      dueTick().catch((e) => console.error('[due] error', e.message));
    }, Math.min(Math.max(ms, 0), 6 * 3600000) + 250);
  }

  // ONE TICK AT A TIME. Four things start one (the due-moment timer, a list_items change, the minute
  // interval, boot), and two running together both pass the ledger read before either has written its
  // row, so both push: the phone buzzes twice and the second ledger insert 409s on the dedupe key. A call
  // that arrives mid-run is not dropped: it marks a rerun, which starts once the current one ends, so a
  // change made during the run is still read.
  let dueRunning = null;
  let dueAgain = false;
  function dueTick() {
    if (dueRunning) { dueAgain = true; return dueRunning; }
    dueRunning = (async () => {
      try {
        do { dueAgain = false; await runDueTick(); } while (dueAgain);
      } finally { dueRunning = null; }
    })();
    return dueRunning;
  }

  const ledgerKey = (r) => `reminder:${r.id}:${r.due}`;

  // Which of these occurrences have been pushed already. Read together, never one request per item: every
  // overdue item is in here on every tick, so one at a time the tick takes seconds more as the list grows,
  // and a ring's notification and a timer's end both wait on it.
  const LEDGER_BATCH = 40;   // keys per request, which keeps the URL under 5 KB
  async function ledgerOf(keys) {
    const sentKeys = new Set(), unread = new Set();
    const batches = [];
    for (let i = 0; i < keys.length; i += LEDGER_BATCH) batches.push(keys.slice(i, i + LEDGER_BATCH));
    await Promise.all(batches.map(async (batch) => {
      try {
        const list = encodeURIComponent(batch.map((k) => `"${k}"`).join(','));
        for (const n of await sb(`notifications?dedupe_key=in.(${list})&select=dedupe_key`)) sentKeys.add(n.dedupe_key);
      } catch (e) {
        console.error(`[due] dedupe read for ${batch.length} item(s) failed:`, e);
        for (const k of batch) unread.add(k);
      }
    }));
    return { sentKeys, unread };
  }

  async function runDueTick() {
    const nowET = etNowString();
    if (!dueDirty && (!dueNextAt || nowET < dueNextAt)) return;
    let rows;
    // Every list, not just todo — "reminder" is a predicate (has a due), not a place.
    try { rows = await sb('list_items?deleted=eq.false&completed_at=is.null&due=not.is.null&select=id,list_name,text,title,due,scheduled_at,priority,series_id,alarm,timer'); } catch (e) { console.error('[due] reminder read failed:', e); return; }
    // Only once the read succeeded: a failed read must leave the state dirty so the next tick retries.
    dueDirty = false;
    dueNextAt = '';
    // Before anything else in the tick: a timer is sounding until this, and the rest is other people's
    // round trips (the ledger, a push).
    dueNextAt = await endTimers(nowET, rows);
    if (!rows.length) { armDue(); return; }
    // One lookup for the whole tick rather than one per item — a handful of lists, read at most once a
    // minute, and only when something is actually dated.
    let emojiOf = {};
    try { for (const l of await sb('lists?select=name,emoji')) emojiOf[l.name] = l.emoji; } catch (e) { console.error('[due] list emoji read failed:', e); }
    // Items whose notification reached no device this tick. closeExempt leaves them open, so the retry
    // still finds them: closed, they would leave the read and never notify.
    const unsent = new Set();
    const { sentKeys, unread } = await ledgerOf(rows.filter((r) => dueMoment(r.due) <= nowET).map(ledgerKey));
    for (const r of rows) {
      if (dueMoment(r.due) > nowET) {                                   // not due yet
        dueNextAt = earlierOf(dueNextAt, dueMoment(r.due));             // …so wake for the soonest one
        continue;
      }
      // Scoped to the occurrence rather than the row. Each occurrence is its own row now, so the id
      // alone would do — except for snoozing, which moves `due` on an existing row and must be allowed
      // to fire again at its new moment. Including the due gets that for free instead of needing the
      // old ledger row deleted by hand. Do not shorten this key: see the note in CLAUDE.md.
      const dk = ledgerKey(r);
      // AN ALARM NOTIFIES TOO, always. The TV and the open hub page are what make noise; this is the
      // layer under them, and a redundant notification costs a buzz where a missing one costs the morning.
      if (sentKeys.has(dk)) continue;
      // Its ledger could not be read. Left dirty, so the next tick reads again rather than forgetting
      // this occurrence.
      if (unread.has(dk)) { dueDirty = true; continue; }
      const handler = DUE_HANDLERS.push;
      if (handler === DUE_HANDLERS.push && !apns.configured()) continue;   // nothing to deliver through
      const sent = await handler({ ...r, emoji: emojiOf[r.list_name] }, dk);
      // Reached no device (pushAll reported it): left dirty, so the minute tick tries it again.
      if (!sent || !sent.ok) { dueDirty = true; unsent.add(r.id); continue; }
      console.log(`[due] fired ${r.id} [${r.list_name}] "${String(r.title || r.text).slice(0, 40)}"`);
      if (r.alarm) alarmLog('hub', 'due', { title: itemTitle(r), due: r.due, ringers: ringerReport() }, r.id);
      if (r.alarm && !r.timer) setTimeout(() => checkRang(r).catch((e) => console.error('[alarm] could not check that it rang:', e)), RANG_CHECK_MS).unref();
      // Nothing to re-arm. Every occurrence of a recurring thing is its own row with its own due
      // (data-layer migration 00085), so each one fires once and then stays put — which is also what
      // lets it sit there visibly overdue and drain the score until it is dealt with.
    }
    dueNextAt = earlierOf(dueNextAt, await closeExempt(nowET, rows, unsent));
    armDue();
    // The badge follows what just fired or closed. It is pushed from the `list_items` subscription too,
    // so its own timer can be a backstop rather than the thing that keeps the icon honest.
    syncBadge().catch((e) => console.error('[badge] error', e.message));
  }

  // DID ANYTHING RING? Asked a little after an alarm's moment, long enough for the TV's minute beat to say whether
  // its player lives. One answered by then did its job. One that nothing sounded is reported: no ringer can say so
  // itself, since each only knows that it was not the one.
  const RANG_CHECK_MS = 75000;
  async function checkRang(r) {
    const [now] = await sb(`list_items?id=eq.${encodeURIComponent(r.id)}&select=due,deleted,completed_at`);
    if (!now || now.deleted || now.completed_at || now.due !== r.due) return;
    const since = encodeURIComponent(new Date(Date.now() - RANG_CHECK_MS - 10000).toISOString());
    const [log, watch, held] = await Promise.all([
      sb(`alarm_log?at=gte.${since}&select=source,ev,detail`),
      sb(`client_log?src=eq.watch&ev=eq.alarm-ring&at=gte.${since}&select=data`),
      sb('client_log?src=eq.phone&ev=eq.alarm-held&order=at.desc&limit=1&select=at,data'),
    ]);
    const by = whatRang({ id: r.id, when: r.scheduled_at || r.due }, { log, watch, held: held[0] || null });
    alarmLog('hub', 'rang', { by }, r.id);
    if (!by.length) console.error('[alarm] nothing rang for an alarm at its moment', JSON.stringify({ id: r.id, due: r.due, phone: held[0] || null, ringers: ringerReport() }));
  }

  // A TIMER ends itself TIMER_RING_MS after its moment, whatever list it is on: completing it drops it from
  // the feed, which is what silences every ringer (the TV, the pages, the watch). Announced at once with
  // `quiet`, so they stop on the frame rather than after the realtime echo. Returns the next end still ahead.
  // One that ends TIMER_LATE_MS after it should have is reported: it was sounding all that time.
  const TIMER_LATE_MS = 5000;
  async function endTimers(nowET, rows) {
    const now = Date.parse(nowET + 'Z');   // both sides are naive ET, compared in one pseudo-UTC space
    let next = '';
    for (const r of rows) {
      if (!r.timer) continue;
      const end = Date.parse(`${dueMoment(r.scheduled_at || r.due)}Z`) + TIMER_RING_MS;
      if (isNaN(end)) continue;
      if (end > now) { next = earlierOf(next, new Date(end).toISOString().slice(0, 19)); continue; }
      try {
        await sbWrite(`list_items?id=eq.${encodeURIComponent(r.id)}`, 'PATCH',
          { completed_at: etNowString(), updated: new Date().toISOString() });
        dirtyRows('list_items'); pushLists({ quiet: r.id }); broadcast();
        const late = Date.parse(`${etNowString()}Z`) - end;
        console.log(`[due] timer ended ${r.id} "${String(r.title || r.text).slice(0, 40)}"`);
        alarmLog('hub', 'timer-end', { title: itemTitle(r), due: r.due, late_ms: late }, r.id);
        if (late > TIMER_LATE_MS) console.error(`[due] a timer rang ${Math.round(late / 1000)} s longer than it should have (item ${r.id}, due ${r.due})`);
      } catch (e) { console.error('[due] timer end:', e.message); }
    }
    return next;
  }

  // Exempt items close themselves once their moment has gone. A shift is not something the user finishes;
  // it is something that happens and is then over, and leaving it on the list would make the user tidy up
  // after the user's own calendar. Uses the SCORING deadline rather than the firing time, so an all-day
  // exempt item closes at the end of its day instead of at 9am when it notified.
  // Takes the rows `dueTick` has already read rather than reading them again: that query was this same
  // open-dated-item set filtered to `priority=lt.0`, and the caller's rows carry `priority` already.
  // Returns the next exempt deadline still in the future, so the caller knows when to wake.
  async function closeExempt(nowET, rows, unsent = new Set()) {
    const now = Date.parse(nowET + 'Z');   // both sides are naive ET, compared in one pseudo-UTC space
    let next = '';
    for (const r of rows || []) {
      if (r.timer) continue;                     // endTimers' own
      if (!(Number(r.priority) < 0)) continue;   // exempt items only — what the old query's filter said
      // An ALARM is never closed here. The page rings it until STOP, and STOP is what completes it;
      // closing it on time would silence the alarm in the minute it starts.
      if (r.alarm) continue;
      if (unsent.has(r.id)) continue;            // its notification is still owed
      const deadline = taskDeadline(r.scheduled_at || r.due);
      if (deadline == null) continue;
      if (deadline > now) {
        next = earlierOf(next, new Date(deadline).toISOString().slice(0, 19));
        continue;
      }
      try {
        await sbWrite(`list_items?id=eq.${encodeURIComponent(r.id)}`, 'PATCH',
          { completed_at: etNowString(), updated: new Date().toISOString() });
        console.log(`[due] closed exempt ${r.id} "${String(r.title || r.text).slice(0, 40)}"`);
      } catch (e) { console.error('[due] closeExempt:', e.message); }
    }
    return next;
  }

  // A published report announces itself on the phone.
  //
  // The ledger is the row's own `notified` column, not an in-memory set: the hub restarts on every
  // deploy, and an in-memory set would either re-announce everything or lose whatever was in flight.
  // Two ticks can run at once (the `reports` INSERT event and the backstop, or two inserts close
  // together), and both read the row as unannounced, so the push goes only to the tick that CLAIMS it:
  // a PATCH conditional on notified=false that returns the row only to the one that flipped it. A claim
  // that fails sends nothing and leaves the row for the next tick.
  async function reportTick() {
    let rows = [];
    try { rows = await sb('reports?notified=eq.false&select=id,title,summary&order=created&limit=5'); }
    catch (e) { console.error('[reports] unannounced report read failed:', e); return; }
    for (const r of rows) {
      let won = false;
      try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/reports?id=eq.${encodeURIComponent(r.id)}&notified=eq.false`, {
          method: 'PATCH',
          headers: {
            apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json', Prefer: 'return=representation',
          },
          body: JSON.stringify({ notified: true }),
        });
        if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
        won = (await res.json()).length > 0;
      } catch (e) { console.error(`[reports] claiming ${r.id} failed, it will be tried again:`, e); continue; }
      if (!won) continue;   // another tick claimed it and announces it
      const body = String(r.summary || '').trim() || 'Tap to read the write-up.';
      // report_id rides in the APNs payload so tapping the notification opens that page rather than
      // dumping you on the dashboard to go find it.
      // Not awaited: a push that reaches no device is retried for a few minutes (lib/pushretry.js).
      pushRetried(pushAll, `[reports] push for ${r.id}:`, ['report', r.title || 'Report', body, `report:${r.id}`,
        { payload: { report_id: r.id, url: `/report/${r.id}` } }]);
    }
  }

  // ---- retention. Clearing is a SOFT delete so it can be undone, but that's only tenable if the rows
  // don't pile up forever. Anything cleared longer ago than the window is hard-deleted. Hourly is
  // plenty for a 30-day horizon; exactness doesn't matter here.
  const PURGE_AFTER_DAYS = 30;
  // Recordings taken off an item are kept KEEP_REMOVED_DAYS before their audio goes (lib/listaudio.js),
  // and an item purged here takes its audio with it: objects first, rows after, so a failed storage
  // delete leaves the row to try again rather than an object nothing can name.
  const listAudio = createListAudio({ SUPABASE_URL, SUPABASE_KEY });
  async function purgeCleared() {
    const cutoff = new Date(Date.now() - PURGE_AFTER_DAYS * 86400000).toISOString();
    const gone = `deleted=eq.true&updated=lt.${encodeURIComponent(cutoff)}`;
    try {
      const rows = await sb(`list_items?${gone}&select=id,recordings,removed_recordings`);
      const paths = itemAudioPaths(rows);
      if (paths.length) await listAudio.deleteObjects(paths);
      await sbWrite(`list_items?${gone}`, 'DELETE');
    } catch (e) { console.error('[purge] list_items:', e.message); }
    try {
      await listAudio.purgeRemoved(sb, etStringAt(new Date(Date.now() - KEEP_REMOVED_DAYS * 86400000)));
    } catch (e) { console.error('[purge] removed recordings:', e.message); }
  }

  function start() {
    // ---- daily weight-logging push reminder (APNs). Checks each minute; fires once/day at the
    // configured time unless weight or food is already logged (see lib/weightReminder.js). ----
    const reminderCtx = { sb, supaInsert: sbInsert, pushAll, settingsAll, log: (m) => console.log('[weight-reminder]', m) };
    setInterval(() => weightReminder.tick(reminderCtx).catch((e) => console.error('[weight-reminder] error', e.message)), 60000);
    weightReminder.tick(reminderCtx).catch((e) => console.error('[weight-reminder]', e.message || e));  // also evaluate once on boot
    console.log(`[weight-reminder] armed (apns: ${apns.configured() ? 'configured, ' + apns.ENV : 'NOT configured'})`);

    // ---- 8 PM creatine check: a push only if no creatine is in today's log (lib/creatine.js). Costs no
    // query before 8 PM or once the day is settled.
    const creatine = createCreatineCheck({ sb, sbInsert, pushAll, nowHM: weightReminder.nowHM });
    setInterval(() => creatine.tick().catch((e) => console.error('[creatine] error', e)), 60000);
    creatine.tick().catch((e) => console.error('[creatine]', e));

    // The hub's heartbeat comes from this loop: it runs every minute doing real work, so a hub whose event
    // loop is wedged goes quiet to the responder the same way a dead one does.
    // Each beat also reads the machine's CPU against the shared-VM line and carries the figures (lib/cpuwatch.js).
    const cpu = createCpuWatch();
    setInterval(() => { ops.beat(60, cpu.sample()); dueTick().catch((e) => console.error('[due] error', e.message)); }, 60000);
    ops.beat(60, cpu.sample());   // at boot too, so a restart does not leave a minute's gap on top of the deploy's own

    // A BACKSTOP, not the mechanism — an INSERT on `reports` fires reportTick directly (startRealtime).
    // This only covers an event the subscription missed while deaf, so it is minutes rather than the 20s
    // that made it the fastest database timer here.
    const REPORT_BACKSTOP_MS = 10 * 60 * 1000;
    setInterval(() => reportTick().catch((e) => console.error('[report] error', e.message)), REPORT_BACKSTOP_MS);
    reportTick().catch((e) => console.error('[report]', e.message || e));
    dueTick().catch((e) => console.error('[due]', e.message || e));
    console.log('[due] firing armed');

    // A BACKSTOP. The badge is pushed by the `list_items` subscription and by `dueTick` when something
    // fires, so this only catches a change that arrived while the socket was deaf. It was a 60s count of
    // every open dated item, and the count changes a handful of times a day.
    const BADGE_BACKSTOP_MS = 10 * 60 * 1000;
    // The due read rides it: a dated item written while the socket was deaf is read here at the latest.
    setInterval(() => { syncBadge().catch((e) => console.error('[badge] error', e.message)); dirtyDue(); }, BADGE_BACKSTOP_MS);
    syncBadge().catch((e) => console.error('[badge]', e.message || e));

    setInterval(() => purgeCleared().catch((e) => console.error('[purge]', e.message || e)), 3600000);
    purgeCleared().catch((e) => console.error('[purge]', e.message || e));
  }

  return { dirtyDue, dueTick, reportTick, start };
}

module.exports = { createJobs };
