// What has been read on this page, per conversation: the time of the newest reply that was on screen in the
// session view. A reply is read when it is SHOWN, whether it was there at the opening or landed while the
// view was open, and it stays read here while the hub's list catches up: a payload built before the mark
// landed still says unread, and painting that put the mark back on a session just left. Judged by the reply's
// own time, never a clock, so only a newer reply reads as unread again.
const ms = (t) => { const n = t ? Date.parse(t) : NaN; return Number.isFinite(n) ? n : 0; };

/** The newest reply a view shows: the last reply event it holds, or the one its row records. */
export function newestReply(events, rowAt) {
  let at = ms(rowAt);
  for (const e of events || []) if (e.kind === 'reply') at = Math.max(at, ms(e.at));
  return at;
}

export function readMarks() {
  const read = new Map();   // conversation -> ms of the newest reply read
  return {
    /** Records a reply as read; true when that is news, so the hub is told once per reply. */
    note(key, at) {
      if (!at || at <= (read.get(key) || 0)) return false;
      read.set(key, at);
      return true;
    },
    /** The hub refused the mark: forgotten, so the row says unread again and the next look tells it again. */
    undo(key, at) { if (read.get(key) === at) read.delete(key); },
    filter(payload) {
      if (!payload || !read.size) return payload;
      const mark = (r) => (r.unread && ms(r.reply_at) <= (read.get(r.claude_session_id || r.id) || 0) ? { ...r, unread: false } : r);
      return { ...payload, resident: (payload.resident || []).map(mark), evicted: (payload.evicted || []).map(mark) };
    },
  };
}
