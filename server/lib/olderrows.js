'use strict';
// The rows /api/voice-messages puts ahead of the current context: every answer still unread, however old,
// each directly after the words that asked for it (docs/WATCH.md, "The inbox").
//
// A command's words and its reply are written in one transaction, usually within the same millisecond,
// so ordering the two by `Date.parse(created_at)` (millisecond precision) ties them and leaves whichever
// came first in the input on top: a reply drawn above its own command. So each answer's words are placed
// by the pairing, and only the answers are ordered by time.
function olderRows(unread, words) {
  const ask = new Map(words.map((w) => [w.request_id, w]));
  const out = [];
  for (const a of [...unread].sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at))) {
    const w = a.request_id && ask.get(a.request_id);
    if (w) { out.push(w); ask.delete(a.request_id); }
    out.push(a);
  }
  return out;
}

module.exports = { olderRows };
