'use strict';
// The HomePod queue on the phone's music pane (public/cards/music.js): what is queued, where it has got
// to, and three edits — jump to a song (dropping everything before it), remove one (counted as a skip),
// favorite one. The edits are data-layer's (`home_requests` kind `music_queue`, its README § Editing the
// queue), answered by the machine at home; the hub writes the request and waits for its answer on
// realtime (`requestDone`). The pane is told to redraw by a `music` event on the session stream, sent
// when the queue or the song playing changes (`changed`, from realtime) and after a favorite.
const crypto = require('crypto');
const express = require('express');
const { fail, logged } = require('../lib/httpfail');
const { LISTEN_LEAD_MS, queueView } = require('../lib/musicqueue');

// homeRequests.ts waits 60 s; a jump is a whole `play` on the speakers (up to ~45 s) after the claim.
const EDIT_TIMEOUT_MS = 70 * 1000;
const OPS = new Set(['jump', 'remove', 'favorite']);

module.exports = function (ctx) {
  const { gated, sb, sbWrite, sessionClients } = ctx;

  function changed() {
    for (const c of sessionClients) { try { c.write('event: music\ndata: {}\n\n'); } catch {} }
  }

  gated.get('/api/music/queue', async (req, res) => {
    try {
      const [play] = await sb('music_plays?select=id,played_at,songs,removed&order=played_at.desc&limit=1');
      if (!play) return res.json(queueView(null));
      const since = new Date(Date.parse(play.played_at) - LISTEN_LEAD_MS).toISOString();
      const ids = (play.songs || []).map((s) => String(s.id)).filter((id) => /^\d+$/.test(id));
      const [listens, favs] = await Promise.all([
        sb(`music_listens?select=catalog_id,started_at,ended_at&started_at=gte.${encodeURIComponent(since)}&order=started_at.desc&limit=200`),
        ids.length ? sb(`music_library?select=catalog_id&favorite=is.true&catalog_id=in.(${ids.join(',')})`) : [],
      ]);
      res.json(queueView(play, listens, new Set(favs.map((f) => String(f.catalog_id)))));
    } catch (e) {
      console.error('[music] queue', e.message || e);
      fail(logged(res), e, 502);
    }
  });

  // Requests waiting on their answer, by home_requests id.
  const waiters = new Map();
  function requestDone(row) {
    if (!row || !row.done_at) return;
    const w = waiters.get(row.id);
    if (w) { waiters.delete(row.id); w(row.result || {}); }
  }

  async function ask(args) {
    const id = crypto.randomUUID();
    const answered = new Promise((resolve) => waiters.set(id, resolve));
    try {
      await sbWrite('home_requests', 'POST', { id, kind: 'music_queue', args });
    } catch (e) {
      waiters.delete(id);
      throw e;
    }
    let timer;
    let result = await Promise.race([answered, new Promise((r) => { timer = setTimeout(() => r(null), EDIT_TIMEOUT_MS); })]);
    clearTimeout(timer);
    if (!result) {
      waiters.delete(id);
      // Realtime can go deaf while subscribed: read the row once before calling it unanswered.
      const [row] = await sb(`home_requests?id=eq.${id}&select=done_at,result`);
      if (row && row.done_at) {
        console.error(`[music] ${args.op}: answered, but realtime never delivered the answer`);
        result = row.result || {};
      } else {
        console.error(`[music] ${args.op}: no machine at home answered in ${EDIT_TIMEOUT_MS / 1000}s`);
        return { ok: false, error: 'no answer from the Pi or the Mac' };
      }
    }
    return result;
  }

  gated.post('/api/music/queue', express.json(), async (req, res) => {
    const b = req.body || {};
    const op = String(b.op || '');
    const song = String(b.song || '');
    if (!OPS.has(op) || !/^\d+$/.test(song)) return res.status(400).json({ error: 'op and song required' });
    const args = op === 'favorite' ? { op, song, on: b.on !== false }
      : { op, song, play: Number(b.play), index: Number(b.index) };
    let result;
    try {
      result = await ask(args);
    } catch (e) {
      console.error('[music] edit', op, e.message || e);
      return fail(logged(res), e, 502);
    }
    // A failure was reported where it happened (data-layer logs a failed request as an error), so it
    // answers 200 with the reason rather than a 5xx the hub would report a second time.
    if (op === 'favorite') changed();
    res.json(result.ok ? { ok: true, text: result.text } : { ok: false, error: result.error || 'failed' });
  });

  return { musicChanged: changed, musicRequestDone: requestDone };
};
