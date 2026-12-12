// Sessions the user has just hidden with the ×, held out of every list payload until the hub's own
// list agrees. The row leaves the screen on the tap, but a payload already on its way (a pushed
// `sessions` frame, a fetch in flight) still lists it, and painting that brought the row back for a
// moment before the hide landed. A hold ends when a payload arrives without the session, when the hide
// request fails (`release`), or `ttl` ms after the hub answered it (`answered`): a session that is
// still listed then has new activity, which brings a hidden row back by design (routes/sessions.js).
export function hidingStore({ ttl = 10000, now = () => Date.now() } = {}) {
  const held = new Map();   // id -> the time the hold expires, or Infinity until the hub has answered
  const live = (id) => {
    const until = held.get(id);
    if (until === undefined) return false;
    if (until <= now()) { held.delete(id); return false; }
    return true;
  };
  return {
    hide(id) { held.set(id, Infinity); },
    answered(id) { if (held.has(id)) held.set(id, now() + ttl); },
    release(id) { held.delete(id); },
    has: live,
    // The payload as it should be drawn: held sessions left out. A hold whose session the payload no
    // longer lists is done, since the hub has caught up.
    filter(payload) {
      if (!payload || !held.size) return payload;
      const all = [...(payload.resident || []), ...(payload.evicted || [])];
      const ids = new Set(all.map((r) => r.id));
      for (const id of [...held.keys()]) if (!ids.has(id)) held.delete(id);
      const keep = (r) => !live(r.id);
      return { ...payload, resident: (payload.resident || []).filter(keep), evicted: (payload.evicted || []).filter(keep) };
    },
  };
}
