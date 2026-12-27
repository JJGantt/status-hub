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
