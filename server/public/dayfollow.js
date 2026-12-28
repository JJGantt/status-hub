// Which day a card's detail shows once a new frame names today.
//
// A card with nothing picked shows today. A card showing today keeps showing TODAY when the 4am day
// rolls over: its selection is the old date by then, and left alone it would hold yesterday for as long
// as the page stays open (a wall runs for weeks). A day picked on purpose is kept.
//
//   sel        the selected date, or null
//   prevToday  what the last frame called today, or null on the first
//   today      what this frame calls today
// Returns the date to select.
export function followToday(sel, prevToday, today) {
  if (!today) return sel;
  if (!sel) return today;
  if (prevToday && prevToday !== today && sel === prevToday) return today;
  return sel;
}

// Whether an open day's detail has to be read again on this frame: when the hub says that day's rows
// changed (`day_rev`), or when what is on screen is older than the hub's own backstop. The clock, the
// litter box and every other card also send frames, and none of those move a day's log.
export const DAY_KEEP_MS = 15 * 60 * 1000;
export function dayStale(got, date, rev, now = Date.now()) {
  return !got || rev == null || got.date !== date || got.rev !== rev || now - got.at >= DAY_KEEP_MS;
}
