// A handoff's own address (/handoff/<id>) in a reply opens that step inside the hub, where he is signed in,
// not in a new browser tab. Answers the id, or null for any other link.
export function handoffLink(href, origin) {
  let u;
  try { u = new URL(href, origin); } catch { return null; }
  if (u.origin !== origin) return null;
  const m = u.pathname.match(/^\/handoff\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i);
  return m ? m[1] : null;
}
