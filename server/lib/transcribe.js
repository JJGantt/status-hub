// Speech → text through Groq Whisper, for a clip of ANY length.
//
// Groq refuses a direct upload over 25 MB, and a phone clip can be far bigger than its words need: iOS
// Safari's recorder has produced ~1.5 Mbps, so two minutes of speech crossed the cap and the command
// was rejected whole. A clip under the cap goes up untouched — the common case, and no added latency.
// Anything over it is re-encoded to what Whisper actually consumes (16 kHz mono) as 24 kbps Opus and
// cut into half-hour pieces transcribed in order, so no single upload can reach the cap however long
// the command runs. There is deliberately no length limit anywhere here.
//
// The bitrate is CONSTRAINED VBR, not libopus's default: unconstrained, an hour of test tone came out
// at 44 kbps against a 24 kbps target (19.9 MB), too close to the cap to trust. Constrained, a
// half-hour piece measured 5.6 MB.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mp4AudioSeconds } = require('./mp4');

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MAX_BYTES = 24 * 1024 * 1024;   // a margin under Groq's 25 MB direct-upload cap
const SEGMENT_S = 1800;                     // ~5.4 MB per piece at 24 kbps

// Groq identifies the format by the file name's extension, not the part's content-type.
function extFor(ct) {
  return ct.includes('mp4') || ct.includes('m4a') ? 'm4a'
    : ct.includes('mpeg') ? 'mp3' : ct.includes('wav') ? 'wav'
    : ct.includes('ogg') ? 'ogg' : 'webm';
}

// How long one ffmpeg may run before it is killed and its caller told it failed.
const FFMPEG_MS = 120 * 1000;
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: FFMPEG_MS, killSignal: 'SIGKILL' });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', reject);
    p.on('close', (code, sig) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${sig ? 'was killed by ' + sig : 'exited ' + code}: ${err.trim()}`))));
  });
}

// `prompt` is Whisper's own vocabulary hint: text it treats as coming just before the clip, which tilts
// what it writes towards the words and spellings in it. Optional; most callers send none.
//
// Groq first, then OpenAI's Whisper (OPENAI_API_KEY) when Groq fails, so one provider being down does
// not lose a command. Both take the same form and cap a file at 25 MB. When both fail, the caller can
// still hand the clip to the Mac's local Whisper (`/api/voice-command`, status 'untranscribed').
const OPENAI_URL = 'https://api.openai.com/v1/audio/transcriptions';
async function whisper(file, type, name, key, prompt, model) {
  const providers = [
    key && { url: GROQ_URL, key, model: model || 'whisper-large-v3-turbo', label: 'groq' },
    process.env.OPENAI_API_KEY && { url: OPENAI_URL, key: process.env.OPENAI_API_KEY, model: 'whisper-1', label: 'openai' },
  ].filter(Boolean);
  let last;
  const statuses = [];
  for (const p of providers) {
    try {
      const form = new FormData();
      form.append('file', await fs.openAsBlob(file, { type }), name);   // file-backed: never held in memory
      form.append('model', p.model);
      form.append('response_format', 'text');
      // English, always. Left to detect the language, Whisper picks one per clip from its opening audio,
      // and a quiet or noisy opening can land it anywhere: a phone command came back as Icelandic.
      form.append('language', 'en');
      if (prompt) form.append('prompt', prompt);
      const r = await fetch(p.url, { method: 'POST', headers: { Authorization: `Bearer ${p.key}` }, body: form,
                                     signal: AbortSignal.timeout(30000) });
      if (!r.ok) { statuses.push(r.status); throw new Error(`${p.label} ${r.status}`); }
      return (await r.text()).trim();
    } catch (e) {
      last = e;
      console.warn(`[transcribe] ${p.label} failed: ${e.message || e}`);
    }
  }
  // `refused`: every provider answered 400, i.e. the FILE is unreadable (a watch clip that is only an MP4
  // header, 557 bytes for any length), not a provider outage. No other transcriber will read it either.
  const refused = statuses.length === providers.length && statuses.every((s) => s === 400);
  throw Object.assign(new Error(`transcription failed (${last ? last.message : 'no provider'})`), { status: 502, allFailed: true, refused });
}

// How many seconds of audio a clip actually holds. An MP4 (every iPhone and watch recording) is read
// from its own boxes in-process (lib/mp4.js), in microseconds. Anything else falls back to an ffmpeg
// stream copy, read off its packet timestamps, and the command's answer waits for it (see fly.toml on
// what an ffmpeg launch costs). null when neither can read it, which says nothing either way.
async function clipSeconds(file) {
  try {
    const s = mp4AudioSeconds(await fs.promises.readFile(file));
    if (s != null) return s;
  } catch (e) { console.error(`[transcribe] reading the clip's MP4 boxes failed: ${e.message || e}`); }
  return ffmpegSeconds(file);
}
function ffmpegSeconds(file) {
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-c', 'copy', '-f', 'null', '-'],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: 30 * 1000, killSignal: 'SIGKILL' });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', () => resolve(null));
    p.on('close', (code, sig) => {
      if (sig) { console.error(`[transcribe] measuring a clip was killed by ${sig}`); return resolve(null); }
      const m = [...err.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
      resolve(m ? +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]) : null);
    });
  });
}

// WHISPER WRITES "Thank you." FOR A CLIP WITH NO SPEECH IN IT — silence, breath, a room. A transcript
// that is that phrase and nothing else is treated as nothing heard, so it is never run as a command or
// typed into a session. The cost is that saying only "thank you" is dropped too. The same rule is in
// voice-pipeline's server.py and mac-listener/listener.py, the other two places speech becomes text, and
// again where a model is started from words: the voice worker, and a session follow-up (routes/sessions.js).
//
// A TRANSCRIPT WITH NO LETTER OR DIGIT IN IT IS NOTHING HEARD TOO. Whisper writes "." for a clip of
// near-silence (a phone command resumed after an app switch and stopped at once), and a dictation that
// came back as "." was typed into a session as the whole message. Unicode classes, because JS `\W`
// counts every non-ASCII letter as punctuation.
const NOTHING_SAID = /^\W*thank\s+you\W*$/i;
const NO_WORDS = /^[^\p{L}\p{N}]*$/u;
const heard = (t) => (NOTHING_SAID.test(t) || NO_WORDS.test(t) ? '' : t);

// `model` picks the Groq model; omitted, it is turbo. Turbo can drop a whole stretch of a clip and
// return the rest as if that were everything: a 27s watch command lost its first 10s (the cereal) on
// every one of five tries, while that 10s sent alone came back word for word.
//
// → { transcript, segments } — segments is 0 when the clip went up as recorded.
async function transcribe(file, contentType, key, { prompt, model } = {}) {
  const { transcript, segments } = await transcribeAll(file, contentType, key, prompt, model);
  return { transcript: heard(transcript), segments };
}

async function transcribeAll(file, contentType, key, prompt, model) {
  const ct = String(contentType || 'audio/webm');
  const { size } = await fs.promises.stat(file);
  if (size <= GROQ_MAX_BYTES) return { transcript: await whisper(file, ct, `clip.${extFor(ct)}`, key, prompt, model), segments: 0 };
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clip-'));
  try {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'libopus', '-b:a', '24k', '-vbr', 'constrained', '-f', 'segment', '-segment_time', String(SEGMENT_S),
      path.join(dir, 'part%04d.ogg')]);
    const parts = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.ogg')).sort();
    const texts = [];
    for (const p of parts) texts.push(await whisper(path.join(dir, p), 'audio/ogg', p, key, prompt, model));
    return { transcript: texts.filter(Boolean).join(' '), segments: parts.length };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}


// WORD TIMINGS, for cutting a saved recording at the end of a spoken marker ("starting now") — see
// lib/recording.js. Not on the command path: only /api/list-recordings calls it, on a clip already kept.
// Same providers as `whisper` (both return per-word times with `verbose_json`), and the same half-hour
// pieces for a clip over the upload cap, with each piece's times shifted by where it starts.
// → [{ word, start, end }] in seconds of the original file.
async function wordTimes(file, contentType, key) {
  const ct = String(contentType || 'audio/mp4');
  const one = async (f, type, name, offset) => {
    const providers = [
      key && { url: GROQ_URL, key, model: 'whisper-large-v3-turbo', label: 'groq' },
      process.env.OPENAI_API_KEY && { url: OPENAI_URL, key: process.env.OPENAI_API_KEY, model: 'whisper-1', label: 'openai' },
    ].filter(Boolean);
    let last;
    for (const p of providers) {
      try {
        const form = new FormData();
        form.append('file', await fs.openAsBlob(f, { type }), name);
        form.append('model', p.model);
        form.append('response_format', 'verbose_json');
        form.append('timestamp_granularities[]', 'word');
        form.append('language', 'en');
        const r = await fetch(p.url, { method: 'POST', headers: { Authorization: `Bearer ${p.key}` }, body: form,
                                       signal: AbortSignal.timeout(120000) });
        if (!r.ok) throw new Error(`${p.label} ${r.status}: ${(await r.text()).slice(0, 200)}`);
        const body = await r.json();
        return (body.words || []).map((w) => ({ word: String(w.word || '').trim(), start: +w.start + offset, end: +w.end + offset }));
      } catch (e) {
        last = e;
        console.warn(`[transcribe] word times: ${p.label} failed: ${e.message || e}`);
      }
    }
    throw new Error(`word timing failed (${last ? last.message : 'no provider'})`);
  };
  const { size } = await fs.promises.stat(file);
  if (size <= GROQ_MAX_BYTES) return one(file, ct, `clip.${extFor(ct)}`, 0);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'words-'));
  try {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'libopus', '-b:a', '24k', '-vbr', 'constrained', '-f', 'segment', '-segment_time', String(SEGMENT_S),
      path.join(dir, 'part%04d.ogg')]);
    const parts = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.ogg')).sort();
    const words = [];
    for (let i = 0; i < parts.length; i++) words.push(...await one(path.join(dir, parts[i]), 'audio/ogg', parts[i], i * SEGMENT_S));
    return words;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Everything from `startS` on, without re-encoding: a stream copy, so the saved take is the recorded
// audio itself. `+faststart` puts an MP4's index first, so a player can start before the whole file loads.
async function cutFrom(file, startS, out) {
  const mp4 = /\.(m4a|mp4)$/.test(out);
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', startS.toFixed(3), '-i', file, '-vn',
    '-c:a', 'copy', ...(mp4 ? ['-movflags', '+faststart'] : []), out]);
}

// SHORTENING THE LONG PAUSES IN A LOCKED WATCH RECORDING. A locked recording is held open while the user does
// something else, so it can hold minutes of no speech. Whisper fills a
// long stretch like that with invented words ("Thank you." over and over, or a stranger's sentence), so
// those stretches are cut down before transcription.
//
// Only LONG pauses, and never down to nothing: a pause over QUIET_LONGER_S keeps QUIET_KEEP_S at each edge.
// Whisper reads pauses as sentence breaks, and cutting close to speech merges sentences and drops the words
// either side of the cut. On a measured 27s command, gaps over 1.5s shrunk
// to 1s merged two sentences into one wrong one; gaps over 6s shrunk to 4s came back word for word.
//
// `quiet` is the watch's own speech classifier's verdict: [[start, end], …] in seconds of the file.
// → { file, cut, gaps } — a shortened 16 kHz WAV, the seconds removed and how many pauses — or null when nothing was long enough to cut.
const QUIET_LONGER_S = 6;
const QUIET_KEEP_S = 2;
async function shortenPauses(file, quiet) {
  const cuts = (quiet || [])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b - a > QUIET_LONGER_S)
    .map(([a, b]) => [a + QUIET_KEEP_S, b - QUIET_KEEP_S]);
  if (!cuts.length) return null;
  const out = path.join(os.tmpdir(), 'quiet-' + process.hrtime.bigint() + '.wav');
  // The encoder's priming offsets an AAC file's first timestamp (0.13s on the watch), so the clock is
  // zeroed before the watch's seconds are applied to it.
  const drop = cuts.map(([a, b]) => `between(t,${a.toFixed(2)},${b.toFixed(2)})`).join('+');
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-vn',
    '-af', `asetpts=PTS-STARTPTS,aselect='not(${drop})',asetpts=N/SR/TB`, '-ac', '1', '-ar', '16000', out]);
  return { file: out, cut: cuts.reduce((n, [a, b]) => n + (b - a), 0), gaps: cuts.length };
}

// Speech → text with WHO SAID IT, for a watch rewind grab (docs/REWIND.md). OpenAI's diarizing model:
// it returns the words as segments, each tagged with an anonymous speaker (A, B, …). No Groq fallback,
// because Groq has no diarization; the caller falls back to plain `transcribe` and says so.
// `chunking_strategy: auto` is required by the API for clips over 30 s, which a ring of 30 s plus its
// encoder padding can be.
// → { transcript: "A: …\nB: …", segments: [{ speaker, start, end, text }], model }
const DIARIZE_MODEL = 'gpt-4o-transcribe-diarize';
async function diarize(file, contentType) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY not set');
  const ct = String(contentType || 'audio/mp4');
  const form = new FormData();
  form.append('file', await fs.openAsBlob(file, { type: ct }), `clip.${extFor(ct)}`);
  form.append('model', DIARIZE_MODEL);
  form.append('response_format', 'diarized_json');
  form.append('chunking_strategy', 'auto');
  form.append('language', 'en');
  const r = await fetch(OPENAI_URL, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
                                      signal: AbortSignal.timeout(90000) });
  if (!r.ok) throw new Error(`openai diarize ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const body = await r.json();
  const segments = (body.segments || []).map((g) => ({ speaker: String(g.speaker ?? '?'), start: g.start, end: g.end,
                                                       text: String(g.text || '').trim() })).filter((g) => g.text);
  // Consecutive segments from the same speaker are one turn on screen.
  const turns = [];
  for (const g of segments) {
    const last = turns[turns.length - 1];
    if (last && last.speaker === g.speaker) last.text += ' ' + g.text;
    else turns.push({ speaker: g.speaker, text: g.text });
  }
  const transcript = turns.length ? turns.map((t) => `${t.speaker}: ${t.text}`).join('\n') : heard(String(body.text || '').trim());
  return { transcript, segments, model: DIARIZE_MODEL };
}

module.exports = { transcribe, wordTimes, cutFrom, heard, shortenPauses, diarize, NOTHING_SAID, clipSeconds, extFor, GROQ_MAX_BYTES, SEGMENT_S };
