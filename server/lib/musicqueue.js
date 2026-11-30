'use strict';
// The HomePod queue as the music pane draws it (routes/music.js, public/cards/music.js). The queue is the
// newest music_plays row; where it has got to is decided exactly as data-layer's musicQueueEdit.ts
// `position` decides it, because the edits that pane sends are checked against that: a change to one is a
// change to both.

// A song the HomePod started before the play row was written still belongs to that queue.
const LISTEN_LEAD_MS = 60 * 1000;

/** Index of the song the queue has reached, or -1 before any has. */
function position(play, listens) {
  const from = Date.parse(play.played_at) - LISTEN_LEAD_MS;
  const ids = (play.songs || []).map((s) => String(s.id));
  const newest = listens.filter((l) => l.catalog_id && Date.parse(l.started_at) >= from)
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  for (const l of newest) {
    const i = ids.lastIndexOf(String(l.catalog_id));
    if (i >= 0) return i;
  }
  return -1;
}

/** The pane's payload: every song of the queue with its state (played, playing, up next, removed) and
 *  whether it is a favorite. `favorites` is the set of catalog ids marked favorite in the library copy. */
function queueView(play, listens, favorites) {
  if (!play) return { play: null, songs: [] };
  const at = position(play, listens);
  const removed = new Set(play.removed || []);
  // Playing means the newest listen of this queue is still open; otherwise it is paused or stopped there.
  const newest = listens.filter((l) => Date.parse(l.started_at) >= Date.parse(play.played_at) - LISTEN_LEAD_MS)
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0];
  return {
    play: play.id,
    played_at: play.played_at,
    at,
    open: !!(newest && !newest.ended_at),
    songs: (play.songs || []).map((s, i) => ({
      id: String(s.id), name: s.name || '', artist: s.artist || '', album: s.album || '',
      state: i < at ? 'played' : i === at ? 'playing' : removed.has(String(s.id)) ? 'removed' : 'next',
      favorite: favorites.has(String(s.id)),
    })),
  };
}

module.exports = { LISTEN_LEAD_MS, position, queueView };
