// Leaf module: how a failed request to the hub is reported, decided from the page's state. shared.js's
// fetch wrapper asks this for every failure, the request's own and a failure reading its answer.
//
//   'none'       not reported: the page is hidden or unloading. iOS kills a suspended page's requests and a
//                reload cancels every one in flight; that is the OS, not the system failing.
//   'suspended'  counted: the page went hidden while the request was in flight. Its answer was cut when iOS
//                suspended the page, and the failure surfaces once the page is shown again, so the page is
//                visible by then and only the request's own timeline shows what killed it.
//   'frozen'     counted: the page woke from a freeze it stayed `visible` through less than 3 s ago.
//   'noanswer'   counted: no HTTP answer at all, the connection's doing; the card refetches on its next update.
//   'server'     counted: reading the answer to a 5xx failed, the page Fly's proxy serves while the hub restarts
//                for a deploy parsed as JSON. The 5xx itself is the hub's to report, or its heartbeat's.
//   'error'      raised: anything else, an answer the page could not use while it was in front of him.
export function requestFailureVerdict({ hidden, leaving, now, startedAt, hiddenAt, wokeAt, noAnswer, status }) {
  if (hidden || leaving) return 'none';
  if (hiddenAt >= startedAt) return 'suspended';
  if (now - wokeAt < 3000) return 'frozen';
  if (noAnswer) return 'noanswer';
  if (status >= 500) return 'server';
  return 'error';
}
