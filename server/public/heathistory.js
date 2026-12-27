// The heat-grid columns older than the status frame carries.
//
// The frame's window is fixed (HEAT_WEEKS in lib/dashboard.js) because it is re-pushed on every realtime
// event and history only grows. /api/heat-history serves everything older as a PREFIX — the live
// window stays authoritative, so today's cell and any edit still arrive on the frame with nothing to
// merge cell by cell. Only the expanded sheet is wide enough to scroll through it, so it is fetched
// the first time a sheet opens and kept for the life of the page.

let hist = null, inflight = null, onLoaded = null;

export function onHistoryLoaded(fn) { onLoaded = fn; }

export function loadHistory() {
  if (hist) return Promise.resolve(hist);
  if (inflight) return inflight;
  inflight = fetch('/api/heat-history')
    .then((r) => r.json())
    .then((j) => { hist = j && !j.error ? j : null; inflight = null; if (hist && onLoaded) onLoaded(); return hist; })
    .catch((e) => { inflight = null; console.error('[heat-history] could not load:', e && e.message || e); return hist; });
  return inflight;
}

// The live window with its history in front — but only for a grid that is actually inside the open
// sheet. The wall behind it keeps the short window its cell size is tuned for.
// A surface gets the whole archive in front of the frame's window if it is inside an OPEN sheet, or
// inside anything marked `data-history` — the phone's home page marks its two maps, which scroll
// horizontally through the span in place rather than needing a sheet to do it in.
export function withHistory(live, key, el, today) {
  const wants = el && (el.closest('[data-history]')
    || (document.querySelector('.sectsheet.open') || { contains: () => false }).contains(el));
  if (!hist || !wants) return live;
  // The prefix was cut at the frame's window. Once the 4am day rolls over that window has slid a
  // column and the two no longer meet, so drop it and refetch rather than draw a grid with a gap.
  if (today && hist.today !== today) { hist = null; loadHistory(); return live; }
  const pre = hist[key];
  if (!pre || !pre.weeks.length) return live;
  // Months label a column only where the month changes from the column to its left. The live
  // window's first column has nothing to its left on the frame, but does once a prefix is in front.
  const months = pre.months.concat([pre.join_month], (live.months || []).slice(1));
  return Object.assign({}, live, { weeks: pre.weeks.concat(live.weeks || []), months });
}

// Pin a grid to its newest column — the right edge. Called on open, and again when history lands
// and widens it.
// The weigh-in plot over the archive's own span. A surface that scrolls the plot with the maps needs
// a point over every column they have, and the status frame only carries the live window's worth.
export function fullPlot() { return hist && hist.weight_plot; }

export function pinRight(el) {
  if (el) el.scrollLeft = el.scrollWidth;
}
