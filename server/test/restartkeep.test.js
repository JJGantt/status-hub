'use strict';
// A hub restart keeps the recordings it interrupts (routes/voice.js keepStreams, takeStreamsBack).
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('./harness');

const adts = () => { const len = 11; return Buffer.from([0xFF, 0xF1, (1 << 6) | (8 << 2), (1 << 6) | (len >> 11), (len >> 3) & 0xFF, ((len & 7) << 5) | 0x1F, 0xFC, 0, 0, 0, 0]); };
const frames = (n) => Buffer.concat(Array.from({ length: n }, adts));
const auth = { 'X-Hub-Token': h.DEVICE_TOKEN };
const chunk = (hub, id, seq, secs) => hub.req(`/api/voice-chunk?id=${id}&seq=${seq}&type=aac&secs=${secs}&source=phone-cmd`,
  { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: frames(16) });
const until = async (what, ok, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) assert.fail(`never: ${what}\n${hub.output().slice(-2500)}`); await new Promise((r) => setTimeout(r, 50)); }
};

// ffmpeg is stood in for: the frames above are shaped like audio but hold none. It writes its last argument.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ffmpeg-'));
fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nfor f; do :; done\n[ "$f" = - ] || echo clip > "$f"\n', { mode: 0o755 });

let supa, hub;
const env = { PATH: `${bin}:${process.env.PATH}`, GROQ_API_KEY: 'unused', FAKE_WORDS: 'add milk', LIVE_RECOVER_GRACE_MS: '300', NODE_OPTIONS: `--require ${path.join(__dirname, 'fakegroq.js')}` };
const boot = async () => { hub = await h.startHub(supa, env); };
const fresh = async () => { supa = await h.fakeSupabase(); supa.storage = new Map(); await boot(); };
afterEach(async () => { await hub.stop(); supa.close(); });

test('a recording being streamed in chunks carries on through a restart', async () => {
  await fresh();
  const id = crypto.randomUUID();
  await chunk(hub, id, 0, 1);
  await hub.stop();
  assert.ok([...supa.storage.keys()].some((k) => k.endsWith('lost/streams.json')), [...supa.storage.keys()].join());
  await boot();
  const r = await chunk(hub, id, 1, 2);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).held_s, 2.05);
  assert.equal(supa.storage.size, 0);
});

test('a watch recording cut by the restart is acted on after it, once', async () => {
  await fresh();
  const id = crypto.randomUUID();
  const frame = (type, body) => { const b = Buffer.alloc(5); b.write(type, 0, 'latin1'); b.writeUInt32BE(body.length, 1); return Buffer.concat([b, body]); };
  const u = new URL(`${hub.base}/api/voice-live?id=${id}&view=chat&flow=tap`);
  const req = http.request(u, { method: 'POST', headers: { ...auth, 'Transfer-Encoding': 'chunked' } });
  req.on('error', () => {});
  req.write(frame('A', frames(32)));
  await new Promise((r) => setTimeout(r, 300));
  await hub.stop();
  await boot();
  await until('the recording was enqueued', () => (supa.tables.voice_requests || []).length);
  await hub.stop();
  await boot();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(supa.tables.voice_requests.length, 1);
  assert.equal(supa.tables.voice_requests[0].transcript, 'add milk');
});

test('a watch recording already sent while its stream was still open is not acted on again after a restart', async () => {
  await fresh();
  const id = crypto.randomUUID();
  const frame = (type, body) => { const b = Buffer.alloc(5); b.write(type, 0, 'latin1'); b.writeUInt32BE(body.length, 1); return Buffer.concat([b, body]); };
  const req = http.request(new URL(`${hub.base}/api/voice-live?id=${id}&view=chat&flow=tap`), { method: 'POST', headers: { ...auth, 'Transfer-Encoding': 'chunked' } });
  req.on('error', () => {});
  req.write(frame('A', frames(32)));
  await new Promise((r) => setTimeout(r, 300));
  const r = await hub.req(`/api/voice-command?live=${id}&dur=0.7&client_msg_id=${crypto.randomUUID()}&source=watch-cmd`,
    { method: 'POST', headers: { ...auth, 'Content-Type': 'audio/mp4' }, body: Buffer.from('clip') });
  assert.equal((await r.json()).enqueued, true);
  await hub.stop();
  await boot();
  await new Promise((done) => setTimeout(done, 900));
  assert.equal(supa.tables.voice_requests.length, 1);
  assert.equal((supa.tables.client_log || []).filter((e) => e.ev === 'record-lost').length, 0);
});

test('with nothing being recorded a restart writes nothing and is immediate', async () => {
  await fresh();
  const t = Date.now();
  await hub.stop();
  assert.ok(Date.now() - t < 1500);
  assert.equal(supa.storage.size, 0);
  await boot();
});
