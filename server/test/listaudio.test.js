'use strict';
// Which list-item audio the purge deletes (lib/listaudio.js).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { expiredRemovals, itemAudioPaths } = require('../lib/listaudio');

describe('list audio retention', () => {
  test('a removed recording goes only once its removal is older than the cutoff', () => {
    const rows = [{ removed_recordings: [
      { path: 'i/old.m4a', removed_at: '2026-11-21T09:00:00' },
      { path: 'i/new.m4a', removed_at: '2026-11-28T09:00:00' },
      { path: 'i/unstamped.m4a' },
    ] }, { removed_recordings: [] }, {}];
    assert.deepEqual(expiredRemovals(rows, '2026-11-22T10:00:00'), ['i/old.m4a']);
  });

  test('a purged item gives up every object it holds, kept or removed', () => {
    const rows = [{ recordings: [{ path: 'a/1.m4a' }], removed_recordings: [{ path: 'a/2.m4a', removed_at: 'x' }] },
                  { recordings: [], removed_recordings: null }];
    assert.deepEqual(itemAudioPaths(rows), ['a/1.m4a', 'a/2.m4a']);
  });
});
