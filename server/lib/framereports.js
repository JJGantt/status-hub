'use strict';
// Send screenshot from an admin phone (non-local-frame docs/admin.md § The phone). The phone page uploads
// its picture to `shared-images` as frame-report-<uuid>.png and inserts a `frame_admin_reports` row with
// its own frame sign-in (data-layer migration 00279); this turns each row into a session in the
// non-local-frame repo, the way the bench frame's frame/admin/report.mjs does for itself.
//
// A row arrives by realtime (lib/realtime.js) and is claimed before anything is done (claimed_at, a write
// only one caller wins), so a row the backstop sweep and the realtime event both hand over starts one
// session. The outcome is written back on the row: `session` (what openSession answered with) or `error`.
// Every failure is a console.error, which is the hub's report to the ops responder (lib/report.js).

const REPO = 'non-local-frame';
const LABEL = 'Frame issue report';
const SWEEP_MS = 24 * 3600 * 1000;

function at(iso) {
  const d = new Date(iso || Date.now());
  return d.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' });
}

/** The session's first message: report.mjs prompt(), for a report from an admin phone. */
function prompt(row, hubBase) {
  const state = row.state || {};
  const frame = row.frame || state.frame || 'unknown';
  return [
    `Jared tapped Send screenshot in the admin menu on his admin phone (the companion app, frame user ${frame}) ` +
    `at ${at(row.created_at)}. It took a picture of exactly what the phone's frame page was showing, to send to a ` +
    'session as an issue. Something on that screen is probably wrong.',
    '',
    `The screenshot: ![Phone screenshot](${hubBase}/img/${row.image})`,
    `From any machine it is \`${row.image}\` in the Supabase storage bucket \`shared-images\` (data-layer service key).`,
    '',
    `What the phone said it was showing: ${JSON.stringify(state)}`,
    '',
    'First, pin this session with the data MCP\'s pin_session and your own $HUB_SESSION_ID, so it is at the top of his ' +
    'list. Then look at the screenshot. Only if the issue is plain from the screenshot alone, start working on it. ' +
    'Otherwise do nothing else: say in one line that you have the screenshot, and wait. He will follow up shortly ' +
    'saying what the issue is.',
  ].join('\n');
}

/**
 * db: { select(path) -> rows, claim(id, isoNow) -> row|null (PATCH ...&claimed_at=is.null, return=representation),
 *       patch(id, body) }
 * openSession(payload, machine) -> routes/sessions.js openSession's answer.
 */
function createFrameReports({ db, openSession, hubBase, now = () => Date.now() }) {
  async function handle(row) {
    if (!row || !row.id) return { skipped: 'no row' };
    let won;
    try { won = await db.claim(row.id, new Date(now()).toISOString()); } catch (e) {
      console.error(`[frame-report] claiming report ${row.id} failed: ${e.message || e}`);
      return { error: 'claim failed' };
    }
    if (!won) return { skipped: 'claimed elsewhere' };
    const full = { ...row, ...won };
    let session = null, error = null;
    try {
      const repos = await db.select(`repos?name=eq.${encodeURIComponent(REPO)}&select=path,name`);
      if (!repos.length) error = `no machine has published a checkout of ${REPO}`;
      else {
        const r = await openSession({ path: repos[0].path, name: repos[0].name, prompt: prompt(full, hubBase), label: LABEL }, 'pi');
        if (r.ok) session = String(r.id);
        else error = `no machine took the session: ${r.why}${r.saved ? ' (saved in failures)' : ''}`;
      }
    } catch (e) { error = `starting the session failed: ${e.message || e}`; }
    if (error) console.error(`[frame-report] report ${row.id} from ${full.frame || 'unknown'}: ${error}`);
    try { await db.patch(row.id, session ? { session } : { error }); } catch (e) {
      console.error(`[frame-report] recording the outcome of report ${row.id} failed: ${e.message || e}`);
    }
    return session ? { session } : { error };
  }

  /** Realtime INSERT. */
  function inserted(row) {
    return handle(row).catch((e) => { console.error(`[frame-report] ${e.message || e}`); return { error: String(e) }; });
  }

  /**
   * The net under the subscription, run each time the channel (re)subscribes: a report from the last day
   * nobody claimed is one realtime did not deliver, so it is reported as well as handled.
   */
  async function sweep() {
    let rows;
    try {
      rows = await db.select(`frame_admin_reports?claimed_at=is.null&created_at=gte.${new Date(now() - SWEEP_MS).toISOString()}&select=*&order=created_at.asc`);
    } catch (e) {
      console.error(`[frame-report] backstop read failed: ${e.message || e}`);
      return [];
    }
    const out = [];
    for (const row of rows) {
      console.error(`[frame-report] report ${row.id} from ${row.frame || 'unknown'} (${row.created_at}) was never delivered by realtime; the backstop is handling it`);
      out.push(await inserted(row));
    }
    return out;
  }

  return { inserted, sweep };
}

/** The db createFrameReports takes, over Supabase REST with the service key. */
function restDb({ SUPABASE_URL, SUPABASE_KEY, sb, sbWrite }) {
  const row = (id) => `frame_admin_reports?id=eq.${encodeURIComponent(id)}`;
  return {
    select: sb,
    patch: (id, body) => sbWrite(row(id), 'PATCH', body),
    // Only the caller whose PATCH matched the unclaimed row gets it back.
    async claim(id, iso) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${row(id)}&claimed_at=is.null`, {
        method: 'PATCH',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json',
                   Prefer: 'return=representation' },
        body: JSON.stringify({ claimed_at: iso }),
      });
      if (!r.ok) throw new Error(`supabase PATCH frame_admin_reports -> ${r.status}`);
      const rows = await r.json();
      return rows[0] || null;
    },
  };
}

module.exports = { createFrameReports, prompt, restDb, REPO, LABEL };
