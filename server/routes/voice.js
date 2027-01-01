'use strict';
const { transcribe, shortenPauses, diarize, clipSeconds, extFor, wordTimes, cutFrom } = require('../lib/transcribe');
const { startAfter, timedLine } = require('../lib/recording');
const { latency, hubStages } = require('../lib/latency');
const crypto = require('crypto');
const { execFile } = require('child_process');
const express = require('express');
const fs = require('fs');
const heicConvert = require('heic-convert');
const { localDate, etNowString } = require('../lib/dates');
const ops = require('../lib/report');
const { clientFailure, SOURCES: CLIENT_FAIL_SOURCES } = require('../lib/clientfail');
const { createFloodGuard } = require('../lib/clientflood');
const { keepRow } = require('../lib/clientkeep');
const { createResendGuard } = require('../lib/clientresend');
const { createWebStack } = require('../lib/webstack');
const { vanishedRecordings, RECORD_EVENTS } = require('../lib/outcomes');
const { FrameReader, endOf, adtsSeconds, PauseClock, BrokenStreams, endedBy, QUIET_STALLED_MS, RECOVER_GRACE_MS } = require('../lib/livestream');
const { EndCheck, settingsFrom: endSettingsFrom } = require('../lib/liveend');
const fastModel = require('../lib/fastmodel');
const { heardStart, heardEnd } = require('../lib/streams');
const chunked = require('../lib/chunkstream');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { fail, logged } = require('../lib/httpfail');
const { stallMessage } = require('../lib/streamstall');
const { signVoiceRequest } = require('../lib/rowsign');

const BOOT_MS = Date.now();

module.exports = function (ctx) {
  const {
    CLIENT_NOW_RE, GROQ_API_KEY, SUPABASE_KEY, SUPABASE_URL, VOICE_RESET_SENTINEL,
    deliverDictation, dirtySettings, gated, noteRinger, pushVoice, putSetting, rowSigner, sb, sbWrite, settingsAll, watchBattery,
  } = ctx;
  // Every voice_requests row the hub writes carries its token (lib/rowsign.js): the worker acts on no other.
  const enqueue = (row) => sbWrite('voice_requests', 'POST', signVoiceRequest(rowSigner, row));

  // De-dupe resent sends: the durable outboxes (photos, and every voice clip) re-POST when a screen-lock
  // or a dropped connection killed the ack after the server had already enqueued. A client_msg_id turns
  // that retry into a no-op instead of a duplicate command. In-memory suffices — the hub runs a single
  // instance and the retry window is seconds to minutes; the map is bounded so it can't grow without limit.
  const seenMsgIds = new Map();   // client_msg_id -> the voice_requests id it enqueued (null if none returned)
  function markSeen(msgId, requestId = null) {
    if (!msgId) return;
    seenMsgIds.set(msgId, requestId);
    if (seenMsgIds.size > 1000) seenMsgIds.delete(seenMsgIds.keys().next().value);
  }
  // A resend that arrives while the first copy is still being handled (a clip takes seconds to transcribe,
  // and a dropped connection resends at once) waits for that copy to end, then finds its id in seenMsgIds.
  // Only a send with the same client_msg_id ever waits here, and never on one whose audio is still arriving:
  // a clip is claimed once it is in hand, so a connection that died mid-upload holds nothing up.
  const handlingMsgIds = new Map();   // client_msg_id -> a promise settled when its handler ends
  async function claimMsgId(msgId) {
    if (!msgId) return () => {};
    for (;;) {
      if (seenMsgIds.has(msgId)) return null;
      if (!handlingMsgIds.has(msgId)) break;
      await handlingMsgIds.get(msgId);
    }
    let done;
    const mine = new Promise((r) => { done = r; });
    handlingMsgIds.set(msgId, mine);
    return () => { if (handlingMsgIds.get(msgId) === mine) handlingMsgIds.delete(msgId); done(); };
  }

  // Where the user was when speaking, if the device sent it: numbers from the watch's or the browser's
  // location fix, and a place name only when the device produced one itself. Nothing here looks a
  // position up, so a command never sends the user's location to a third party. It is stored on the request
  // row, and a trigger there keeps `locations` current (data-layer 00129), which a model reads through
  // `get_location` only when a request depends on where the user is.
  function parseLocation(src) {
    const lat = parseFloat(src && src.lat), lon = parseFloat(src && src.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    const acc = parseFloat(src.acc);
    const place = typeof src.place === 'string' ? src.place.trim().slice(0, 160) : '';
    return { lat: +lat.toFixed(5), lon: +lon.toFixed(5),
             ...(Number.isFinite(acc) ? { acc: Math.round(acc) } : {}), ...(place ? { place } : {}) };
  }

  // The recording behind a phone command, kept in the voice-clips bucket for as long as its voice_requests
  // row (pi-desk's sweepRetention deletes both after KEEP_REQUEST_DAYS). Without it a bad transcription
  // leaves nothing to go on: a clip heard as Icelandic can only be understood by listening to it, and the
  // temp file is gone when this handler ends. Runs after the reply and swallows its own failure, so it can
  // neither slow a command down nor fail one.
  const CLIP_BUCKET = 'voice-clips';

  // ---- IS IT THE USER? speaker ID for the devices that UPLOAD a clip -------------------------------------
  // The Mac and the ESP score every utterance against the user's voiceprint before it becomes a command, and
  // the phone and the watch never could: the model (ECAPA) lives in the voice server, and those two hand
  // this a finished file instead of streaming. So an always-on watch sent whatever it heard — on
  // 2026-09-23, eleven minutes of it sent a podcast, a television and a room to the worker, and only the
  // worker's own "didn't catch that" kept any of it from running.
  //
  // The clip goes to the voice server as 16k mono WAV (it reads the bucket with the service key it
  // already has) and comes back as the top-3 cosine against the voiceprint. Below `voice_upload_accept`
  // (see the bar below) it is not enqueued.
  //
  // **A gate that cannot run lets the command through.** A voice server that is down, a missing
  // voiceprint and a clip that will not decode all answer 0, and 0 means "cannot tell": eating the user's
  // commands because a service is unreachable is a worse failure than running a stray one.
  const VOICE_VERIFY_URL = process.env.VOICE_VERIFY_URL || 'https://jared-voice.fly.dev/verify';
  const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
  // A press is its own proof: someone holding a watch to their mouth has identified themselves, which is
  // why the phone's own button has never been gated either (docs/LISTENERS.md). Only always-on captures
  // are scored. This set is also what stamps `always_on` on the request, which is the only thing the
  // worker reads to decide whether a turn may be dropped as overheard — so it is the one list of which
  // uploaded labels are listeners.
  const GATED_SOURCES = new Set(['watch', 'phone']);

  async function soundsLikeHim(id, file, source) {
    if (!GATED_SOURCES.has(source)) return { ok: true, why: 'not a listener' };
    const wav = `${os.tmpdir()}/verify-${id}.wav`;
    const object = `${CLIP_BUCKET}/verify/${id}.wav`;
    try {
      // 16k mono, which is what ECAPA is fed everywhere else in the pipeline.
      await new Promise((resolve, reject) => {
        execFile('ffmpeg', ['-v', 'error', '-y', '-i', file, '-ac', '1', '-ar', '16000', wav],
          { timeout: 60 * 1000, killSignal: 'SIGKILL' }, (e) => (e ? reject(e) : resolve()));
      });
      const put = await fetch(`${SUPABASE_URL}/storage/v1/object/${object}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'audio/wav' },
        body: await fs.openAsBlob(wav, { type: 'audio/wav' }),
      });
      if (!put.ok) throw new Error(`upload -> ${put.status}`);
      // The token rides a header, never the URL, where it would land in the voice server's proxy logs.
      const r = await fetch(`${VOICE_VERIFY_URL}?p=${encodeURIComponent(object)}`, {
        headers: VERIFY_TOKEN ? { 'X-Token': VERIFY_TOKEN } : {}, signal: AbortSignal.timeout(20000) });
      const sim = parseFloat(await r.text());
      // ITS OWN SETTING, not the room mics'. `voiceid_accept_threshold` is the ESP's whole-clip gate and
      // reads 0 (off) today; sharing it would mean a number tuned for an ESP streaming raw audio silently
      // deciding what a watch may say, and a 0 there quietly opening this. Unset here is 0.22; 0 is off.
      const raw = parseFloat((await settingsAll()).voice_upload_accept);
      const bar = Number.isFinite(raw) && raw >= 0 ? raw : 0.22;
      if (bar === 0) return { ok: true, sim, why: 'gate off' };
      if (!Number.isFinite(sim) || sim <= 0) return { ok: true, sim, why: 'could not tell' };
      return { ok: sim >= bar, sim, bar };
    } catch (e) {
      // Let through rather than lose the command, but the gate being down is a failure.
      console.error('[voice-verify] speaker check failed, clip let through:', e.message || e);
      return { ok: true, why: `verify failed: ${e.message || e}` };
    } finally {
      fs.promises.unlink(wav).catch(() => {});
      fetch(`${SUPABASE_URL}/storage/v1/object/${object}`, {
        method: 'DELETE', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
      }).catch((e) => console.error('[voice-verify] clip delete', e.message || e));
    }
  }

  // A damaged capture (see /api/voice-command) keeps about 11% of its recorded time and a sound one over
  // 99%, so half sits far from both. Under a second the device's own timing is too coarse to judge by.
  const CAPTURE_MIN_KEPT = 0.5;
  const CAPTURE_CHECK_MIN_S = 1;
  // Whether the Mac's voice worker is heartbeating — the only host with a local Whisper.
  async function macWorkerUp() {
    try {
      const rows = await sb('worker_presence?worker=eq.mac&select=last_seen,info');
      const r = rows && rows[0];
      return !!r && !(r.info || {}).stopping && Date.now() - Date.parse(r.last_seen) < 90e3;
    } catch (e) { console.error('[voice] mac worker presence read failed, treating it as down:', e); return false; }
  }

  // A pressed recording that came back with no words: its clip, kept under unheard/ so it can be listened
  // to or transcribed again. Answers the storage path, or null when the upload failed (logged).
  async function keepUnheard(id, file, contentType) {
    const type = contentType.split(';')[0].trim();
    const object = `unheard/${id}.${extFor(contentType)}`;
    try {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/${object}`, {
        method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': type },
        body: await fs.openAsBlob(file, { type }) });
      if (!r.ok) throw new Error(`upload -> ${r.status}`);
      return `${CLIP_BUCKET}/${object}`;
    } catch (e) { console.error(`[voice-command] could not keep unheard clip ${id}: ${e.message || e}`); return null; }
  }

  // A clip upload still in flight, by request id: the request is claimable before its clip is stored, so
  // /api/list-recordings waits on this rather than finding no audio yet. The hub is one instance.
  const clipUploads = new Map();
  // A dictation (?dry=1: speech typed into a session, or the composer's words) writes no voice_requests
  // row, so its words and its clip are kept in voice_dictations (data-layer 00225), the clip in the same
  // bucket and the same 7-day sweep as a command's.
  async function keepDictation(id, { source, msgId, transcript, file, ct, size, dur }) {
    try {
      const type = ct.split(';')[0].trim();
      const objectPath = `${id}.${extFor(ct)}`;
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/${objectPath}`, {
        method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': type },
        body: await fs.openAsBlob(file, { type }) });
      if (!r.ok) throw new Error(`upload -> ${r.status}`);
      await sbWrite('voice_dictations', 'POST', { id, source, client_msg_id: msgId || null, transcript,
        audio: { path: objectPath, bytes: size, type, ...(dur > 0 ? { dur: +dur.toFixed(1) } : {}) } });
    } catch (e) { console.error(`[voice-command] could not keep dictation ${id}: ${e.message || e}`); }
  }

  function keepClip(id, file, contentType, bytes, dur) {
    const p = storeClip(id, file, contentType, bytes, dur).finally(() => clipUploads.delete(id));
    clipUploads.set(id, p);
    return p;
  }
  async function storeClip(id, file, contentType, bytes, dur) {
    try {
      const type = contentType.split(';')[0].trim();
      const path = `${id}.${extFor(contentType)}`;
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/${path}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': type },
        body: await fs.openAsBlob(file, { type }),
      });
      if (!r.ok) throw new Error(`upload -> ${r.status}`);
      await sbWrite(`voice_requests?id=eq.${id}`, 'PATCH',
        { audio: { path, bytes, type, ...(dur > 0 ? { dur: +dur.toFixed(1) } : {}) } });
    } catch (e) { console.error(`[voice-command] could not keep clip ${id}: ${e.message || e}`); }
  }


  // ---- SAVED RECORDINGS: a command's clip kept on a list item (data-layer 00186) ------------------------
  // The data MCP's `save_recording` posts here with the request the command came from. The clip is cut
  // at the end of the spoken marker (lib/recording.js) using Whisper's word timings, stored whole in the
  // private `list-audio` bucket and appended to the item's `recordings`. `start_s` instead of `after`
  // cuts at a time the model chose from the timed words a missing marker answers with; neither keeps
  // the whole clip.
  const AUDIO_BUCKET = 'list-audio';
  const storageHeaders = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };
  gated.post('/api/list-recordings', express.json(), async (req, res) => {
    const { request_id: rid, item_id: item, after } = req.body || {};
    const startGiven = req.body && req.body.start_s != null ? Number(req.body.start_s) : null;
    if (!/^[0-9a-f-]{36}$/i.test(String(rid || '')) || !item) return res.status(400).json({ error: 'request_id and item_id are required' });
    if (startGiven != null && !(startGiven >= 0)) return res.status(400).json({ error: 'start_s must be a number of seconds' });
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rec-'));
    try {
      if (clipUploads.has(rid)) await clipUploads.get(rid);
      const [row] = (await sb(`voice_requests?id=eq.${rid}&select=audio`)) || [];
      const audio = row && row.audio;
      if (!audio || !audio.path) return res.status(404).json({ error: 'this command kept no recording (only phone and watch recordings are kept)' });
      const src = path.join(dir, 'src.' + audio.path.split('.').pop());
      const got = await fetch(`${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/${audio.path}`, { headers: storageHeaders });
      if (!got.ok) throw new Error(`clip download -> ${got.status}`);
      await pipeline(got.body, fs.createWriteStream(src));

      let start = startGiven ?? 0;
      let words = null;
      if (startGiven == null && after) {
        words = await wordTimes(src, audio.type, GROQ_API_KEY);
        const at = startAfter(words, after);
        if (at == null) {
          return res.status(422).json({ error: `the marker "${after}" is not in the recording's words`,
                                        words: timedLine(words) });
        }
        start = at;
      }
      let file = src;
      if (start > 0.05) {
        file = path.join(dir, 'take.' + audio.path.split('.').pop());
        await cutFrom(src, start, file);
      }
      const dur = await clipSeconds(file).catch((e) => { console.error(`[list-recordings] reading the length of ${file} failed:`, e); return 0; });
      const ext = file.split('.').pop();
      const object = `${String(item).replace(/[^\w-]/g, '')}/${crypto.randomUUID()}.${ext}`;
      const put = await fetch(`${SUPABASE_URL}/storage/v1/object/${AUDIO_BUCKET}/${object}`, {
        method: 'POST', headers: { ...storageHeaders, 'Content-Type': audio.type || 'audio/mp4' },
        body: await fs.openAsBlob(file, { type: audio.type || 'audio/mp4' }),
      });
      if (!put.ok) throw new Error(`recording upload -> ${put.status}`);
      const rec = { path: object, type: audio.type || 'audio/mp4', dur: dur > 0 ? +dur.toFixed(1) : null,
                    at: etNowString(), request_id: rid, start_s: +start.toFixed(2) };
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/append_list_recording`, {
        method: 'POST', headers: { ...storageHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_item: String(item), p_rec: rec, p_updated: etNowString() }),
      });
      if (!r.ok) throw new Error(`append -> ${r.status} ${(await r.text()).slice(0, 200)}`);
      const all = await r.json();
      if (!Array.isArray(all)) {
        await fetch(`${SUPABASE_URL}/storage/v1/object/${AUDIO_BUCKET}/${object}`, { method: 'DELETE', headers: storageHeaders })
          .catch((e) => console.error(`[list-recordings] orphan delete ${object}: ${e.message || e}`));
        return res.status(404).json({ error: `no list item ${item}` });
      }
      // What the take holds, so the caller can check the cut landed where it meant.
      const heardAfter = words ? words.filter((w) => w.start >= start).slice(0, 25).map((w) => w.word).join(' ') : null;
      console.log(`[list-recordings] saved ${rec.dur}s from ${rid} (cut at ${rec.start_s}s) on ${item}: ${object}`);
      res.json({ recording: rec, count: all.length, ...(heardAfter != null ? { starts_with: heardAfter } : {}) });
    } catch (e) {
      console.error(`[list-recordings] save from ${rid} onto ${item} failed: ${e.message || e}`);
      fail(logged(res), e);
    } finally {
      fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // Playback: a short-lived signed link to the object, so the browser's audio element streams it straight
  // from storage with its own range requests (iOS will not play media from a server that ignores them).
  const AUDIO_PATH = /^[\w-]+\/[0-9a-f-]{36}\.(m4a|webm|ogg|mp3|wav)$/;
  gated.get(/^\/api\/list-recordings\/(.+)$/, async (req, res) => {
    const object = req.params[0];
    if (!AUDIO_PATH.test(object)) return res.status(400).end();
    try {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${AUDIO_BUCKET}/${object}`, {
        method: 'POST', headers: { ...storageHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresIn: 6 * 3600 }),
      });
      if (r.status === 404 || r.status === 400) return res.status(404).end();
      if (!r.ok) throw new Error(`sign -> ${r.status}`);
      const { signedURL } = await r.json();
      res.redirect(302, `${SUPABASE_URL}/storage/v1${signedURL}`);
    } catch (e) {
      console.error(`[list-recordings] play ${object}: ${e.message || e}`);
      logged(res).status(502).end();
    }
  });

  // ---- REWIND: a grab from the watch's ring (docs/REWIND.md) -----------------------------------------
  // The watch posts the last N seconds it heard. Every grab is kept whole while the feature is built: the
  // clip in voice-clips under rewind/, and a rewind_grabs row with the words and the timing. Plain Groq
  // Whisper; speaker labels (OpenAI diarize) only with `rewind_diarize` = 1, falling back to Whisper with
  // the failure in the row. Never enqueued — a grab only becomes a command when the user records instructions for it, and
  // that command carries `rewind=<id>` to /api/voice-command.
  const REWIND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  gated.post('/api/rewind', async (req, res) => {
    const tmp = path.join(os.tmpdir(), 'rewind-' + crypto.randomUUID());
    const id = crypto.randomUUID();
    const began = Date.now();
    try {
      await pipeline(req, fs.createWriteStream(tmp));
      const { size } = await fs.promises.stat(tmp);
      if (!size) return res.status(400).json({ error: 'no audio' });
      const ct = String(req.headers['content-type'] || 'audio/mp4').split(';')[0].trim();
      const held = parseFloat(req.query.held);
      // Plain Whisper unless `rewind_diarize` is on: the words go to a model either way, which reads who
      // is talking from the conversation itself, and the speaker-labeled pass costs seconds and money.
      let result = null, error = null;
      if (String((await settingsAll()).rewind_diarize || '') === '1') {
        try { result = await diarize(tmp, ct); }
        catch (e) {
          error = String(e.message || e).slice(0, 500);
          console.log(`[rewind] diarize failed, plain Whisper instead: ${error}`);
        }
      }
      if (!result) {
        const { transcript } = await transcribe(tmp, ct, GROQ_API_KEY);
        result = { transcript, segments: null, model: 'whisper' };
      }
      const ms = Date.now() - began;
      const object = `rewind/${id}.${extFor(ct)}`;
      let audio = null;
      try {
        const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/${object}`, {
          method: 'POST',
          headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': ct },
          body: await fs.openAsBlob(tmp, { type: ct }),
        });
        if (!r.ok) throw new Error(`upload -> ${r.status}`);
        audio = { path: object, bytes: size, type: ct };
      } catch (e) { console.error(`[rewind] could not keep clip ${id}: ${e.message || e}`); }
      await sbWrite('rewind_grabs', 'POST', { id, held_s: Number.isFinite(held) ? held : null, audio, model: result.model,
        transcript: result.transcript, segments: result.segments, error, ms });
      console.log(`[rewind] ${id} ${size} bytes ${Number.isFinite(held) ? held.toFixed(1) + 's ' : ''}${result.model} ` +
        `${(result.segments || []).length} segments ${ms}ms`);
      res.json({ id, transcript: result.transcript, model: result.model });
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    } finally {
      fs.promises.unlink(tmp).catch(() => {});
    }
  });

  // `about`: the inbox answer a command was spoken from (docs/WATCH.md § The inbox). The worker
  // puts that answer and its question on the prompt (voice-pipeline process.py `about_directive`).
  const aboutId = (v) => (/^[0-9a-f-]{36}$/i.test(String(v || '')) ? String(v) : null);

  // What a command recorded for a grab is sent to the model as: the grab's words, framed so the model
  // knows they are overheard audio and that the user's own words are the instructions.
  async function withRewind(rewindId, instructions) {
    const rows = await sb(`rewind_grabs?id=eq.${rewindId}&select=transcript,held_s,model`);
    const g = rows && rows[0];
    if (!g) throw Object.assign(new Error('no such rewind grab'), { status: 404 });
    const secs = g.held_s ? `${Math.round(g.held_s)} seconds` : 'stretch';
    const who = g.model === 'whisper' ? '' : ' Speakers are labeled A, B, … by the transcriber; they are not identified, and one of them may be me.';
    return `[Rewind] Below is a transcription of the last ${secs} of audio my watch overheard.${who} ` +
      `My instructions for what to do with it follow the transcription.\n\nTranscription:\n${g.transcript || '(nothing heard)'}\n\n` +
      `My instructions: ${instructions}`;
  }

  // In-app voice button: the browser/app uploads a recorded clip; we transcribe it with the SAME
  // Groq Whisper the ESP uses, then enqueue into voice_requests exactly like the Jarvis path. The
  // Mac worker claims it and writes the user+assistant turns into voice_messages (focus 'hub') —
  // the one shared conversation shown on the TV wall and in the app.
  //
  // There is NO size or length limit on a command. The body streams to a temp file rather than into
  // memory (a long uncompressed phone clip would not fit in this 256 MB machine), and lib/transcribe.js
  // re-encodes and splits anything too big for Groq. The file is deleted as soon as the request ends.
  // Uploads in the air, which a restart would cut off: `deploy.sh` waits for this to reach zero
  // (GET /api/voice-inflight) after the microphones are free, since a clip is still uploading after
  // its recording has ended and released `voice_muted`.
  // A clip is still being stored after its upload has been answered (`keepClip`), so that counts too.
  let voiceInflight = 0;
  const ALT_WAIT_MS = Number(process.env.ALT_WAIT_MS) || 3000;
  // `p`, or null once `ms` have passed without it (`late` is told).
  const within = (p, ms, late) => {
    let t;
    return Promise.race([p, new Promise((r) => { t = setTimeout(() => { late(); r(null); }, ms); })]).finally(() => clearTimeout(t));
  };
  const inflight = (req, res, next) => {
    voiceInflight++;
    let done = false;
    res.on('close', () => { if (!done) { done = true; voiceInflight--; } });
    next();
  };
  gated.get('/api/voice-inflight', (req, res) => res.json({ inflight: voiceInflight + clipUploads.size }));
  gated.post('/api/voice-command', inflight, async (req, res) => {
    const tmp = path.join(os.tmpdir(), 'voice-' + crypto.randomUUID());
    let short = null;   // the pause-shortened copy of a locked clip, removed with tmp
    // Where this command's time goes, written on the request row (voice_requests.timing, HUB-INTERNALS.md
    // § Command timing) so a slow turn can be traced after the process log has rolled over.
    const t0 = Date.now();
    const timing = { hub_received: new Date(t0).toISOString() };
    const since = (t) => Date.now() - t;
    let id = null;
    let release = null;   // ends this send's hold on its client_msg_id (claimMsgId)
    // A watch command names the stream it was recorded through. Noted first, before anything can answer
    // early: it is what tells a broken stream's grace that the watch delivered the recording itself.
    const liveRef = String(req.query.live || '');
    let inHand = false;   // the hub holds this command's audio, or already ran the command
    if (LIVE_ID.test(liveRef)) {
      const recovered = brokenStreams.sent(liveRef);
      if (recovered) timing.supersedes = recovered;
    }
    try {
      if (!GROQ_API_KEY && !process.env.OPENAI_API_KEY) { req.resume(); return res.status(503).json({ error: 'transcription not configured' }); }
      // ?dry=1 → transcribe only, no enqueue. The chat composer uses this while photos are pending: the
      // transcript lands in the text box so the user sends text + photos together when they're ready.
      const dry = String(req.query.dry || '') === '1';
      const msgId = String(req.query.client_msg_id || '').slice(0, 64);
      const answerDuplicate = () => { inHand = true; req.resume(); res.json({ enqueued: true, duplicate: true, id: seenMsgIds.get(msgId) }); };
      if (!dry && msgId && seenMsgIds.has(msgId)) return answerDuplicate();
      // The navbar mic sends ?quick=1, which tags the request's source `web-quick`.
      const quick = String(req.query.quick || '') === '1';
      // A listener names itself, so a new device is a label rather than a code change here. Unknown or
      // absent falls back to the two the FAB has always used.
      const srcRaw = String(req.query.source || '').trim().toLowerCase();
      const source = /^[a-z0-9][a-z0-9-]{0,23}$/.test(srcRaw) ? srcRaw : (quick ? 'web-quick' : 'web');
      id = crypto.randomUUID();   // chosen here so the caller can wait on it (/api/voice-reply/:id)
      // A PRESSED command is on screen everywhere from this moment, before its audio has even arrived
      // (heardStart). Not a listener's capture, which is often room noise, and not a dictation.
      if (!dry && !GATED_SOURCES.has(source)) {
        heardStart({ id, cmid: msgId || undefined, text: '', status: 'transcribing', created_at: new Date(t0).toISOString() });
      }
      // A command whose recording was streamed while it ran (/api/voice-live) is sent as just its details,
      // with no body: the hub already holds the audio, so the clip does not cross the network a second
      // time. 409 `upload` when the stream did not arrive whole; the watch then sends the clip itself.
      const fromLive = String(req.headers['x-audio-source'] || '') === 'live';
      let liveHeld = null;   // seconds the streamed audio holds, counted from its frames (adtsSeconds)
      const dur = parseFloat(req.query.dur);
      // THE STREAM THIS CLIP WAS RECORDED THROUGH (/api/voice-chunk), and the streams of any parts held
      // before an interruption. The upload is the definitive copy; the streams only stand in for it when it
      // never comes. One the hub already used — the device went silent and the hub acted on what had
      // streamed — makes this upload a duplicate, unless the upload holds clearly more than the stream did.
      const streamIds = String(req.query.streams || '').split(',').filter((v) => LIVE_ID.test(v)).slice(0, 16);
      const used = await consumeStreams(streamIds, dur);
      if (used && !dry) { inHand = true; req.resume(); return res.json({ enqueued: true, duplicate: true, id: used }); }
      let ct = String(req.headers['content-type'] || 'audio/webm');
      if (fromLive) {
        req.resume();
        const got = await liveAudio(String(req.query.live || ''), tmp, dur);
        timing.live_wait_ms = since(t0);
        if (got.ok) Object.assign(timing, { live_end_wait_ms: got.endWaitMs, live_remux_ms: got.remuxMs });
        // A streamed command normally finds its audio within ~100 ms. A longer wait is reported per command
        // with where it went, since the stage's latency report fires only on the change (WATCHLIST 'A
        // voice-command stage gets slower').
        if (got.ok && timing.live_wait_ms > LIVE_SLOW_MS) {
          console.error(`[voice-live] ${req.query.live} took ${timing.live_wait_ms}ms to give its audio to command ${id}: `
            + `waited ${got.endWaitMs}ms for the stream to settle (settled ${got.settledVsAsk}ms and last byte ${got.lastByteVsAsk}ms `
            + `from the ask), remux ${got.remuxMs}ms`);
        }
        if (!got.ok) {
          console.log(`[voice-command] live audio for ${req.query.live || '-'} not usable (${got.why}); asking for the clip`);
          return res.status(409).json({ upload: true, why: got.why });
        }
        ct = 'audio/mp4';
        timing.audio_via = 'live';
        const ended = liveStreams.get(String(req.query.live || ''));
        if (ended && ended.hubEnd) timing.hub_end = ended.hubEnd;
        liveHeld = got.heldS;
      } else {
        await pipeline(req, fs.createWriteStream(tmp));
        timing.audio_via = 'upload';
      }
      timing.audio_in_ms = since(t0);
      const { size } = await fs.promises.stat(tmp);
      if (!size) return res.status(400).json({ error: 'no audio' });
      inHand = true;
      // A CLIP THAT HOLDS A FRACTION OF WHAT WAS RECORDED IS STILL A COMMAND. The phone's capture can drop
      // most of its frames while still producing a valid file: 36.7s of talking came up as 4.2s of chopped
      // fragments, one frame kept in about nine. Only the device knows how long it recorded, so the check
      // needs its `dur`; a clip that keeps well under half of it is damaged (a sound one keeps over 99%).
      // Damaged is REPORTED, never refused: whatever words survived are transcribed and acted on, the clip
      // is kept, and the answer carries `capture: 'damaged'` so the page replaces its microphone
      // (captureDamaged() in voiceagent.js). A recorded command is never answered with "try again".
      // A streamed recording's length is counted from its frames, instantly; an uploaded MP4 from its
      // boxes, also instantly. Anything else is measured by ffmpeg (clipSeconds), and the
      // answer waits for it.
      const tProbe = Date.now();
      const probe = dur < CAPTURE_CHECK_MIN_S ? Promise.resolve(null)
        : fromLive && liveHeld != null ? Promise.resolve(liveHeld) : clipSeconds(tmp);
      probe.then((s) => { if (s != null) timing.probe_ms = since(tProbe); });
      let damaged = null;   // { held_s, dur } when the clip holds under CAPTURE_MIN_KEPT of its recorded time
      // true when the answer has been sent: a streamed recording that arrived short is asked for as a clip.
      const judge = (heldS) => {
        if (heldS == null) return false;
        if (fromLive && heldS < dur - LIVE_SHORT_S) {
          console.log(`[voice-command] live audio holds ${heldS.toFixed(2)}s of ${dur.toFixed(1)}s; asking for the clip`);
          inHand = false;
          res.status(409).json({ upload: true, why: 'short', held_s: +heldS.toFixed(2), dur });
          return true;
        }
        // A watch command paused by an interruption (docs/WATCH.md § The always-on listener) reports its
        // wall-clock length, pause included, while its clip holds only the time it recorded: the pause its
        // stream timed comes off before the clip is judged.
        const live = liveStreams.get(String(req.query.live || ''));
        const pausedS = live ? live.pausedS() : 0;
        if (heldS < (dur - pausedS) * CAPTURE_MIN_KEPT) {
          damaged = { held_s: +heldS.toFixed(2), dur, ...(pausedS >= 1 ? { paused_s: +pausedS.toFixed(1) } : {}) };
        }
        return false;
      };
      if (fromLive && judge(await probe)) return;
      release = await claimMsgId(dry ? '' : msgId);
      if (!release) return answerDuplicate();
      // THE LAST TRANSCRIBER IS THE MAC. When Groq and OpenAI both fail, a command is not lost while the Mac
      // worker is up: the clip is kept and the row is queued 'untranscribed', which the Mac's worker takes,
      // runs through its local Whisper and turns 'pending' (voice-pipeline worker.py `transcribe_local`).
      // A LOCKED watch recording (?flow=locked) is long and full of pauses, so it goes to whisper-large-v3
      // rather than turbo: turbo dropped the first 10s of a 27s locked command on every retry, while large
      // got all of it. ?model=large asks for the same on any clip. Its long pauses are shortened first
      // (shortenPauses), from the stretches the watch's speech classifier marked as `quiet=a-b,…`.
      const locked = String(req.query.flow || '') === 'locked';
      const whisperModel = locked || String(req.query.model || '') === 'large' ? 'whisper-large-v3' : undefined;
      const quiet = String(req.query.quiet || '').split(',').map((r) => r.split('-').map(Number)).filter((r) => r.length === 2);
      // A SECOND OPINION FROM THE OTHER WHISPER, run alongside the first. The two models mishear
      // different words — large-v3 wrote "it's called pair putt" where turbo heard "haircut", and turbo
      // wrote "schedule it to view" where large heard "a to-do" — so neither is the better transcriber,
      // and a word one gets wrong the other usually gets right. When they disagree the worker hands the
      // model both (voice_requests.alt_transcript). Parallel, and Groq answers a command in well under a
      // second either way, so it adds no wait. A dry run's words are typed into a session, which gets
      // only the primary reading.
      const altModel = whisperModel ? 'whisper-large-v3-turbo' : 'whisper-large-v3';
      let transcript = '', segments = 0, untranscribed = false, alt = null, unreadable = false;
      try {
        short = locked ? await shortenPauses(tmp, quiet).catch((e) => { console.warn(`[voice-command] pause shortening failed: ${e.message}`); return null; }) : null;
        if (short) console.log(`[voice-command] locked clip: ${short.gaps} pause(s) shortened, ${short.cut.toFixed(1)}s cut`);
        const [file, type] = short ? [short.file, 'audio/wav'] : [tmp, ct];
        const tStt = Date.now();
        const second = dry ? null : transcribe(file, type, GROQ_API_KEY, { model: altModel })
          .then((r) => { timing.stt_alt_ms = since(tStt); return r; })
          .catch((e) => { console.warn(`[voice-command] second transcriber failed: ${e.message || e}`); return null; });
        ({ transcript, segments } = await transcribe(file, type, GROQ_API_KEY, { model: whisperModel }));
        timing.stt_ms = since(tStt);
        // Its answer comes with the first's (1.3 s behind at the very worst of 164 commands), so past ALT_WAIT_MS
        // it is stuck, and a command that has its words does not wait out its 30 s timeout.
        let other = second && await (transcript ? within(second, ALT_WAIT_MS, () =>
          console.warn(`[voice-command] second transcriber still silent ${ALT_WAIT_MS / 1000}s after the first; the command goes without it`)) : second);
        timing.stt_both_ms = since(tStt);
        // NO WORDS FROM THE FIRST MODEL IS NOT YET NO WORDS. Turbo can return nothing for a clip full of
        // speech, once, and the same clip sent again comes back whole: a 19.7s dictation at -19 dB was lost
        // that way. A pressed recording that comes back empty is heard by the other model before it is
        // called unheard (a dictation runs no second opinion, so it gets one here). It is counted, since
        // the save hides a transcriber failing.
        if (!transcript && !GATED_SOURCES.has(source)) {
          other = other || await transcribe(file, type, GROQ_API_KEY, { model: altModel })
            .catch((e) => { console.warn(`[voice-command] second transcriber failed: ${e.message || e}`); return null; });
          if (other && other.transcript) {
            console.warn(`[voice-command] first transcriber heard no words in a ${source}${dry ? ' (dictation)' : ''} clip; ${altModel} heard ${JSON.stringify(other.transcript.slice(0, 80))}`);
            ({ transcript } = other);
            other = null;
          }
        }
        const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (other && other.transcript && words(other.transcript) !== words(transcript)) {
          alt = other.transcript;
          console.log(`[voice-command] transcribers disagree: ${JSON.stringify(transcript.slice(0, 120))} vs ${altModel} ${JSON.stringify(alt.slice(0, 120))}`);
        }
      } catch (e) {
        // A clip every provider refuses as a bad file goes down the no-words path below: the Mac's
        // Whisper cannot read it either, and queueing it only turns one mis-tap into two failures.
        if (e.refused) unreadable = true;
        else if (!e.allFailed || dry || !(await macWorkerUp())) throw e;
        else {
          untranscribed = true;
          console.error('[voice-command] every transcription provider failed; queued for the Mac\'s local Whisper');
        }
      }
      if (!fromLive) judge(await probe);
      // Bytes per second of speech is what decides whether a clip fits Groq's cap, and it is set by the
      // recording device, not by us — so every clip reports it.
      console.log(`[voice-command] ${size} bytes ${ct} via ${timing.audio_via}` +
        (dur > 0 ? ` ${dur.toFixed(1)}s ${Math.round(size * 8 / dur / 1000)} kbps` : '') +
        (segments ? ` re-encoded into ${segments} segment(s)` : '') +
        ` audio ${timing.audio_in_ms}ms stt ${timing.stt_ms}ms alt ${timing.stt_alt_ms ?? '-'}ms`);
      // THE WORDS SAID BEFORE AN INTERRUPTION. The phone pauses a command when a timer, Siri or a call
      // takes the microphone, and the parts recorded before it cannot be joined to this one as audio, so
      // they arrive already transcribed, as this clip's prefix (makeRecorder / deliverVoice in
      // voiceagent.js). The command is one command: prefix, then whatever this clip holds.
      // A RECORDING THE PHONE STOPPED ITSELF (makeRecorder broke(): the hub stopped acknowledging its
      // stream, or the capture was dropping audio). He did not end it, so it may be only the start of what
      // he said; the worker frames it that way (prompts.py cut_off_directive, verdict 'stopped').
      const cutHdr = /^(stream|damaged):([\d.]+)$/.exec(String(req.headers['x-voice-cut-off'] || ''));
      if (cutHdr) timing.cut_off = { verdict: 'stopped', why: cutHdr[1], held_s: +cutHdr[2] };
      let prefix = '';
      try { prefix = decodeURIComponent(String(req.headers['x-voice-prefix'] || '')).trim().slice(0, 8000); } catch (e) {
        console.error(`[voice] ${source} command: the words said before its interruption are lost, their header did not decode:`, e);
      }
      // An untranscribed clip's row carries them as its transcript, and the Mac's Whisper adds the clip's
      // own words after them (voice-pipeline transcribe_local).
      if (prefix) {
        transcript = transcript ? `${prefix} ${transcript}` : prefix;
        if (alt) alt = `${prefix} ${alt}`;
      }
      const pressed = !GATED_SOURCES.has(source);
      if (damaged) {
        console.error(`[voice-command] DAMAGED capture from ${source}${dry ? ' (dictation)' : ''}: ${size} bytes ${ct} holds `
          + `${damaged.held_s}s of ${damaged.dur}s recorded${damaged.paused_s ? ` (${damaged.paused_s}s of it paused)` : ''}; acting on what survived: ${JSON.stringify(transcript.slice(0, 200))}`);
      }
      // A PRESSED recording that came back with no words is a failure, not an answer: the user spoke and
      // nothing was heard. Its clip is kept so the words can be recovered, and it is reported.
      if (!transcript && !untranscribed) {
        // UNREADABLE: the recorder wrote no audio. Under 2s it is a start tapped and stopped before the
        // watch's chirp finished (`record-stop chirped:false peak:0`), where nothing could be said, so it
        // is counted; a longer one is a recording that lost its audio, which is an error.
        if (unreadable) {
          const line = `[voice-command] UNREADABLE CLIP: a ${dur > 0 ? dur.toFixed(1) + 's ' : ''}recording from ${source}`
            + `${dry ? ' (dictation)' : ''} was refused by every transcriber (${size} bytes ${ct}); no audio in it`;
          if (pressed && dur >= 2) console.error(line); else console.warn(line);
        } else if (pressed && size > 2048) {
          const kept = await keepUnheard(id, tmp, ct);
          console.error(`[voice-command] a ${dur > 0 ? dur.toFixed(1) + 's ' : ''}recording from ${source}${dry ? ' (dictation)' : ''} `
            + `came back with no words (${size} bytes ${ct}${damaged ? `, holds ${damaged.held_s}s` : ''}); clip kept at ${kept || 'nowhere — upload failed'}`);
        } else if (pressed) {
          console.warn(`[voice-command] a recording from ${source}${dry ? ' (dictation)' : ''} held too little to transcribe (${size} bytes ${ct}, ${dur > 0 ? dur.toFixed(1) : '?'}s)`);
        }
        return res.json({ transcript: '', enqueued: false, ...(damaged ? { capture: 'damaged', ...damaged } : {}) });
      }
      // A dictation writes no row to be judged from, so its hub time is fed here (one over a minute per
      // minute of audio, lib/latency.js hubStages).
      if (dry) for (const [k, v] of hubStages(timing.audio_via, since(t0), dur, source, timing.audio_in_ms)) latency.sample(k, v);
      if (dry) {
        // `session`: a follow-up for that session, which the hub hands over itself (routes/sessions.js
        // deliverDictation). `delivering` tells the watch so; its own post with this id joins the delivery.
        const session = msgId ? String(req.query.session || '').slice(0, 64) : '';
        if (session) deliverDictation(session, { text: transcript.trim(), msgId, spoken: String(req.query.speak || '') === '1' });
        res.json({ transcript, enqueued: false, ...(session ? { delivering: true } : {}), ...(damaged ? { capture: 'damaged', ...damaged } : {}) });
        await keepDictation(id, { source, msgId, transcript, file: tmp, ct, size, dur });   // before the finally deletes the temp file
        return;
      }
      // Instructions recorded for a rewind grab: the command the model sees is the grab plus the user's words.
      const rewindId = REWIND_ID.test(String(req.query.rewind || '')) ? String(req.query.rewind) : null;
      if (rewindId && !untranscribed) transcript = await withRewind(rewindId, transcript);
      const client_now = CLIENT_NOW_RE.test(String(req.query.client_now || '')) ? String(req.query.client_now) : null;
      const location = parseLocation(req.query);
      // THE CAPTURE WINDOW IS WHAT MAKES A LISTENER A PEER. The worker collapses two mics that heard the
      // same utterance by overlapping [capture_start, capture_end] (_duplicate_of_recent), which is how
      // the Mac and the ESP listen at the same time without running every command twice. Web clips
      // carried neither, so a third always-on device could not take part: its row fell back to
      // arrival-time proximity, and a clip that uploads after it is recorded arrives too late for that
      // to mean anything. Any caller that knows when its utterance began and ended sends both and joins
      // the same collapse — see docs/LISTENERS.md.
      const isoAt = (v) => { const t = Date.parse(String(v || '')); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
      const capture_start = isoAt(req.query.capture_start);
      const capture_end = isoAt(req.query.capture_end);
      // An always-on device's clip has to sound like the user before it becomes a command.
      const tVerify = Date.now();
      const him = await soundsLikeHim(id, tmp, source);
      if (GATED_SOURCES.has(source)) timing.verify_ms = since(tVerify);
      console.log(`[voice-command] ${source} voice ${him.ok ? 'accepted' : 'REFUSED'}` +
        (him.sim != null ? ` sim=${him.sim.toFixed(2)}${him.bar ? ` bar=${him.bar}` : ''}` : '') +
        (him.why ? ` (${him.why})` : ''));
      if (!him.ok) return res.json({ transcript, enqueued: false, notHim: true });
      const about = aboutId(req.query.about);
      await enqueue({ id, transcript, source, focus: 'hub', ...(rewindId ? { rewind_id: rewindId } : {}),
        ...(about ? { about_id: about } : {}),
        // `route=fast`: the watch's Hub Fast complication. The worker runs it in fast mode on the
        // Console key (voice-pipeline docs/ROUTING.md § The fast route); anything else is the standard route.
        ...(String(req.query.route || '') === 'fast' ? { route: 'fast' } : {}),
        // `speak=1`: sent through a speaker button (the phone's navbar, the watch's Hub Speak complication).
        // The device reads this command's replies aloud itself; the flag is the record (§ Spoken commands).
        ...(String(req.query.speak || '') === '1' ? { speak: true } : {}),
        ...(alt ? { alt_transcript: alt } : {}),
        ...(untranscribed ? { status: 'untranscribed' } : {}),
        always_on: GATED_SOURCES.has(source),
        timing: { ...timing, hub_enqueued: new Date().toISOString(), hub_ms: since(t0), bytes: size, ...(dur > 0 ? { clip_s: Math.round(dur * 10) / 10 } : {}) },
        ...(capture_start ? { capture_start } : {}), ...(capture_end ? { capture_end } : {}),
        ...(client_now ? { client_now } : {}), ...(location ? { location } : {}) });
      markSeen(msgId, id);
      if (LIVE_ID.test(liveRef)) brokenStreams.handled(liveRef);
      release();   // a resend is answered from here on, not after the clip below is stored
      // The words, straight onto every screen rather than after the row's realtime echo (which says the same).
      heardEnd(id, { id, text: untranscribed ? '' : transcript, status: untranscribed ? 'transcribing' : 'pending', created_at: new Date(t0).toISOString() });
      if (untranscribed) {
        // The Mac needs the clip before it can do anything, so it is kept BEFORE the answer here, and the
        // row only becomes claimable for it once `audio` is on it.
        await keepClip(id, tmp, ct, size, dur);
        return res.json({ transcript, enqueued: true, id, untranscribed: true });
      }
      res.json({ transcript, enqueued: true, id, ...(damaged ? { capture: 'damaged', ...damaged } : {}) });
      await keepClip(id, tmp, ct, size, dur);   // before the finally below deletes the temp file
    } catch (e) {
      res.status(e.status || 500).json({ error: String(e.message || e) });
    } finally {
      // Every way out that enqueued nothing (no words, not him, a damaged or missing clip, a failure)
      // takes the placeholder down. An untranscribed row keeps it: the row is still `transcribing` until
      // the Mac's Whisper writes its words, and its update reaches every screen as a `request` frame.
      if (id) heardEnd(id, null);
      if (release) release();
      if (LIVE_ID.test(liveRef)) { if (inHand) brokenStreams.handled(liveRef); else brokenStreams.unsent(liveRef); }
      fs.promises.unlink(tmp).catch(() => {});
      if (short) fs.promises.unlink(short.file).catch(() => {});
    }
  });

  // Photo attachments: the chat composer uploads each image here (raw body, one per request); it lands
  // in the private voice-attachments bucket and the returned flat object name (uuid.ext) rides the
  // voice_request, so whichever worker claims it (Mac/Pi) pulls the bytes down for the model to view.
  // The daily sweep below reaps objects after 7 days — photos exist to make ONE log entry, not to keep.
  const ATT_BUCKET = 'voice-attachments';
  const ATT_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
  // iOS cameras hand back HEIC/HEIF, which neither browsers (the chat thumbnails) nor Claude's vision API
  // can read. The client normally shrinks to JPEG in-canvas, but a fallback upload (when that canvas can't
  // decode the capture) can still arrive as HEIC — convert it to JPEG here so the pipeline never breaks on format.
  const ATT_HEIC = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);
  const attName = (p) => /^[\w.\-]+$/.test(p);   // flat bucket — reject anything path-like
  // Phones report unreliable (sometimes empty) content-types — especially on the shrink-failed fallback
  // that uploads the raw camera file — so identify the real format from the file's own magic bytes and
  // ignore the header. HEIC/HEIF is then converted to JPEG (browsers + the vision API can't read it).
  function sniffImageType(b) {
    if (!b || b.length < 12) return null;
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {   // ISO-BMFF 'ftyp' box → HEIC/HEIF family
      const brand = b.toString('latin1', 8, 12);
      if (['heic', 'heix', 'hevc', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'heif'].includes(brand)) return 'image/heic';
    }
    return null;
  }
  gated.post('/api/attach', express.raw({ type: () => true, limit: '30mb' }), async (req, res) => {
    try {
      if (!req.body || !req.body.length) return res.status(400).json({ error: 'empty upload' });
      let body = req.body;
      let ct = sniffImageType(body) || String(req.headers['content-type'] || '').split(';')[0].trim();
      if (ATT_HEIC.has(ct)) {
        try {
          body = Buffer.from(await heicConvert({ buffer: req.body, format: 'JPEG', quality: 0.85 }));
          ct = 'image/jpeg';
        } catch (e) { return res.status(415).json({ error: 'could not read HEIC image' }); }
      }
      const ext = ATT_TYPES[ct];
      if (!ext) return res.status(415).json({ error: `unsupported image type (${ct || 'unknown'}, ${body.length}b)` });
      const name = `${crypto.randomUUID()}.${ext}`;
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${ATT_BUCKET}/${name}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': ct },
        body,
      });
      if (!r.ok) return res.status(502).json({ error: `storage upload failed (${r.status})` });
      res.json({ path: name });
    } catch (e) { fail(res, e); }
  });

  // Gesture captures from the watch's gesture page (apps/Watch/GestureLab.swift): raw motion around one
  // gesture, labelled, for designing gestures of our own. One JSON object per capture in the private
  // gesture-captures bucket, under its day. Kept indefinitely: the recordings are the training set.
  const GESTURE_BUCKET = 'gesture-captures';
  const gestureName = (p) => /^\d{4}-\d{2}-\d{2}\/[\w.\-]+\.json$/.test(p);
  gated.post('/api/gestures', express.json({ limit: '8mb' }), async (req, res) => {
    try {
      const b = req.body || {};
      if (!Array.isArray(b.samples) || !b.samples.length) return res.status(400).json({ error: 'no samples' });
      const label = String(b.label || 'none').replace(/[^\w\-]/g, '').slice(0, 24) || 'none';
      const at = new Date(b.started_at || Date.now());
      const name = `${localDate(at)}/${at.toISOString().replace(/[:.]/g, '-')}-${label}.json`;
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${GESTURE_BUCKET}/${name}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...b, label, received_at: new Date().toISOString() }),
      });
      if (!r.ok) {
        console.error('[gestures] storage upload failed', r.status, await r.text().catch(() => ''));
        return logged(res).status(502).json({ error: `storage upload failed (${r.status})` });
      }
      res.json({ path: name });
    } catch (e) {
      console.error('[gestures] upload', e);
      fail(logged(res), e);
    }
  });
  // Newest first. `?day=YYYY-MM-DD` lists that day; without it, today and the six days before.
  gated.get('/api/gestures', async (req, res) => {
    try {
      const days = req.query.day ? [String(req.query.day)]
        : Array.from({ length: 7 }, (_, i) => localDate(new Date(Date.now() - i * 86400000)));
      const out = [];
      for (const day of days) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'bad day' });
        const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${GESTURE_BUCKET}`, {
          method: 'POST',
          headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prefix: day, limit: 1000, sortBy: { column: 'name', order: 'desc' } }),
        });
        if (!r.ok) throw new Error(`storage list failed (${r.status})`);
        for (const o of await r.json()) if (o.id) out.push({ path: `${day}/${o.name}`, bytes: o.metadata?.size ?? null });
      }
      res.json({ captures: out });
    } catch (e) {
      console.error('[gestures] list', e);
      fail(logged(res), e);
    }
  });
  gated.get(/^\/api\/gestures\/(.+)$/, async (req, res) => {
    const name = req.params[0];
    if (!gestureName(name)) return res.status(400).json({ error: 'bad path' });
    try {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${GESTURE_BUCKET}/${name}`, {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
      });
      if (!r.ok) return res.status(r.status === 400 || r.status === 404 ? 404 : 502).json({ error: `storage read failed (${r.status})` });
      res.type('application/json').send(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      console.error('[gestures] read', e);
      fail(logged(res), e);
    }
  });

  // Client error sink: the phone POSTs a failed quick-photo's real reason here (step, file type/size,
  // server error) so a failure that's otherwise invisible in the phone's console lands in the app log.

  // Which lines are KEPT in client_log for 14 days, and as what row, is lib/clientkeep.js.
  // A client may send one line, or a batch as `{ lines: [...] }`: the watch keeps its lines until they
  // are acknowledged and sends what piled up while it was offline all at once. A kept batch is answered
  // only once it is stored, so a failed write leaves the lines on the watch to be sent again.
  const WATCH_TIMING_EVENTS = { sent: 'watch_sent', answered: 'watch_answered', shown: 'watch_shown' };
  // A device logging far more than it ever does is reported and its excess dropped (lib/clientflood.js).
  const admitClientLine = createFloodGuard({ report: (message, src, context) =>
    ops.report(message, { machine: 'client', service: src, context }) });
  // A batch stored once and sent again because its answer was lost loses the lines already stored
  // (lib/clientresend.js), so a failure in it is not reported twice.
  const resent = createResendGuard();
  const webStack = createWebStack();   // a page's minified frames, read back to the source

  gated.post('/api/clientlog', express.json({ limit: '2mb' }), async (req, res) => {
    const b = req.body || {};
    // The watch's battery rides its batches (lib/watchbattery.js); a failed store never fails the log.
    if (b.battery && watchBattery) watchBattery.ingest(b.battery);
    const batch = Array.isArray(b.lines) ? b.lines.filter((l) => l && typeof l === 'object') : null;
    const taken = batch ? await resent.take(batch) : { kept: [b], dropped: 0, settle() {} };
    let stored = false;
    try {
      const { kept: lines, dropped } = taken;
      // The device resent lines because the hub's answer for them never reached it: counted, not raised.
      if (dropped) {
        const src = batch[0].src || 'client';
        ops.occurrence(`${src} log batch came again after it was stored; the repeated lines were dropped`,
          { machine: 'client', service: src, context: { dropped, of: batch.length } });
      }
      const keep = [];
      for (const l of lines) {
        if (!admitClientLine(l)) continue;
        const { diagnostic, stack, ...said } = l;
        try { console.log('[clientlog]', JSON.stringify(said).slice(0, 900)); } catch (_) {}
        if (l.ev === 'alarmclock' || l.ev === 'tvring') noteRinger(l, req);
        // A client's own error, sent by the page's global handler (public/shared.js) or by an app, is
        // reported as that client's, not the hub's. The watch's, the phone's and the TV's are decided by lib/clientfail.js.
        if (l.ev === 'error' && !CLIENT_FAIL_SOURCES.has(l.src)) {
          ops.report(String(l.msg || 'client error'), { machine: 'client', service: `${l.src || 'unknown'}${l.page ? `:${l.page}` : ''}`,
            stack: l.stack ? webStack.resolve(l.stack, l.build) : undefined,
            context: { ua: req.headers['user-agent'], at: l.t, build: l.build, ...(l.detail ? { doing: String(l.detail).slice(0, 3000) } : {}) } });
        }
        // A page's counted failure (public/shared.js reportPageOccurrence): kept and counted, raised only past its watch.
        if (l.ev === 'occurrence' && l.src === 'web') {
          ops.occurrence(String(l.msg || 'client occurrence'), { machine: 'client', service: `web${l.page ? `:${l.page}` : ''}` });
        }
        // Every failure the watch, the phone or the TV app logged (lib/clientfail.js): it arrives only once the device
        // can reach the hub again, stamped with its own time.
        const clientFail = clientFailure(l);
        if (clientFail) (clientFail.occurrence ? ops.occurrence : ops.report)(clientFail.message,
          { machine: 'client', service: clientFail.service, context: clientFail.context, stack: clientFail.stack, diagnostic: clientFail.diagnostic, trusted: clientFail.trusted });
        // The phone's voice outbox: an upload that failed, or one that went through only on a later attempt
        // (voice-send-late, which carries the first failure — the failure's own beacon is often lost,
        // because a page suspended mid-upload cannot send one). A network failure with the clip kept, and
        // the late send that delivers it, are the outbox doing its job (iOS suspends a page mid-upload), so
        // they are counted; a refusal, or a clip that could not be kept, is an error.
        if (l.src === 'phone' && (l.ev === 'voice-send-fail' || l.ev === 'voice-send-late')) {
          const what = l.dry ? 'dictation' : 'command';
          const healed = l.ev === 'voice-send-late' || (l.kept && !l.refused);
          (healed ? ops.occurrence : ops.report)(l.ev === 'voice-send-late'
            ? `phone ${what} sent ${l.waited_s}s late after ${l.attempts} failed upload(s): ${String(l.err || '').slice(0, 160)}`
            : `phone ${what} upload failed${l.kept ? ', kept to resend' : ''}: ${String(l.err || '').slice(0, 160)}`,
            { machine: 'client', service: 'phone', context: { at: l.t, dur: l.dur, bytes: l.bytes,
              look: 'client_log where src=phone around that time (docs/HUB-INTERNALS.md § voice outbox)' } });
        }
        // A pressed recording whose stream to the hub went unacknowledged (a deploy, a dropped connection).
        // The recording carries on and loses nothing, so it is counted, not raised (lib/streamstall.js).
        if (l.ev === 'voice-stream-stall') ops.occurrence(stallMessage(l, BOOT_MS));
        // A dictation whose recorder was gone before it was delivered (public/voiceagent.js strandedOwner).
        if (l.src === 'phone' && l.ev === 'voice-dictation-stranded') {
          ops.report(l.delivered
            ? `phone dictation for ${l.session} was stranded by a reload and delivered late`
            : `phone dictation stranded by a reload with no session to deliver it to: ${String(l.words || '').slice(0, 300)}`,
            { machine: 'client', service: 'phone', context: { recorded: l.recorded, dur: l.dur, session: l.session,
              look: "client_log where ev='voice-dictation-stranded' has the whole transcript" } });
        }
        const row = keepRow(l);
        if (row) keep.push(row);
      }
      // The watch's own stamps for a command (it has the id, the answer arrived, the answer is on screen)
      // go onto that request's timing, next to the hub's and the worker's.
      for (const k of keep) {
        const key = WATCH_TIMING_EVENTS[k.ev];
        const rid = k.data && k.data.id;
        if (k.src !== 'watch' || !key || !/^[0-9a-f-]{36}$/i.test(String(rid || ''))) continue;
        sbWrite('rpc/voice_timing', 'POST', { p_id: rid, p_timing: { [key]: k.at, ...(k.data.ms != null ? { [`${key}_ms`]: k.data.ms } : {}) } })
          .catch((e) => console.error(`[clientlog] timing for ${rid} not kept: ${e.message || e}`));
      }
      if (keep.length) {
        try { await sbWrite('client_log', 'POST', keep); }
        catch (e) {
          // A batch stays on the watch and comes again, so its failure is an occurrence; a single line
          // (the phone, a page's beacon) is sent once and is lost.
          (Array.isArray(b.lines) ? console.warn : console.error)('[clientlog] not kept:', e.message || e);
          return logged(res).status(502).end();
        }
        checkRecordings(keep).catch((e) => console.error('[clientlog] recording check failed:', e.message || e));
      }
      stored = true;
      res.status(204).end();
    } finally { taken.settle(stored); }
  });

  // A watch recording that never ended (lib/outcomes.js) is found at the NEXT record-start, the first
  // moment the device says anything after it, and reported as an error so the ops responder investigates.
  // Only a vanished start whose successor is in this batch is reported, so each is reported once.
  async function checkRecordings(rows) {
    const starts = rows.filter((r) => r.src === 'watch' && r.ev === 'record-start').map((r) => r.at).sort();
    if (!starts.length) return;
    const from = new Date(Date.parse(starts[0]) - 6 * 3600e3).toISOString();
    const to = rows.reduce((m, r) => (r.at > m ? r.at : m), starts[0]);
    const events = await sb(`client_log?src=eq.watch&ev=in.(${[...RECORD_EVENTS, 'live-open'].join(',')})`
      + `&at=gte.${encodeURIComponent(from)}&at=lte.${encodeURIComponent(to)}&select=ev,at,data&order=at.asc,id.asc`);
    const mine = new Set(starts.map((t) => Date.parse(t)));
    for (const v of vanishedRecordings(events)) {
      if (!mine.has(Date.parse(v.next))) continue;
      // A recording whose stream broke is the stream's to handle while its grace runs (brokenStream).
      const live = events.find((e) => e.ev === 'live-open' && e.at >= v.at && e.at < v.next && e.data && brokenStreams.pending(e.data.id));
      if (live) { console.log(`[clientlog] recording started ${v.at} is waiting on its broken stream ${live.data.id}`); continue; }
      const start = events.find((e) => e.ev === 'record-start' && e.at === v.at);
      ops.report(`watch recording started at ${v.at} never ended: no record-stop, record-cancel or mic-failed before the next record-start at ${v.next}; the clip was not sent`,
        { machine: 'client', service: 'watch', context: { started: v.at, next: v.next, start: start && start.data,
          look: 'client_log where src=watch between those two times (docs/WATCH.md § The wrist can drop mid-recording)' } });
    }
  }

  // ---- THE PHONE'S RECORDINGS, STREAMED IN ACKNOWLEDGED CHUNKS (lib/chunkstream.js) -------------------
  // Every pressed recording on the phone posts its audio here about once a second while it records, and
  // the answer to each post is its acknowledgement. The recorder stops the recording the moment chunks
  // stop being acknowledged or an answer says the capture is damaged, so the user is never left talking
  // into a failure (docs/VOICE-ON-THE-PHONE.md § Every pressed recording streams to the hub).
  //
  // The finished clip still goes up whole through the page's outbox, naming its stream (`streams=` on
  // /api/voice-command), which marks the stream used. A stream that goes silent without that — the app
  // killed, the page reloaded, the phone dropping off the network for good — is LOST after
  // SILENT_LOST_MS (PAUSED_LOST_MS while it said it was paused): its audio is kept, transcribed, acted
  // on as the command when it was one, and reported. That timer is a liveness check — a device that dies
  // sends nothing, so only silence can say so.
  const chunkStreams = new Map();
  const CHUNK_KEEP_MS = 10 * 60 * 1000;
  const CHUNK_TYPES = new Set(['webm', 'aac', 'wav']);
  const CHUNK_STATES = new Set(['rec', 'paused', 'end', 'cancel']);

  gated.post('/api/voice-chunk', express.raw({ type: () => true, limit: '4mb' }), async (req, res) => {
    const id = String(req.query.id || '');
    const seq = parseInt(req.query.seq, 10);
    const type = String(req.query.type || '');
    const state = CHUNK_STATES.has(String(req.query.state)) ? String(req.query.state) : 'rec';
    if (!LIVE_ID.test(id) || !Number.isInteger(seq) || seq < 0 || !CHUNK_TYPES.has(type)) {
      return res.status(400).json({ error: 'id, seq and type required' });
    }
    if (seq !== 0 && !chunkStreams.has(id)) await streamsBack;
    let e = chunkStreams.get(id);
    if (!e) {
      if (seq !== 0) return res.status(410).json({ error: 'unknown stream' });   // a crash took it
      const srcRaw = String(req.query.source || '').toLowerCase();
      e = { id, type, source: /^[a-z0-9][a-z0-9-]{0,23}$/.test(srcRaw) ? srcRaw : 'web',
        dry: String(req.query.dry || '') === '1', parts: [], bytes: 0, next: 0, secs: 0, held: 0, meter: chunked.lengthMeter(type),
        state: 'rec', timer: null, consumed: false, recovered: null, recovering: null, damaged: false, capped: false, startedAt: Date.now() };
      chunkStreams.set(id, e);
    }
    if (e.type !== type) return res.status(400).json({ error: 'type changed' });
    const step = chunked.sequence(e.next, seq);
    if (step === 'gap') return res.status(409).json({ error: 'gap', next: e.next });
    if (step === 'take') {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (body.length && e.bytes + body.length <= LIVE_MAX_BYTES) { e.parts.push(body); e.bytes += body.length; e.held = e.meter.add(body) ?? e.held; }
      else if (body.length && !e.capped) {
        e.capped = true;
        console.log(`[voice-chunk] ${id} passed the ${LIVE_MAX_BYTES >> 20} MiB stream cap at ${e.held.toFixed(1)}s held; `
          + 'later chunks are acknowledged but not kept, and the clip upload carries the whole recording');
      }
      e.next = seq + 1;
      const secs = parseFloat(req.query.secs);
      if (Number.isFinite(secs) && secs > e.secs) e.secs = secs;
      // rec and paused move anywhere; an ended stream can still be cancelled (thrown away before its clip
      // went up); cancelled is final.
      if (e.state === 'rec' || e.state === 'paused' || (e.state === 'end' && state === 'cancel')) e.state = state;
      if (!e.damaged && chunked.isDamaged(e.held, e.secs, e.capped)) {
        e.damaged = true;
        console.error(`[voice-chunk] ${id} DAMAGED while recording on ${e.source}: holds ${e.held.toFixed(2)}s of `
          + `${e.secs.toFixed(1)}s recorded (${e.type}); the recorder is told to stop`);
      }
      armChunkTimer(e);
    }
    res.json({ ok: true, next: e.next, held_s: +e.held.toFixed(2), secs: e.secs, damaged: e.damaged });
  });

  // The liveness timer: a recording that says nothing for long enough is lost. Once it has ended (or been
  // used, or cancelled) only its record is kept, for the upload that names it.
  function armChunkTimer(e) {
    clearTimeout(e.timer);
    const live = !e.consumed && e.state !== 'cancel';
    // An ENDED stream's clip is in the device's outbox, which retries until the hub takes it, so it is
    // given the paused stretch before its stream stands in for it.
    const wait = !live ? CHUNK_KEEP_MS : e.state === 'rec' ? chunked.SILENT_LOST_MS : chunked.PAUSED_LOST_MS;
    e.timer = setTimeout(() => {
      if (!live) { if (chunkStreams.get(e.id) === e) chunkStreams.delete(e.id); return; }
      e.recovering = recoverStream(e)
        .catch((err) => console.error(`[voice-chunk] ${e.id} could not be recovered: ${err.message || err}`))
        .finally(() => { e.recovering = null; e.consumed = true; armChunkTimer(e); });
    }, wait);
    e.timer.unref();
  }

  // Marks the named streams used by the upload that carries them, and answers the request id of one the
  // hub already acted on when this upload adds nothing to it.
  async function consumeStreams(ids, dur) {
    let used = null;
    for (const sid of ids) {
      const e = chunkStreams.get(sid);
      if (!e) continue;
      if (e.recovering) await e.recovering;
      if (e.recovered && !chunked.addsWords(dur, e.recoveredS)) used = e.recovered;
      e.consumed = true;
      armChunkTimer(e);
    }
    return used;
  }

  // A stream that went silent before its clip was uploaded: the audio that did arrive is the command.
  async function recoverStream(e) {
    const audio = Buffer.concat(e.parts);
    e.recoveredS = e.held;   // what this recovery uses; a recorder that comes back keeps adding to `held`
    const tag = `${e.held.toFixed(1)}s of a ${e.secs.toFixed(1)}s ${e.dry ? 'dictation' : 'command'} from ${e.source}`
      + (e.capped ? `, only the first ${LIVE_MAX_BYTES >> 20} MiB kept` : '');
    if (!audio.length) {
      console.error(`[voice-chunk] ${e.id} went silent mid-recording (${tag}, state ${e.state}) with no audio to recover`);
      return;
    }
    const base = path.join(os.tmpdir(), `chunk-${e.id}`);
    const ext = { aac: 'm4a', webm: 'webm', wav: 'wav' }[e.type];
    const file = `${base}.${ext}`;
    const ct = { aac: 'audio/mp4', webm: 'audio/webm', wav: 'audio/wav' }[e.type];
    let words = '', kept = null;
    try {
      if (e.type === 'aac') {
        await fs.promises.writeFile(`${base}.aac`, audio);
        await new Promise((resolve, reject) => execFile('ffmpeg', ['-v', 'error', '-y', '-f', 'aac', '-i', `${base}.aac`, '-c', 'copy', '-f', 'mp4', file],
          { timeout: 60 * 1000, killSignal: 'SIGKILL' }, (err) => (err ? reject(err) : resolve())));
      } else await fs.promises.writeFile(file, e.type === 'wav' ? chunked.sealWav(audio) : audio);
      const object = `lost/${e.id}.${ext}`;
      const put = await fetch(`${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/${object}`, {
        method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': ct },
        body: await fs.openAsBlob(file, { type: ct }) });
      if (put.ok) kept = `${CLIP_BUCKET}/${object}`;
      else console.error(`[voice-chunk] ${e.id} clip not kept: upload -> ${put.status}`);
      words = ((await transcribe(file, ct, GROQ_API_KEY)).transcript || '').trim();
      // A command is acted on: the hub enqueues what arrived exactly as an upload would have.
      if (words && !e.dry && !e.consumed) {
        const rid = crypto.randomUUID();
        await enqueue({ id: rid, transcript: words, source: e.source, focus: 'hub', always_on: false,
          timing: { audio_via: 'stream-recovered', hub_enqueued: new Date().toISOString(), bytes: audio.length,
            cut_off: { verdict: 'silent', held_s: +e.held.toFixed(1), of_s: +e.secs.toFixed(1) } } });
        e.recovered = rid;
        heardEnd(rid, { id: rid, text: words, status: 'pending', created_at: new Date().toISOString() });
        sbWrite(`voice_requests?id=eq.${rid}`, 'PATCH', { audio: { path: object, bytes: audio.length, type: ct, dur: +e.held.toFixed(1) } })
          .catch((err) => console.error(`[voice-chunk] ${rid} audio not linked: ${err.message || err}`));
      }
    } finally {
      for (const f of [`${base}.aac`, file]) fs.promises.unlink(f).catch(() => {});
    }
    console.error(`[voice-chunk] ${e.id} went silent mid-recording and was recovered from its stream (${tag}, state ${e.state}); `
      + `${e.recovered ? `enqueued as ${e.recovered}` : e.dry ? 'a dictation, so not enqueued' : 'nothing enqueued'}; `
      + `clip ${kept || 'not kept'}; heard: ${JSON.stringify(words.slice(0, 300))}`);
  }

  // ---- A RECORDING STREAMED WHILE IT RECORDS (lib/livestream.js) ------------------------------------------
  // The watch opens this for every command and follow-up the moment its microphone opens, and keeps it
  // open until the recording ends, saying how it ended (E or C) before closing it. A connection that
  // drops mid-audio without that is a recording that died with the app, found the moment it happens: it
  // is reported, and the audio up to that second is kept and transcribed, so what was said is not lost
  // with it. A finished command takes its audio from here (liveAudio) rather than from a second upload
  // of the clip, which goes up only when the stream did not arrive whole.
  const LIVE_ID = /^[0-9A-Fa-f-]{36}$/;
  const LIVE_MAX_BYTES = 16 << 20;
  // The verdicts that leave the hub holding a recording the watch may never send.
  const BROKEN = new Set(['lost', 'unmarked', 'stalled']);
  const openLive = new Map();   // stream id -> what it would leave behind if the hub stopped now
  const broken = new Map();     // stream id -> brokenStream's arguments, while its grace runs
  // Streams by id, so a command can take its audio from the stream instead of a second upload
  // (liveAudio). Each entry settles when its connection closes and is dropped two minutes after.
  const liveStreams = new Map();
  const LIVE_KEEP_MS = 2 * 60 * 1000;
  // How long a command waits for its stream to finish arriving. On a poor link the stream is still
  // delivering its backlog when the command lands; past this the clip is asked for instead. Well inside
  // the watch's own patience with the hub (Hub.hubPatience, 25s), so that upload still fits in it.
  const LIVE_WAIT_MS = 12 * 1000;
  // A stream that delivers nothing for this long, counted from the ask, is not draining: its network is gone
  // and only the socket has not noticed, so the clip is asked for now. One that is whole settles within
  // about 1.3s of the ask.
  const LIVE_QUIET_MS = 3000;
  // A live command's wait for its stream's audio above this is reported (normally ~100 ms).
  const LIVE_SLOW_MS = 2000;
  // A stream may begin a moment after the file (it opens once the microphone is live), so it is judged
  // whole when it is within this much of the recorded length.
  const LIVE_SHORT_S = 0.6;
  // How long a broken stream waits for the watch to send the recording itself before the hub acts on
  // what it holds (lib/livestream.js BrokenStreams). The tests shorten it.
  const brokenStreams = new BrokenStreams({ graceMs: Number(process.env.LIVE_RECOVER_GRACE_MS) || RECOVER_GRACE_MS });

  const quietStalledMs = Number(process.env.LIVE_QUIET_STALLED_MS) || QUIET_STALLED_MS;

  // ---- ENDING A COMMAND THE TV IS HOLDING OPEN (lib/liveend.js) ---------------------------------------------
  // Flows the user's silence ends; a locked recording is ended only by a press and is never checked.
  const END_FLOWS = new Set(['standard', 'silence', 'quick']);
  // The watch listens on /api/voice-live-end for the word to send, from the moment its stream opens.
  const endListeners = new Map();   // stream id -> Set of open responses
  // How long the watch has, once told, to end the recording (its E frame) before that is reported.
  const END_ACT_MS = 20 * 1000;

  // The audio so far as a playable file, for the transcriber.
  async function aacToM4a(audio, base) {
    await fs.promises.writeFile(`${base}.aac`, audio);
    await new Promise((resolve, reject) => execFile('ffmpeg', ['-v', 'error', '-y', '-f', 'aac', '-i', `${base}.aac`, '-c', 'copy',
      '-f', 'mp4', `${base}.m4a`], { timeout: 60 * 1000, killSignal: 'SIGKILL' }, (e) => (e ? reject(e) : resolve())));
  }
  const endDeps = {
    now: () => Date.now(),
    async words(audio) {
      const base = path.join(os.tmpdir(), `end-${crypto.randomUUID()}`);
      try {
        await aacToM4a(audio, base);
        return await wordTimes(`${base}.m4a`, 'audio/mp4', GROQ_API_KEY);
      } finally {
        for (const f of [`${base}.aac`, `${base}.m4a`]) fs.promises.unlink(f).catch(() => {});
      }
    },
    // Loudness in dB (full scale) over any span of the audio so far, from its 16 kHz samples.
    async levels(audio) {
      const pcm = await new Promise((resolve, reject) => {
        const p = execFile('ffmpeg', ['-v', 'error', '-f', 'aac', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
          { encoding: 'buffer', maxBuffer: 64 << 20, timeout: 60 * 1000, killSignal: 'SIGKILL' }, (e, out) => (e ? reject(e) : resolve(out)));
        p.stdin.end(audio);
      });
      const n = Math.floor(pcm.length / 2);
      return (t0, t1) => {
        const a = Math.max(0, Math.floor(t0 * 16000)), b = Math.min(n, Math.max(a + 160, Math.floor(t1 * 16000)));
        let sum = 0;
        for (let i = a; i < b; i++) { const v = pcm.readInt16LE(i * 2); sum += v * v; }
        const rms = b > a ? Math.sqrt(sum / (b - a)) : 0;
        return 20 * Math.log10(Math.max(rms, 1) / 32768);
      };
    },
    ask: (system, user) => fastModel.ask(system, user, { model: 'sonnet' }),
  };

  // A check decided the recording is over: every watch listening is told, and the decision is kept on the
  // stream so the command it becomes carries it (timing.hub_end). The watch then ends the recording as its
  // own silence would; a stream still open END_ACT_MS later means the word did not take effect.
  function liveEnded(id, entry, e) {
    entry.hubEnd = { why: e.why, at_s: e.atS, quiet_s: e.quietS, checks: e.checks };
    const listeners = endListeners.get(id);
    const frame = `event: end\ndata: ${JSON.stringify({ why: e.why, at_s: e.atS })}\n\n`;
    let told = 0;
    for (const res of listeners || []) { try { res.write(frame); told++; } catch { /* closed under us */ } }
    entry.hubEnd.told = told;
    if (!told) {
      console.warn(`[voice-live-end] ${id} ended by the hub (${e.why}) but no watch is listening: its build predates the end check`);
      return;
    }
    setTimeout(() => {
      if (!entry.settledAt) console.error(`[voice-live-end] ${id}: the watch was told to send at ${e.atS}s (${e.why}) and the recording was still open ${END_ACT_MS / 1000}s later; `
        + `last audio ${((Date.now() - entry.lastByteAt) / 1000).toFixed(1)}s ago, ${entry.heldS().toFixed(1)}s held`);
    }, END_ACT_MS).unref();
  }

  gated.get('/api/voice-live-end', (req, res) => {
    const id = String(req.query.id || '');
    if (!LIVE_ID.test(id)) return res.status(400).json({ error: 'id required' });
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write(': open\n\n');
    // The decision may already have been made, in the moment between the stream opening and this.
    const entry = liveStreams.get(id);
    if (entry && entry.hubEnd) res.write(`event: end\ndata: ${JSON.stringify({ why: entry.hubEnd.why, at_s: entry.hubEnd.at_s })}\n\n`);
    const set = endListeners.get(id) || new Set();
    set.add(res);
    endListeners.set(id, set);
    const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { /* closed */ } }, 25000);
    req.on('close', () => {
      clearInterval(ka);
      set.delete(res);
      if (!set.size && endListeners.get(id) === set) endListeners.delete(id);
    });
  });

  // The audio of a finished stream, written to `file` as m4a. { ok:false, why } when there is no such
  // stream on this machine, it did not end with E, or it is still open after
  // LIVE_QUIET_MS with nothing arriving, or LIVE_WAIT_MS in all.
  async function liveAudio(id, file, dur) {
    const s = LIVE_ID.test(id) ? liveStreams.get(id) : null;
    if (!s) return { ok: false, why: 'unknown' };
    const t = Date.now();
    let end = null;
    while (!end) {
      const left = Math.min(t + LIVE_WAIT_MS, Math.max(t, s.lastByteAt || 0) + LIVE_QUIET_MS) - Date.now();
      if (left <= 0) break;
      let timer;
      end = await Promise.race([s.ended, new Promise((r) => { timer = setTimeout(() => r(null), left); })]);
      clearTimeout(timer);
    }
    const endWaitMs = Date.now() - t;
    // When the stream settled against when this command asked for it: negative means it had already
    // settled before the command arrived, so any wait is not the stream's.
    const settledVsAsk = s.settledAt ? s.settledAt - t : null;
    if (!end) return { ok: false, why: 'still open' };
    if (end.verdict !== 'ended' || !end.audio.length) return { ok: false, why: end.verdict };
    const raw = `${file}.aac`;
    try {
      await fs.promises.writeFile(raw, end.audio);
      await new Promise((resolve, reject) => execFile('ffmpeg', ['-v', 'error', '-y', '-f', 'aac', '-i', raw, '-c', 'copy', '-f', 'mp4', file],
        { timeout: 60 * 1000, killSignal: 'SIGKILL' }, (e) => (e ? reject(e) : resolve())));
      return { ok: true, heldS: adtsSeconds(end.audio), endWaitMs, remuxMs: Date.now() - t - endWaitMs, settledVsAsk,
        lastByteVsAsk: s.lastByteAt ? s.lastByteAt - t : null };
    } catch (e) {
      console.error(`[voice-live] ${id} could not be made into a clip: ${e.message || e}`);
      return { ok: false, why: 'remux' };
    } finally {
      fs.promises.unlink(raw).catch(() => {});
    }
  }

  gated.post('/api/voice-live', (req, res) => {
    const id = String(req.query.id || '');
    if (!LIVE_ID.test(id)) { req.resume(); return res.status(400).json({ error: 'id required' }); }
    let settleEntry;
    const pauses = new PauseClock();
    const entry = { ended: new Promise((r) => { settleEntry = r; }), pausedS: () => pauses.seconds() };
    liveStreams.set(id, entry);
    const meta = { id, view: String(req.query.view || '').slice(0, 16), flow: String(req.query.flow || '').slice(0, 16) };
    const reader = new FrameReader();
    const audio = [];
    let bytes = 0, last = null, paused = false, lastByteAt = Date.now(), complete = false, settled = false;
    const startedAt = Date.now();
    // Whether the TV is holding this command open (lib/liveend.js): checked as its audio arrives.
    let heldS = 0, check = null, quietTimer = null;
    entry.heldS = () => heldS;
    if (END_FLOWS.has(meta.flow) && (meta.view === 'chat' || meta.view === 'session')) {
      settingsAll().then((all) => {
        const s = endSettingsFrom(all);
        if (!s.on || settled) return;
        check = new EndCheck({ id, settings: s, deps: endDeps, sample: (stage, ms) => latency.sample(stage, ms),
          onEnd: (e) => liveEnded(id, entry, e) });
      }).catch((e) => console.error(`[voice-live-end] ${id} settings unreadable, not checking: ${e.message || e}`));
    }
    req.on('data', (chunk) => {
      lastByteAt = Date.now();
      entry.lastByteAt = lastByteAt;
      if (settled) return;   // settled as stalled, and the watch is back: its clip is what counts now
      for (const f of reader.push(chunk)) {
        if (f.type === 'A') {
          if (bytes + f.data.length <= LIVE_MAX_BYTES) { audio.push(Buffer.from(f.data)); bytes += f.data.length; }
          heldS += adtsSeconds(f.data) || 0;
          if (check) check.heard(heldS, () => Buffer.concat(audio));
        } else if (f.type === 'L') {
          if (check) check.stop('locked');
        } else { last = f.type; paused = f.type === 'P' ? true : f.type === 'R' ? false : paused; pauses.frame(f.type); }
      }
      watchQuiet();
    });
    // A finished body settles here, not on 'close': its verdict is already fixed (complete, last frame), so
    // a command waiting on this stream (liveAudio) never waits on the socket. 'close' still settles a
    // connection that dropped.
    req.on('end', () => { complete = true; if (!res.headersSent) res.status(204).end(); settle(); });
    openLive.set(id, () => {
      const verdict = endOf({ complete, last, paused, gapMs: Date.now() - lastByteAt });
      return BROKEN.has(verdict) ? { meta, verdict, audio: Buffer.concat(audio), seconds: (Date.now() - startedAt) / 1000, startedAt, lastByteAt } : null;
    });
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(quietTimer);
      openLive.delete(id);
      if (check) check.stop('settled');
      entry.settledAt = Date.now();
      // The server's request limit is checked on an interval, so a stream it closes has been open at least
      // that long (this handler starts a moment after the request did, hence the second of slack).
      const limit = req.socket && req.socket.server && req.socket.server.requestTimeout;
      const limited = limit > 0 && Date.now() - startedAt >= limit - 1000;
      const verdict = endOf({ complete, last, paused, gapMs: Date.now() - lastByteAt, limited });
      const seconds = (Date.now() - startedAt) / 1000;
      console.log(`[voice-live] ${id} ${verdict}: ${seconds.toFixed(1)}s open, ${bytes} audio bytes, last ${last || '-'}, `
        + `${Date.now() - lastByteAt}ms from the last byte to the close${reader.bad ? `, ${reader.bad}` : ''}`);
      settleEntry({ verdict, audio: verdict === 'ended' ? Buffer.concat(audio) : Buffer.alloc(0) });
      setTimeout(() => { if (liveStreams.get(id) === entry) liveStreams.delete(id); }, LIVE_KEEP_MS).unref();
      if (BROKEN.has(verdict)) {
        brokenStream(meta, verdict, Buffer.concat(audio), seconds, startedAt, lastByteAt);
      }
    };
    // Restarted by every byte; a paused recording is meant to be silent, so it is not timed.
    function watchQuiet() {
      clearTimeout(quietTimer);
      if (settled || paused) return;
      quietTimer = setTimeout(settle, quietStalledMs);
      quietTimer.unref();
    }
    watchQuiet();
    // 'close' fires for a finished body and for a dropped connection alike; `complete` tells them apart.
    req.on('close', settle);
  });

  // A stream that broke before its recording ended. The watch gets its grace to send the recording itself,
  // and when it has not, the recording is marked ended in the watch's own log (`record-lost`, stamped when
  // its audio stopped, so it sorts before any later press) and lostRecording acts on the audio the stream
  // delivered. While the grace runs, the next-start check leaves this recording alone (checkRecordings);
  // after a hub crash nothing is waiting, and that check reports it instead (a restart: keepStreams).
  function brokenStream(meta, verdict, audio, seconds, startedAt, lastByteAt) {
    broken.set(meta.id, { meta, verdict, audio, seconds, startedAt, lastByteAt });
    brokenStreams.broke(meta.id, {
      done: () => broken.delete(meta.id),
      skipped: () => console.log(`[voice-live] ${meta.id} ${verdict}: the watch sent the recording itself; nothing recovered`),
      recover: async () => {
        // He may have cancelled it as the network dropped, so the C frame never came: the watch's own log
        // says so by now, and a cancelled recording is not a command.
        const from = new Date(startedAt - 30e3).toISOString();
        const events = await sb(`client_log?src=eq.watch&ev=in.(live-open,record-start,record-stop,record-cancel,mic-failed)`
          + `&at=gte.${encodeURIComponent(from)}&select=ev,at,data&order=at.asc,id.asc`).catch((e) => {
          console.error(`[voice-live] ${meta.id} could not read the watch log: ${e.message || e}`); return [];
        });
        if (endedBy(events, meta.id) === 'record-cancel') {
          console.warn(`[voice-live] ${meta.id} ${verdict}: the stream broke as he cancelled the recording (the watch log says record-cancel); nothing enqueued`);
          return null;
        }
        await sbWrite('client_log', 'POST', [{ src: 'watch', ev: 'record-lost', at: new Date(lastByteAt).toISOString(),
          data: { live: meta.id, verdict, seconds: +seconds.toFixed(1), bytes: audio.length } }]);
        const rid = await lostRecording(meta, verdict, audio, seconds, startedAt);
        console.log(`[voice-live] ${meta.id} ${verdict}: no recording from the watch within the grace; ${rid ? `enqueued as ${rid}` : 'no words to enqueue'}`);
        return rid;
      },
    });
  }

  // A recording the watch never delivered: what its stream held is kept, transcribed and ENQUEUED, marked
  // cut off (timing.cut_off), so the worker tells the model it may be a fragment that he may already have
  // repeated another way (voice-pipeline worker/voice_worker/prompts.py cut_off_directive). Reported as an
  // error either way, since a recording was broken. Resolves to the enqueued request's id, or null.
  async function lostRecording(meta, verdict, audio, seconds, startedAt) {
    let words = '', kept = null, rid = null;
    if (audio.length) {
      const raw = path.join(os.tmpdir(), `live-${meta.id}.aac`);
      const m4a = path.join(os.tmpdir(), `live-${meta.id}.m4a`);
      try {
        await fs.promises.writeFile(raw, audio);
        await new Promise((resolve, reject) => execFile('ffmpeg', ['-v', 'error', '-y', '-f', 'aac', '-i', raw, '-c', 'copy', m4a],
          { timeout: 60 * 1000, killSignal: 'SIGKILL' }, (e) => (e ? reject(e) : resolve())));
        const object = `lost/${meta.id}.m4a`;
        const put = await fetch(`${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/${object}`, {
          method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'audio/mp4' },
          body: await fs.openAsBlob(m4a, { type: 'audio/mp4' }) });
        if (put.ok) kept = `${CLIP_BUCKET}/${object}`;
        else console.error(`[voice-live] ${meta.id} clip not kept: upload -> ${put.status}`);
        words = (await transcribe(m4a, 'audio/mp4', GROQ_API_KEY, { model: meta.flow === 'locked' ? 'whisper-large-v3' : undefined })).transcript || '';
      } catch (e) {
        console.error(`[voice-live] ${meta.id} audio not recovered: ${e.message || e}`);
      } finally {
        fs.promises.unlink(raw).catch(() => {});
        fs.promises.unlink(m4a).catch(() => {});
      }
    }
    words = words.trim();
    if (words) {
      rid = crypto.randomUUID();
      const heldS = adtsSeconds(audio);
      await enqueue({ id: rid, transcript: words, source: 'watch-cmd', focus: 'hub', always_on: false,
        capture_start: new Date(startedAt).toISOString(),
        timing: { audio_via: 'stream-recovered', hub_enqueued: new Date().toISOString(), bytes: audio.length,
          cut_off: { verdict, held_s: heldS != null ? +heldS.toFixed(1) : null, view: meta.view || 'chat', flow: meta.flow || null } } });
      heardEnd(rid, { id: rid, text: words, status: 'pending', created_at: new Date().toISOString() });
      if (kept) {
        sbWrite(`voice_requests?id=eq.${rid}`, 'PATCH', { audio: { path: `lost/${meta.id}.m4a`, bytes: audio.length, type: 'audio/mp4',
          ...(heldS != null ? { dur: +heldS.toFixed(1) } : {}) } })
          .catch((e) => console.error(`[voice-live] ${rid} audio not linked: ${e.message || e}`));
      }
    }
    const how = verdict === 'lost' ? 'the connection dropped while audio was still arriving'
      : verdict === 'stalled' ? 'the stream went quiet mid-recording, which is what the watch restarting or losing its network looks like'
      : 'the stream closed without the recording saying it had ended or been cancelled, which is what the app being killed looks like';
    ops.report(`watch recording lost after ${seconds.toFixed(1)}s (${meta.view || 'chat'}${meta.flow ? `, ${meta.flow}` : ''}): ${how}, `
      + `and the watch sent no recording in the ${Math.round(brokenStreams.graceMs / 1000)}s after${meta.restarted ? ' a hub restart that interrupted it' : ''}; `
      + (words ? `enqueued what it had heard as ${rid}, marked cut off: "${words.slice(0, 300)}"` : 'no words recovered'),
      { machine: 'client', service: 'watch', context: { live: meta.id, verdict, seconds, audio_bytes: audio.length, kept, words, recovered: rid,
        hub_restarted: !!meta.restarted, started: new Date(startedAt).toISOString(),
        look: 'hub log [voice-live], and client_log where src=watch around now (docs/WATCH.md § The wrist can drop mid-recording)' } });
    return rid;
  }

  // ---- A RESTART KEEPS THE RECORDINGS IT INTERRUPTS --------------------------------------------------------
  // What the hub holds of recordings nobody has sent yet, and which ones it already acted on, live in memory.
  // Fly stops the hub with SIGINT before a deploy, so they are written to storage on the way out and taken
  // back at boot; without that, audio only the hub had is lost, and a clip that comes up after its recovery
  // runs as a second command. A crash writes nothing.
  const KEPT = `${SUPABASE_URL}/storage/v1/object/${CLIP_BUCKET}/lost/streams.json`;
  const keptHeaders = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };
  const KEPT_MAX_AGE_MS = 10 * 60 * 1000;

  async function keepStreams() {
    const chunks = [...chunkStreams.values()].map(({ timer, meter, parts, recovering, ...e }) => {
      const over = e.consumed || !!e.recovered || e.state === 'cancel';
      return { ...e, consumed: e.consumed || !!e.recovered, audio: over ? '' : Buffer.concat(parts).toString('base64') };
    });
    // A stream can still be open, or inside its grace, after the watch sent its recording: that one is done.
    const live = [...broken.values(), ...[...openLive.values()].map((left) => left()).filter(Boolean)]
      .filter((b) => !brokenStreams.handledIds.has(b.meta.id))
      .map((b) => ({ ...b, audio: b.audio.toString('base64') }));
    const acted = [...brokenStreams.recoveredAs];
    if (!chunks.length && !live.length && !acted.length) return;
    const r = await fetch(KEPT, { method: 'POST', headers: { ...keptHeaders, 'Content-Type': 'application/json', 'x-upsert': 'true' },
      body: JSON.stringify({ at: Date.now(), chunks, live, acted }), signal: AbortSignal.timeout(KEEP_LIMIT_MS - 500) });
    if (!r.ok) throw new Error(`upload -> ${r.status}`);
    console.log(`[voice-keep] kept ${chunks.length} chunked, ${live.length} live, ${acted.length} already acted on`);
  }

  async function takeStreamsBack() {
    const r = await fetch(KEPT, { headers: keptHeaders, signal: AbortSignal.timeout(10e3) });
    if (r.status === 404 || r.status === 400) return;   // storage answers 400 for an object that is not there
    if (!r.ok) throw new Error(`read -> ${r.status}`);
    const k = await r.json();
    // Deleted before it is acted on, so a boot loop cannot run one recording twice.
    const gone = await fetch(KEPT, { method: 'DELETE', headers: keptHeaders, signal: AbortSignal.timeout(10e3) });
    if (!gone.ok) throw new Error(`delete -> ${gone.status}`);
    if (!(Date.now() - k.at < KEPT_MAX_AGE_MS)) {
      console.error(`[voice-keep] recordings kept ${Math.round((Date.now() - k.at) / 60000)} min ago are too old to act on: `
        + `${k.chunks.length} chunked, ${k.live.length} live`);
      return;
    }
    for (const { audio, ...e } of k.chunks) {
      if (chunkStreams.has(e.id)) continue;
      const body = Buffer.from(audio, 'base64'), meter = chunked.lengthMeter(e.type);
      if (body.length) meter.add(body);
      const back = { ...e, parts: body.length ? [body] : [], meter, timer: null, recovering: null };
      chunkStreams.set(e.id, back);
      armChunkTimer(back);
    }
    for (const [id, rid] of k.acted) brokenStreams.acted(id, rid);
    for (const b of k.live) brokenStream({ ...b.meta, restarted: true }, b.verdict, Buffer.from(b.audio, 'base64'), b.seconds, b.startedAt, b.lastByteAt);
    console.log(`[voice-keep] took back ${k.chunks.length} chunked, ${k.live.length} live, ${k.acted.length} already acted on`);
  }
  const streamsBack = takeStreamsBack().catch((e) => console.error(`[voice-keep] kept recordings not taken back: ${e.message || e}`));

  // Fly kills the machine 5 s after SIGINT, so the way out never waits longer than this.
  const KEEP_LIMIT_MS = 4000;
  let leaving = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
    if (leaving) return;
    leaving = true;
    setTimeout(() => process.exit(0), KEEP_LIMIT_MS);
    try { await keepStreams(); }
    catch (e) { console.error(`[voice-keep] recordings not kept: ${e.message || e}`); await new Promise((r) => setTimeout(r, 400)); }   // its report has to leave first
    process.exit(0);
  });

  async function sweepClientLog() {
    const cutoff = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    try { await sbWrite(`client_log?at=lt.${cutoff}`, 'DELETE'); }
    catch (e) { console.error('client_log sweep failed:', e.message || e); }
  }
  setInterval(sweepClientLog, 24 * 3600 * 1000);
  sweepClientLog();

  // Thumbnails for the chat thread — proxies the private bucket behind the hub auth gate.
  gated.get('/api/attachment', async (req, res) => {
    try {
      const name = String(req.query.path || '');
      if (!attName(name)) return res.status(400).json({ error: 'bad path' });
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${ATT_BUCKET}/${name}`, {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
      });
      if (r.status === 404 || r.status === 400) return res.status(404).end();   // swept after 7 days
      if (!r.ok) throw new Error(`reading attachment ${name}: storage answered ${r.status}`);
      res.setHeader('Content-Type', r.headers.get('content-type') || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=86400');   // object content never changes
      res.send(Buffer.from(await r.arrayBuffer()));
    } catch (e) { fail(res, e); }
  });

  async function sweepAttachments() {
    try {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${ATT_BUCKET}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: '', limit: 1000, sortBy: { column: 'created_at', order: 'asc' } }),
      });
      if (!r.ok) throw new Error(`list -> ${r.status}`);
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      const old = (await r.json()).filter((o) => o.name && Date.parse(o.created_at) < cutoff).map((o) => o.name);
      if (!old.length) return;
      const d = await fetch(`${SUPABASE_URL}/storage/v1/object/${ATT_BUCKET}`, {
        method: 'DELETE',
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefixes: old }),
      });
      if (!d.ok) throw new Error(`delete -> ${d.status}`);
      console.log(`attachment sweep: deleted ${old.length} object(s) older than 7 days`);
    } catch (e) { console.error('attachment sweep failed:', e.message || e); }
  }
  setInterval(sweepAttachments, 24 * 3600 * 1000);
  sweepAttachments();

  // Typed command from the Jarvis card — no audio, just enqueue the text like the voice path.
  // Photo attachments (object names from /api/attach) ride along; a photo-only send (no text) is valid —
  // the worker's framing directive tells the model the intent is to log what the photos show.
  // A client_msg_id de-dupes a resent send (see seenMsgIds above /api/voice-command).
  // `shared: true` is the iOS share extension (apps/Share): the request is stamped source 'share', which
  // tells the worker the pictures are something the user wants looked at, not a meal to log.
  gated.post('/api/voice-text', express.json(), async (req, res) => {
    let release = null;
    try {
      const text = String((req.body && req.body.text) || '').trim();
      const attachments = Array.isArray(req.body && req.body.attachments)
        ? req.body.attachments.map(String).filter(attName).slice(0, 12) : [];
      if (!text && !attachments.length) return res.status(400).json({ error: 'empty' });
      const msgId = String((req.body && req.body.client_msg_id) || '').slice(0, 64);
      release = await claimMsgId(msgId);
      if (!release) return res.json({ enqueued: true, duplicate: true, id: seenMsgIds.get(msgId) });
      const client_now = CLIENT_NOW_RE.test(String((req.body && req.body.client_now) || '')) ? String(req.body.client_now) : null;
      const location = parseLocation(req.body && req.body.location);
      const id = crypto.randomUUID();   // chosen here so the caller can wait on it (/api/voice-reply/:id)
      const source = req.body && req.body.shared === true ? 'share' : 'web';
      const about = aboutId(req.body && req.body.about);
      await enqueue({ id, transcript: text, source, focus: 'hub', ...(about ? { about_id: about } : {}),
        ...(attachments.length ? { attachments } : {}), ...(client_now ? { client_now } : {}),
        ...(location ? { location } : {}) });
      markSeen(msgId, id);
      res.json({ enqueued: true, id });
    } catch (e) { fail(res, e); }
    finally { if (release) release(); }
  });

  // Wait for one command to finish: held open until voice_requests row :id is done or error, then
  // answered with its outcome. The watch uploads its clip to /api/voice-command and waits here rather
  // than polling. Settled by the voice_requests realtime subscription; the read on entry covers a row that
  // finished before the wait began, and the waiter is registered BEFORE that read so a finish landing
  // between the two cannot be missed. A wait that runs out answers `pending` and the client asks
  // again — REPLY_WAIT_MS is only a bound on one HTTP request, kept under Fly's proxy idle timeout.
  const REPLY_WAIT_MS = 25000;
  const replyWaiters = new Map();   // request id -> Set of settle fns
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function settleReply(row) {
    if (!row || (row.status !== 'done' && row.status !== 'error')) return;
    const waiting = replyWaiters.get(row.id);
    if (waiting) for (const settle of [...waiting]) settle(row);
  }
  gated.get('/api/voice-reply/:id', async (req, res) => {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'bad id' });
    let waiting = replyWaiters.get(id);
    if (!waiting) replyWaiters.set(id, (waiting = new Set()));
    let over = false;
    const finish = (send) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      waiting.delete(settle);
      if (!waiting.size && replyWaiters.get(id) === waiting) replyWaiters.delete(id);
      send();
    };
    // The turn's thread rows ride the answer, so the caller can show the reply from this response
    // instead of re-reading its whole thread first (the watch did, and on a poor link that read held a
    // reply it already had off the screen for twenty seconds).
    // `dispatched`: the command started a session whose first reply will be relayed into the thread
    // (data-layer startSession's `request`). A watch that sent it spoken stays awake for that reply too
    // (docs/HUB-INTERNALS.md § Spoken commands).
    const settle = async (row) => {
      let messages = null, dispatched = false;
      const [m, d] = await Promise.allSettled([
        sb(`voice_messages?request_id=eq.${id}&order=created_at.asc&select=*`),
        sb(`desk_commands?payload->>request=eq.${id}&select=id&limit=1`),
      ]);
      if (m.status === 'fulfilled') messages = m.value;
      else console.error(`[voice-reply] ${id} rows not read: ${m.reason?.message || m.reason}`);
      if (d.status === 'fulfilled') dispatched = Array.isArray(d.value) && d.value.length > 0;
      else console.error(`[voice-reply] ${id} dispatch not read: ${d.reason?.message || d.reason}`);
      finish(() => res.json({ status: row.status, result: row.result ?? null, error: row.error ?? null, messages, dispatched }));
    };
    waiting.add(settle);
    const timer = setTimeout(() => finish(() => res.json({ status: 'pending' })), REPLY_WAIT_MS);
    req.on('close', () => finish(() => {}));
    try {
      const rows = await sb(`voice_requests?id=eq.${id}&select=id,status,result,error`);
      if (!rows || !rows.length) return finish(() => res.status(404).json({ error: 'no such request' }));
      settleReply(rows[0]);
    } catch (e) {
      finish(() => fail(res, e));
    }
  });

  // Reset the shared hub conversation: record where the old context ends (voice_reset_at), tell every live
  // surface, and enqueue a sentinel so the worker drops its resumed Claude session — the next command
  // starts with fresh context. The thread itself is kept: the conversation card shows older contexts behind
  // a divider, and every other surface starts its view at the reset.
  gated.post('/api/voice-reset', async (req, res) => {
    try {
      await putSetting('voice_reset_at', new Date().toISOString());
      dirtySettings();
      pushVoice('reset', null);
      await enqueue({ id: crypto.randomUUID(), transcript: VOICE_RESET_SENTINEL, source: 'web', focus: 'hub' });
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // Low-latency activity push from the Mac worker: transient "what Jarvis is doing right now" events
  // (each tool call + args, and a done marker) relayed straight to the SSE clients, bypassing the
  // Supabase-realtime hop so the on-screen activity bar tracks the run in real time. Not persisted.
  // Live session activity, pushed by the orchestrator on BOTH machines the moment a transcript grows.
  // The same shape as /api/voice-activity and for the same reason: the machine running the work knows
  // what it is doing, so it says so, rather than the hub asking on a timer. The orchestrator writes
  // `last_reply` to Supabase separately, for durability, off this path; what is stored from here is the
  // finished turn's ordered list (`storeTurn`).
  //
  //   state 'tool'  — a tool call, `text` is its one-line description
  //   state 'text'  — what the session said between tool calls, never its final reply
  //   state 'done'  — the turn finished, `text` is the reply (truncated for the row it lands on) and
  //                   `at` its reply_at; it is also pushed to the phone (notifySessionReply)
  //   state 'replay' — the part of a turn this hub asked a host to say again (`logFrame`)
  // THE CURRENT TURN'S STEPS, kept so a view opened mid-turn shows the turn so far. The frames are only
  // streamed, so a session opened in the middle of a long turn showed its last finished reply and nothing
  // of what it had done since, until the next tool call. In memory, per session row, cleared by the turn's
  // `done` and capped; a hub restart loses them, which costs only the steps before it.
  // A prompt carries two things that were never meant for a human to read, and every surface that shows
  // "the user's words" verbatim (the watch, the phone thread, the TV) has to have them out before the user sees them:
  //
  // - The bracketed location line voice-dispatched prompts used to carry ("[Where Jared was when he
  //   asked: lat, lon (within about N m)]"). Nothing appends it now; it is in turns already stored.
  // - The format instruction older watch builds appended to a follow-up while replies were spoken:
  //   "[This reply is read aloud. …]". Nothing sends it now; it is in turns already stored.
  //   Either bracket can be the last one, so both are peeled off the end until neither matches.
  // - The stub a message too long for a tty is typed as instead of itself (`orchestrator/src/
  //   applescript.js` `handoff`), naming the file the real words are parked in. It is meant to be
  //   resolved back to those words before anything is stored (`transcripts.js` `resolvePrompt`) — this
  //   is a backstop for the rare case that resolution did not happen (the file was swept, or the read
  //   raced it), since the alternative is showing the user an internal instruction to go read a file.
  const FOR_THE_AGENT = [
    /\s*\[Where Jared was when he asked: [^\]]*\]\s*$/,
    /\s*\[This reply is read aloud\.[^\]]*\]\s*$/,
    // Speak mode's note (SPEAK_NOTE) and a dispatched session's note (voice-pipeline
    // orchestrator/dispatched-session.txt). resolvePrompt strips them upstream; this is the backstop.
    /\s*<(speak-mode|dispatch-note)>[\s\S]*?<\/\1>\s*$/,
  ];
  // Both wordings the stub has had (orchestrator/src/handoff.js): stored turns keep the older one.
  const UNRESOLVED_STASH = /^\[(?:Jared's message is in \S+?\. |A message from Jared, too long to type into this terminal\. It is in \S+).*\]\s*$/s;
  function cleanSaid(text) {
    let s = String(text || '');
    if (UNRESOLVED_STASH.test(s.trim())) return '';
    for (let peeled = true; peeled;) {
      const before = s;
      for (const re of FOR_THE_AGENT) s = s.replace(re, '');
      peeled = s !== before;
    }
    return s;
  }

  return { cleanSaid, markSeen, seenMsgIds, settleReply };
};
