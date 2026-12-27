// **A reply read aloud in a real voice**: the text the hub already shows, turned into speech by Groq's
// Orpheus model, one short chunk at a time. Chunked because the model takes a short input per request
// and because a chunk is what lets playback start before the rest exists: the client plays chunk 0
// while it fetches the next, and the model renders far faster than the voice speaks, so it stays ahead.
//
// Only on request — a play button — and every rendered chunk is kept, so a replay costs nothing.
const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const URL = 'https://api.groq.com/openai/v1/audio/speech';
const MODEL = 'canopylabs/orpheus-v1-english';
// The voice is the hub setting `tts_voice` (the Settings page), so changing it needs no deploy and no
// app build. Orpheus's women are autumn, diana and hannah.
const VOICES = ['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy'];
const DEFAULT_VOICE = 'hannah';
const MAX = 190;   // under the model's per-request input cap

// What is SAID: the reply's text with its markdown syntax gone. Code blocks are skipped outright —
// read aloud they are noise — and a link says its label, never its address.
function spoken(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*\|?\s*:?-{2,}.*$/gm, '')
    .replace(/\|/g, ', ')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

// Sentences, packed up to MAX characters. The FIRST chunk is kept to one sentence on purpose: it is the
// one the user waits for, and a shorter input comes back sooner.
function chunks(text) {
  const lines = spoken(text).split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const sentences = [];
  for (const line of lines) {
    // A line with no closing punctuation (a list item, a heading) ends a sentence of its own.
    for (const s of line.split(/(?<=[.!?:;])\s+/)) {
      let rest = s.trim();
      while (rest.length > MAX) {
        const cut = Math.max(rest.lastIndexOf(', ', MAX), rest.lastIndexOf(' ', MAX));
        const at = cut > MAX / 2 ? cut : MAX;
        sentences.push(rest.slice(0, at).trim());
        rest = rest.slice(at).trim();
      }
      if (rest) sentences.push(/[.!?:;,]$/.test(rest) ? rest : rest + '.');
    }
  }
  const out = [];
  for (const s of sentences) {
    const last = out[out.length - 1];
    if (out.length > 1 && last.length + 1 + s.length <= MAX) out[out.length - 1] = last + ' ' + s;
    else out.push(s);
  }
  return out;
}

// Rendered audio by chunk text, newest kept, bounded in bytes: a chunk is a WAV of half a megabyte or so, and
// the hub's machine has 1 GB for everything.
const CACHE_BYTES = 48 * 1024 * 1024;
function byteCache(max) {
  const held = new Map();
  let bytes = 0;
  return {
    get(id) { const b = held.get(id); if (b) { held.delete(id); held.set(id, b); } return b; },
    set(id, buf) {
      const was = held.get(id);
      if (was) { bytes -= was.length; held.delete(id); }
      held.set(id, buf); bytes += buf.length;
      for (const [k, b] of held) { if (bytes <= max) break; held.delete(k); bytes -= b.length; }
    },
    get bytes() { return bytes; },
  };
}
const cache = byteCache(CACHE_BYTES);

// SPEED is applied after rendering, not asked of Groq: Orpheus ignores the `speed` field and returns the same
// clip. ffmpeg's atempo stretches time without raising the pitch. Through files, not pipes: a WAV
// written to a pipe has no length in its header, which AVAudioFile on the watch will not read.
// `tts_speed` on the Settings page.
const DEFAULT_SPEED = 1.2;
function speedOf(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0.8 && n <= 1.6 ? n : DEFAULT_SPEED;
}

// LOUDNESS is shaped here too, on every reply, because the watch's speaker is small and its volume is
// already all the way up: the only headroom left is in the audio. Orpheus renders conversational speech
// around -26 LUFS with peaks 8-9 dB under full scale. A compressor evens the words out, dynaudnorm lifts
// the quiet stretches, and a limiter takes the result to just under clipping, which measures about 11 dB
// louder at the same peak. `surface: 'watch'` also cuts what that speaker cannot reproduce (below
// ~250 Hz, energy that only eats headroom) and lifts the 3 kHz band that carries consonants over road
// noise; a phone or AirPods keep the full range.
const LOUD = 'acompressor=threshold=-30dB:ratio=4:attack=3:release=60:makeup=8dB,' +
  'dynaudnorm=f=150:g=7:p=0.95:m=40,alimiter=limit=0.95:attack=1:release=40:level=false';
const VOICING = {
  watch: 'highpass=f=250:p=2,equalizer=f=3000:t=q:w=1:g=5',
  default: 'highpass=f=80',
};

async function shape(wav, speed, surface) {
  const filters = [speed === 1 ? null : `atempo=${speed}`, VOICING[surface] || VOICING.default, LOUD];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tts-'));
  const a = path.join(dir, 'in.wav'), b = path.join(dir, 'out.wav');
  try {
    await fs.writeFile(a, wav);
    await new Promise((ok, no) => execFile('ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', a, '-filter:a', filters.filter(Boolean).join(','),
        '-c:a', 'pcm_s16le', '-y', b], { timeout: 30 * 1000, killSignal: 'SIGKILL' },
      (err) => (err ? no(err) : ok())));
    return await fs.readFile(b);
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function synth(input, key, { voice, speed, surface } = {}) {
  const raw = await render(input, key, voice);
  return shape(raw, speedOf(speed), surface);
}

async function render(input, key, voice) {
  const VOICE = VOICES.includes(voice) ? voice : DEFAULT_VOICE;
  const id = crypto.createHash('sha1').update(MODEL + VOICE + input).digest('hex');
  const hit = cache.get(id);
  if (hit) return hit;
  // A 429 says how long to wait, and the client is chunks ahead of the voice, so waiting out a short
  // one costs nothing audible. The account's limits are on every response (docs/HUB-INTERNALS.md).
  let r;
  for (let attempt = 0; ; attempt++) {
    r = await fetch(URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, voice: VOICE, input, response_format: 'wav' }),
      signal: AbortSignal.timeout(30 * 1000),
    });
    if (r.status !== 429 || attempt >= 6) break;
    const body = await r.text();
    // A wait of minutes or more is not worth holding a play open for.
    const m = /try again in (?:(\d+)m)?([\d.]+)s/.exec(body);
    const named = m ? Number(m[1] || 0) * 60 + Number(m[2]) : 2;
    if (named > 20) { r = new Response(body, { status: 429 }); break; }
    const wait = named + 0.3;
    console.log('[tts] rate limited, waiting', wait, 's');
    await new Promise((ok) => setTimeout(ok, wait * 1000));
  }
  if (!r.ok) throw new Error(`groq tts ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  cache.set(id, buf);
  return buf;
}

module.exports = { byteCache, spoken, chunks, synth, VOICES, DEFAULT_VOICE, DEFAULT_SPEED };
