// THE USER'S WORDS ON THEIR WAY INTO A SESSION, held until the session's own event for them arrives.
//
// A placeholder is put up the moment words are sent, before the hub has answered: a parked session on Fly
// waits for the Fly machine to wake before the command is even written, which is twenty seconds of a
// spoken message showing nowhere. It is held per CONVERSATION (the claude session id), not per open view,
// so leaving the session and coming back finds it still there: a resumed session records the words only
// once its process has started, and until then they exist on screen nowhere else.
//
// It ends when the conversation's event list holds its words — by the message's own id (`cmd`), or, for a
// prompt that came back unstamped after the send began, as the oldest placeholder's words. Neither rule
// compares text.

export function placeholderStore() {
  const held = new Map();   // conversation key -> [{ cmd, text, after }]
  const used = new Map();   // conversation key -> ids of unstamped prompts that already ended a placeholder
  const list = (key) => held.get(key) || [];
  const put = (key, ps) => { if (ps.length) held.set(key, ps); else { held.delete(key); used.delete(key); } };
  return {
    list,
    add(key, p) { put(key, [...list(key).filter((q) => q.cmd !== p.cmd), p]); },
    drop(key, cmd) { put(key, list(key).filter((p) => p.cmd !== cmd)); },
    /** Take away every placeholder whose words `events` now hold; answers what is left. */
    settle(key, events) {
      let left = list(key);
      if (!left.length) return left;
      const cmds = new Set(events.filter((e) => e.kind === 'prompt' && e.cmd).map((e) => e.cmd));
      left = left.filter((p) => !cmds.has(p.cmd));
      // Every settle reads the whole list, so an unstamped prompt is remembered once it has ended one:
      // read again, it must not end the next.
      const orphans = used.get(key) || new Set();
      used.set(key, orphans);
      for (const e of events) {
        if (e.kind !== 'prompt' || e.cmd || orphans.has(e.id)) continue;
        const i = left.findIndex((p) => e.seq > p.after);
        if (i < 0) continue;
        orphans.add(e.id);
        left = left.filter((_, j) => j !== i);
      }
      put(key, left);
      return left;
    },
  };
}
