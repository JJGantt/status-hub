'use strict';
// Retention for the audio saved on list items (the `list-audio` bucket, data-layer 00186 / 00228).
//
// A recording taken off an item sits in `removed_recordings` with `removed_at` (local wall clock) and
// keeps its object, so restore_recording can put it back. Seven days after removal the object is deleted
// and then the entry. An item hard-deleted by the cleared-items purge takes its audio with it, since
// nothing could name those objects afterwards.

const AUDIO_BUCKET = 'list-audio';
const KEEP_REMOVED_DAYS = 7;

/** The object paths of removed recordings whose `removed_at` is before `cutoff` (same local format). */
function expiredRemovals(rows, cutoff) {
  const out = [];
  for (const row of rows || []) {
    for (const r of row.removed_recordings || []) {
      if (r && r.path && r.removed_at && String(r.removed_at) < cutoff) out.push(r.path);
    }
  }
  return out;
}

/** Every object path an item holds, kept or removed. */
function itemAudioPaths(rows) {
  return (rows || []).flatMap((row) => [...(row.recordings || []), ...(row.removed_recordings || [])])
    .map((r) => r && r.path).filter(Boolean);
}

function createListAudio({ SUPABASE_URL, SUPABASE_KEY }) {
  const headers = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' };

  async function deleteObjects(paths) {
    for (let i = 0; i < paths.length; i += 500) {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${AUDIO_BUCKET}`, {
        method: 'DELETE', headers, body: JSON.stringify({ prefixes: paths.slice(i, i + 500) }),
      });
      if (!r.ok) throw new Error(`list-audio delete -> ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    }
  }

  /** Delete removed recordings past their window: objects first, so an entry never outlives a failed delete unseen. */
  async function purgeRemoved(sb, cutoff) {
    const rows = await sb('list_items?removed_recordings=neq.%5B%5D&select=id,removed_recordings');
    const paths = expiredRemovals(rows, cutoff);
    if (!paths.length) return 0;
    await deleteObjects(paths);
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/forget_list_recordings`, {
      method: 'POST', headers, body: JSON.stringify({ p_paths: paths }),
    });
    if (!r.ok) throw new Error(`forget_list_recordings -> ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    console.log(`[purge] deleted ${paths.length} recording(s) removed over ${KEEP_REMOVED_DAYS} days ago`);
    return paths.length;
  }

  return { deleteObjects, purgeRemoved };
}

module.exports = { AUDIO_BUCKET, KEEP_REMOVED_DAYS, expiredRemovals, itemAudioPaths, createListAudio };
