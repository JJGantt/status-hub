'use strict';
// A spoken command with a second transcriber that never answers still goes, on the first one's words (/api/voice-command).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('path');
const h = require('./harness');

let supa, hub;
before(async () => {
  supa = await h.fakeSupabase();
  hub = await h.startHub(supa, { GROQ_API_KEY: 'unused', FAKE_WORDS: 'add milk', FAKE_HANG: 'whisper-large-v3', ALT_WAIT_MS: '300',
    NODE_OPTIONS: `--require ${path.join(__dirname, 'fakegroq.js')}` });
});
after(async () => { await hub.stop(); supa.close(); });

test('a stuck second transcriber holds a command for no longer than its limit', async () => {
  const t = Date.now();
  const r = await hub.req('/api/voice-command?source=watch-cmd&client_msg_id=m1', { method: 'POST',
    headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'audio/mp4' }, body: 'clip bytes' });
  const j = await r.json();
  assert.equal(j.transcript, 'add milk');
  assert.equal(j.enqueued, true);
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
  const row = supa.tables.voice_requests.find((x) => x.id === j.id);
  assert.equal(row.transcript, 'add milk');
  assert.ok(!row.alt_transcript);
});

test('a resend goes through while its first upload is still stuck halfway', async () => {
  const at = new URL(hub.base + '/api/voice-command?source=watch-cmd&client_msg_id=stuck');
  const first = http.request(at, { method: 'POST', headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'audio/mp4', 'Content-Length': 1000 } });
  first.on('error', () => {});
  first.write('half a clip');                              // and nothing more ever comes
  await new Promise((r) => setTimeout(r, 300));
  const r = await hub.req('/api/voice-command?source=watch-cmd&client_msg_id=stuck', { method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'audio/mp4' }, body: 'the whole clip' });
  const j = await r.json();
  assert.equal(j.enqueued, true);
  assert.ok(!j.duplicate);
  first.destroy();
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(supa.tables.voice_requests.filter((x) => x.id === j.id).length, 1);
});
