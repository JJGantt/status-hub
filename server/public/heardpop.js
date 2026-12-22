// The heard-you pop (voiceagent.js plays it the instant the words land on screen).
//
// ONLY WHILE THE PAGE IS ON SCREEN, and never while the app records. A media element takes a non-mixing
// playback session: a pop from a page running behind another app pauses that app's video, and WebKit audio
// starting or playing under the app's non-mixing recording interrupts the recording (health #676, #842,
// #2410). So `play` is held while a recording runs, and `stop` silences a pop already under way the moment
// a recording starts: one asked for an instant before the tap (the last command's words landing) is still
// starting up when the recording opens, and would cut it off a fraction of a second in.
export function heardPop(sound, { shown, recording, log }) {
  return {
    play() {
      const on = shown(), held = recording();
      if (log) log({ played: on && !held, ...(held ? { held: 'recording' } : {}) });
      if (!on || held) return false;
      try {
        sound.currentTime = 0;
        const p = sound.play();
        if (p && p.catch) p.catch(() => {});
      } catch (_) {}
      return true;
    },
    stop() {
      try { sound.pause(); sound.currentTime = 0; } catch (_) {}
    },
  };
}
