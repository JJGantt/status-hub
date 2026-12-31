'use strict';
// /api/voice-live through the real server: a recording that ends on purpose leaves nothing behind, and
// one whose connection drops mid-audio is marked lost the moment it drops. What counts here is the
// verdict the hub reaches from the connection itself, so the request is driven over a raw socket that
// can be cut mid-body the way a dying app cuts it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const h = require('./harness');

let supa, hub;
// A Groq key that is never reached: the cases below are refused before any transcription. A broken
// stream's grace is shortened so its outcome can be waited for.
const GRACE_MS = 400;
const QUIET_MS = 5000;   // longer than a command waits on a silent stream (LIVE_QUIET_MS)
before(async () => {
  supa = await h.fakeSupabase();
  hub = await h.startHub(supa, { GROQ_API_KEY: 'unused', LIVE_RECOVER_GRACE_MS: String(GRACE_MS), LIVE_QUIET_STALLED_MS: String(QUIET_MS) });
});
after(async () => { await hub.stop(); supa.close(); });

const frame = (type, data = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeUInt32BE(data.length, 1);
  return Buffer.concat([head, data]);
};

// Opens the stream, writes `frames`, then either ends the body or destroys the socket.
function stream(id, frames, { cut }) {
  const u = new URL(hub.base);
  return new Promise((resolve) => {
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: `/api/voice-live?id=${id}&view=chat`,
      headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' } });
    req.on('error', () => resolve('cut'));
    req.on('response', (r) => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
    for (const f of frames) req.write(f);
    if (cut) setTimeout(() => { req.destroy(); resolve('cut'); }, 100);
    else req.end();
  });
}

const settled = async (id) => {
  for (let i = 0; i < 50; i++) {
    const line = hub.output().split('\n').find((l) => l.includes(`[voice-live] ${id} `));
    if (line) return line;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
};
const lostRows = (id) => (supa.tables.client_log || []).filter((r) => r.ev === 'record-lost' && r.data && r.data.live === id);

test('a recording that ends with E is ended, and nothing is marked lost', async () => {
  const id = crypto.randomUUID();
  assert.equal(await stream(id, [frame('A', Buffer.from('xx')), frame('E')], { cut: false }), 204);
  assert.match(await settled(id), / ended:/);
  assert.equal(lostRows(id).length, 0);
});

test('a connection dropped while audio flows is lost, and marked ended once its grace has passed', async () => {
  const id = crypto.randomUUID();
  await stream(id, [frame('A', Buffer.from('xx')), frame('A', Buffer.from('yy'))], { cut: true });
  assert.match(await settled(id), / lost:/);
  for (let i = 0; i < 50 && !lostRows(id).length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(lostRows(id).length, 1);
});

test('a dropped connection while paused is stalled, not lost, and still marked ended', async () => {
  const id = crypto.randomUUID();
  await stream(id, [frame('A', Buffer.from('xx')), frame('P')], { cut: true });
  assert.match(await settled(id), / stalled:/);
  for (let i = 0; i < 50 && !lostRows(id).length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(lostRows(id).length, 1);
});

// A broken stream waits for the watch to send the recording itself; only when it has not is the stream's
// audio acted on and the loss reported.
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('a broken stream whose watch sends the recording within the grace is not recovered or reported', async () => {
  const id = crypto.randomUUID();
  await stream(id, [frame('A', Buffer.from('xx')), frame('A', Buffer.from('yy'))], { cut: true });
  await settled(id);
  await hub.req(`/api/voice-command?live=${id}&dur=1&client_msg_id=${crypto.randomUUID()}&source=watch-cmd`,
    { method: 'POST', headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'audio/mp4' }, body: Buffer.from('clip') });
  await pause(GRACE_MS * 3);
  assert.ok(hub.output().includes(`[voice-live] ${id} lost: the watch sent the recording itself`));
  assert.ok(!hub.output().includes(`[voice-live] ${id} lost: no recording from the watch`));
  assert.equal(lostRows(id).length, 0);
});

test('a broken stream is still recovered when the watch was asked for the clip and it never came', async () => {
  const id = crypto.randomUUID();
  await stream(id, [frame('A', Buffer.from('xx')), frame('A', Buffer.from('yy'))], { cut: true });
  await settled(id);
  assert.equal((await fromLive(id)).status, 409);
  for (let i = 0; i < 60 && !lostRows(id).length; i++) await pause(50);
  assert.equal(lostRows(id).length, 1);
});

test('a broken stream the watch never follows up is reported once the grace has passed', async () => {
  const id = crypto.randomUUID();
  await stream(id, [frame('A', Buffer.from('xx')), frame('P')], { cut: true });
  await settled(id);
  const line = () => hub.output().includes(`[voice-live] ${id} stalled: no recording from the watch within the grace`);
  for (let i = 0; i < 60 && !line(); i++) await pause(50);
  assert.ok(line());
});

test('a stream without a valid id is refused', async () => {
  assert.equal((await hub.req('/api/voice-live?id=nope', { method: 'POST', headers: { 'X-Hub-Token': h.DEVICE_TOKEN } })).status, 400);
});

// A command sent as just its details takes its audio from the stream (no second upload). When the stream
// cannot supply the whole recording the hub answers 409 `upload`, and the watch sends the clip instead.
const fromLive = (live) => hub.req(`/api/voice-command?live=${live}&dur=3.0&client_msg_id=${crypto.randomUUID()}&source=watch-cmd`,
  { method: 'POST', headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'X-Audio-Source': 'live' } });

test('a command naming a stream the hub never saw asks for the clip', async () => {
  const r = await fromLive(crypto.randomUUID());
  assert.equal(r.status, 409);
  assert.equal((await r.json()).why, 'unknown');
});

test('a command naming a stream that was lost asks for the clip', async () => {
  const id = crypto.randomUUID();
  await stream(id, [frame('A', Buffer.from('xx')), frame('A', Buffer.from('yy'))], { cut: true });
  await settled(id);
  const r = await fromLive(id);
  assert.equal(r.status, 409);
  assert.equal((await r.json()).why, 'lost');
});

// Opens a stream that sends one frame and stays open; the caller writes the rest.
function openStream(id) {
  const u = new URL(hub.base);
  const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: `/api/voice-live?id=${id}&view=chat`,
    headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' } });
  req.on('error', () => {});
  req.on('response', (r) => r.resume());
  req.write(frame('A', Buffer.from('xx')));
  return req;
}

test('a command naming a stream gone silent on an open socket is asked for the clip within seconds', async () => {
  const id = crypto.randomUUID();
  const req = openStream(id);
  await pause(200);
  const t = Date.now();
  const r = await fromLive(id);
  const took = Date.now() - t;
  assert.equal(r.status, 409);
  assert.equal((await r.json()).why, 'still open');
  assert.ok(took >= 2500 && took < 6000, `took ${took}ms`);
  req.destroy();
});

test('a command waits past that for a stream still delivering its backlog', async () => {
  const id = crypto.randomUUID();
  const req = openStream(id);
  await pause(200);
  const t = Date.now();
  const answer = fromLive(id);
  for (let i = 0; i < 5; i++) { await pause(900); req.write(frame('A', Buffer.from('yy'))); }
  req.end(frame('E'));
  const r = await answer;
  // The bytes are not real audio, so the finished stream fails its remux: the point is that it was waited for.
  assert.equal((await r.json()).why, 'remux');
  assert.ok(Date.now() - t >= 4400);
});

// The watch can freeze or lose its network with the socket still reading open, and nothing closes it.
test('a stream gone silent on an open socket is stalled and recovered without waiting for a close', async () => {
  const id = crypto.randomUUID();
  const req = openStream(id);
  for (let i = 0; i < 160 && !lostRows(id).length; i++) await pause(50);
  assert.match(await settled(id), / stalled:/);
  assert.equal(lostRows(id).length, 1);
  req.write(frame('A', Buffer.from('zz')));   // the watch comes back: nothing is recovered twice
  req.end(frame('E'));
  await pause(GRACE_MS * 2);
  assert.equal(lostRows(id).length, 1);
});

test('a paused recording is silent on purpose, and is left open', async () => {
  const id = crypto.randomUUID();
  const req = openStream(id);
  req.write(frame('P'));
  await pause(QUIET_MS + 700);
  assert.ok(!hub.output().includes(`[voice-live] ${id} `));
  req.write(frame('R'));
  req.end(frame('E'));
  assert.match(await settled(id), / ended:/);
});
