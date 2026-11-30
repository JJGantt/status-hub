'use strict';
// The music pane's queue: where the queue has got to (the same rule data-layer's musicQueueEdit.ts checks
// edits against) and the state each song is drawn in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { position, queueView, LISTEN_LEAD_MS } = require('../lib/musicqueue');

const T0 = Date.parse('2026-11-30T20:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const play = (ids, removed = []) => ({ id: 7, played_at: at(0), songs: ids.map((id) => ({ id, name: `n${id}`, artist: 'A' })), removed });
const listen = (id, s, ended = null) => ({ catalog_id: id, started_at: at(s), ended_at: ended });

test('the queue has got to the newest listen of one of its songs, the first one begun before the play row', () => {
  assert.equal(position(play(['1', '2', '3']), [listen('1', -4)]), 0);
  assert.equal(position(play(['1', '2', '3']), [listen('1', -4), listen('2', 200), listen('9', 300)]), 1);
  assert.equal(position(play(['1', '2']), [listen('1', -LISTEN_LEAD_MS / 1000 - 1)]), -1);
  assert.equal(position(play(['1', '2', '1']), [listen('1', 400)]), 2);
});

test('each song is drawn as played, playing, removed or next, with its favorite mark', () => {
  const v = queueView(play(['1', '2', '3', '4'], ['4']), [listen('2', 200)], new Set(['3']));
  assert.deepEqual(v.songs.map((s) => s.state), ['played', 'playing', 'next', 'removed']);
  assert.deepEqual(v.songs.map((s) => s.favorite), [false, false, true, false]);
  assert.equal(v.at, 1);
  assert.equal(v.open, true);
  assert.equal(queueView(play(['1']), [listen('1', 0, at(30))], new Set()).open, false);
});

test('nothing queued is an empty view', () => {
  assert.deepEqual(queueView(null), { play: null, songs: [] });
});
