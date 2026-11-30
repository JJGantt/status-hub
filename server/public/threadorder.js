// THE ORDER OF THE HUB THREAD, on every phone view of it (the home page's conversation box and the chat
// sheet). The watch applies the same two rules (apps/Watch/ThreadOrder.swift).
//
// A command's words and its reply are written in one transaction, but they reach a page by separate paths
// (two stream frames, a resync, the command's own answer) in no promised order. A row put at the END when
// it arrives therefore draws a reply above the command that asked for it. So a new row goes in by when it
// was WRITTEN, and a command's words always go above a reply to them already shown.

// Where `row` goes among `rows` (oldest first). Each is `{ at, role, rid }`: `at` the row's created_at
// (ISO, the same width on every row, so strings compare in time order), `rid` its request id. A row with no
// time goes at the end.
export function placeAt(rows, row) {
  let at = rows.length;
  if (row.at) { const i = rows.findIndex((r) => (r.at || '') > row.at); if (i >= 0) at = i; }
  if (row.role === 'user' && row.rid) {
    const i = rows.findIndex((r) => r.role === 'assistant' && r.rid === row.rid);
    if (i >= 0 && i < at) at = i;
  }
  return at;
}

// Every command whose reply is drawn above its words: `{ rid, replyAt, wordsAt }`, in drawing order.
export function misordered(rows) {
  const reply = new Map();
  const out = [];
  rows.forEach((r, i) => {
    if (!r || !r.rid) return;
    if (r.role === 'assistant') { if (!reply.has(r.rid)) reply.set(r.rid, i); }
    else if (r.role === 'user' && reply.has(r.rid)) out.push({ rid: r.rid, replyAt: reply.get(r.rid), wordsAt: i });
  });
  return out;
}

// A REPLY DRAWN ABOVE ITS COMMAND IS A FAILURE: the store has them in order, so a view put them wrong.
// Reported once per command per page, as the page's error, which opens an incident at the responder.
// `report` is shared.js reportPageError, passed in so this module stays importable without a page.
const told = new Set();
export function checkOrder(view, rows, report) {
  for (const bad of misordered(rows)) {
    if (told.has(bad.rid)) continue;
    told.add(bad.rid);
    report(`thread misordered: a reply is drawn above the command that asked for it (${view})`,
      `request ${bad.rid}: reply at ${bad.replyAt}, words at ${bad.wordsAt}, of ${rows.length} rows`);
  }
}
