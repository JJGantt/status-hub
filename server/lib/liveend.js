'use strict';
// ENDING A WATCH COMMAND THAT THE TV IS HOLDING OPEN. The watch ends a command at the user's silence, and its
// speech classifier counts a TV's voices as speech, so with the TV on a one-sentence command can run on for
// minutes. While a command streams to the hub (/api/voice-live), the hub checks it: at `first` seconds of
// audio, then every `every` seconds, it transcribes what has arrived and ends the recording when either
//
//   quiet  no word has been transcribed for `quiet` seconds, at two checks running. The watch still hears
//          "speech", the transcriber finds none: a TV under the user's voice. Two, because a transcript of the
//          audio SO FAR can drop the last words before its cut and read a sentence still going as a pause;
//          the next check, with those words no longer at the edge, has them. Never before the first word: a
//          command can start after a long breath.
//   model  Sonnet, given the transcript with each line's loudness against the opening, says the
//          user has finished and what follows is the TV or another person.
//
// A trailing "Thank you." is Whisper's invention over quiet audio, usually at the cut, and is dropped before
// either rule sees it (FILLER): shown to the model, a quiet one reads as a new voice starting.
//
// Sonnet rather than Haiku: shown a 15s transcript of his command followed by plain poker commentary, Haiku
// answered done once in three tries and Sonnet three in three, in about 1.8s each.
//
// Ending only stops the recording: the whole clip goes up as a normal command and the model that answers it
// ignores whatever came after the command, as it always has. Nothing is cut out, so a wrong call costs a
// recording that stopped early, never words thrown away. docs/WATCH.md § The hub ends a command the TV
// holds open.

const DEFAULTS = { on: true, first: 10, every: 5, quiet: 4 };
// The checks thin out as a recording runs long: a long one is a dictation, and checking it every 5s for
// twenty minutes would be hundreds of model calls for nothing.
const THIN_AFTER_S = [[60, 10], [120, 30]];

// The `watch_end_*` settings, each falling back to its default when unset or not a positive number.
function settingsFrom(all) {
  const num = (k, d) => { const v = parseFloat(all && all[k]); return Number.isFinite(v) && v > 0 ? v : d; };
  return {
    on: String((all && all.watch_end_check) ?? '1') !== '0',
    first: num('watch_end_first_s', DEFAULTS.first),
    every: num('watch_end_every_s', DEFAULTS.every),
    quiet: num('watch_end_quiet_s', DEFAULTS.quiet),
  };
}

// The checkpoint after `prev` (seconds of audio), or the first one.
function nextCheckpoint(prev, s) {
  if (prev == null) return s.first;
  let step = s.every;
  for (const [after, every] of THIN_AFTER_S) if (prev >= after) step = Math.max(step, every);
  return prev + step;
}

// A trailing group of these words alone is what Whisper writes over quiet audio, most often right at the cut
// of a transcript of the audio so far, straight after the last real word. Dropping it decides nothing about
// what is sent (the whole clip still goes up); it only keeps a phantom voice out of the decision.
const FILLER = new Set(['thank', 'thanks', 'you', 'for', 'watching', 'bye']);
const FILLER_MAX = 4;
const norm = (w) => String(w || '').toLowerCase().replace(/[^a-z']/g, '');

function withoutFiller(words) {
  let i = words.length;
  while (i > 0 && FILLER.has(norm(words[i - 1].word))) i--;
  return words.length - i > FILLER_MAX ? words : words.slice(0, i);
}

// Seconds since the last word, at `heldS` seconds of audio; null before the first word.
function quietFor(words, heldS) {
  return words && words.length ? heldS - words[words.length - 1].end : null;
}

// The transcript as timed lines, each with its loudness against the opening. A line breaks at a pause, at
// fourteen words, or where the loudness jumps: a command and the TV after it often run together with no
// pause, and one line spanning both would carry a loudness that is neither.
const LINE_GAP_S = 0.6, LINE_WORDS = 14, LINE_JUMP_DB = 10, OPENING_S = 6;
function linesFor(words, dbOf) {
  const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const wdb = words.map((w) => dbOf(w.start, w.end));
  const ref = median(words.map((w, i) => (w.start < OPENING_S ? wdb[i] : null)).filter((v) => v != null));
  const lines = [];
  let cur = [];
  words.forEach((w, i) => {
    const prev = cur[cur.length - 1];
    if (prev && (w.start - words[prev].end > LINE_GAP_S || cur.length >= LINE_WORDS
                 || Math.abs(wdb[i] - wdb[prev]) >= LINE_JUMP_DB)) { lines.push(cur); cur = []; }
    cur.push(i);
  });
  if (cur.length) lines.push(cur);
  return lines.map((ix) => {
    const t0 = words[ix[0]].start, t1 = words[ix[ix.length - 1]].end;
    const text = ix.map((i) => words[i].word).join(' ');
    const rel = ref == null ? null : Math.round(dbOf(t0, t1) - ref);
    return `[${t0.toFixed(1).padStart(5)}s${rel == null ? '' : `, ${rel >= 0 ? '+' : ''}${rel} dB`}] ${text}`;
  }).join('\n');
}

const PROMPT = `You watch a voice command being recorded on Jared's watch while a TV, video or other people may be audible nearby. The microphone hears all of it, and you get the transcript so far as timed lines. Each line carries its loudness relative to the start of the recording, where Jared is speaking. On the wrist his voice is usually far louder than a TV (a TV typically reads 15 to 30 dB quieter), but not always: his arm may be down or the TV loud, so treat loudness as a hint that supports a change you can see in the words, never as proof by itself.

Decide one thing: has Jared FINISHED talking to his assistant, with what follows clearly coming from something else (TV, a video, a game, another person)?

Jared often dictates long, rambling, self-correcting messages: tangents, restarts, filler, thinking out loud, changing his mind, talking about things he is watching or doing. All of that is still him talking to the assistant, and stopping it early loses his command. Say done ONLY when the text after a point is clearly not him addressing the assistant: a different voice, register and topic, such as narration, commentary, dialogue, a lecture or an ad, that does not continue his train of thought. If there is any real doubt, continue. If the whole recording so far is that other source with nothing addressed to the assistant, say done.

Answer with one word only: done or continue.`;

// 'done', 'continue', or null when the answer is neither.
function verdictOf(text) {
  const m = String(text || '').toLowerCase().match(/\b(done|continue)\b/);
  return m ? m[1] : null;
}

// One recording's checks. `deps`:
//   words(audio) -> [{ word, start, end }]   the audio so far transcribed with word times
//   levels(audio) -> (t0, t1) => dB          its loudness
//   ask(system, user) -> text                the model's answer
//   now() -> ms
// `onEnd({ why, atS, quietS })` runs once, when a check decides the recording is over.
class EndCheck {
  constructor({ id, settings, deps, onEnd, log = console.log, error = console.error, sample = () => {} }) {
    Object.assign(this, { id, s: settings, deps, onEnd, log, error, sample });
    this.next = nextCheckpoint(null, settings);
    this.busy = false;
    this.stopped = null;
    this.checks = 0;
    this.quietBefore = false;   // the last check found the recording quiet
  }

  // Audio has arrived: `heldS` seconds so far, `audio()` the bytes so far.
  heard(heldS, audio) {
    if (this.stopped || this.busy || heldS < this.next) return;
    this.busy = true;
    const at = this.next;
    this.run(heldS, audio()).catch((e) => this.error(`[voice-live-end] ${this.id} check at ${at}s failed: ${e.message || e}`))
      .finally(() => {
        this.busy = false;
        this.next = nextCheckpoint(at, this.s);
        while (this.next <= at) this.next = nextCheckpoint(this.next, this.s);
      });
  }

  stop(why) { if (!this.stopped) this.stopped = why; }

  async run(heldS, audio) {
    const t = this.deps.now();
    this.checks++;
    const words = withoutFiller(await this.deps.words(audio));
    if (this.stopped) return;
    const quietS = quietFor(words, heldS);
    const quiet = quietS != null && quietS >= this.s.quiet;
    const twice = quiet && this.quietBefore;
    this.quietBefore = quiet;
    if (twice) return this.end('quiet', heldS, quietS, t);
    if (!words.length) { this.log(`[voice-live-end] ${this.id} no words yet at ${heldS.toFixed(1)}s`); return; }
    const dbOf = await this.deps.levels(audio);
    if (this.stopped) return;
    const answer = await this.deps.ask(PROMPT, `Transcript so far (${Math.round(heldS)}s recorded):\n${linesFor(words, dbOf)}`);
    const v = verdictOf(answer);
    const ms = this.deps.now() - t;
    this.sample('live-end:check', ms);
    if (v == null) {
      this.error(`[voice-live-end] ${this.id} the model's answer at ${heldS.toFixed(1)}s was neither done nor continue: ${JSON.stringify(String(answer).slice(0, 200))}`);
      return;
    }
    if (v === 'done' && !this.stopped) return this.end('model', heldS, quietS, t);
    this.log(`[voice-live-end] ${this.id} continue at ${heldS.toFixed(1)}s (${words.length} words, ${quietS.toFixed(1)}s since the last${quiet ? ', quiet once' : ''}, ${ms}ms)`);
  }

  end(why, heldS, quietS, t) {
    if (this.stopped) return;
    this.stopped = 'ended';
    const ms = this.deps.now() - t;
    if (why === 'quiet') this.sample('live-end:check', ms);
    this.log(`[voice-live-end] ${this.id} ending it: ${why} at ${heldS.toFixed(1)}s (${quietS.toFixed(1)}s since the last word, check ${ms}ms)`);
    this.onEnd({ why, atS: +heldS.toFixed(1), quietS: +quietS.toFixed(1), checks: this.checks });
  }
}

module.exports = { EndCheck, settingsFrom, nextCheckpoint, quietFor, withoutFiller, linesFor, verdictOf, PROMPT, DEFAULTS };
