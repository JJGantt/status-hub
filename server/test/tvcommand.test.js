'use strict';
// routes/tv.js: a route that writes a TV command waits for the app's answer on /api/tv/result and
// answers with it, rather than answering ok before the TV has done anything.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const h = require('./harness');

let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });

const json = (body) => ({ method: 'POST', headers: { 'X-Hub-Token': h.DEVICE_TOKEN, 'Content-Type': 'application/json' },
  body: JSON.stringify(body) });

// The TV app's end: holds /api/tv/stream open and hands each `cmd` frame to `onCmd`.
function tvApp(onCmd) {
  return new Promise((resolve) => {
    const r = http.get(`${hub.base}/api/tv/stream`, { headers: { 'X-Hub-Token': h.DEVICE_TOKEN }, agent: false }, (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = /^event: cmd\ndata: (.*)$/m.exec(frame);
          if (data) onCmd(JSON.parse(data[1]));
        }
      });
      resolve(() => r.destroy());
    });
  });
}

const connected = async () => {
  for (let i = 0; i < 50 && !/\[tv\] connected/.test(hub.output()); i++) await new Promise((r) => setTimeout(r, 50));
};

test("a TV Guide open answers with what the TV app did", async () => {
  supa.tables.tv_shelf_items = [{ id: 'pk_ab12', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', package: 'com.google.android.youtube.tv' }];
  let seen;
  const close = await tvApp((cmd) => {
    seen = cmd;
    hub.req('/api/tv/result', json({ id: cmd.id, result: { ok: false, error: 'no activity' } }));
  });
  try {
    await connected();
    const r = await hub.req('/api/tv/guide/open', json({ id: 'pk_ab12' }));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: false, error: 'no activity' });
    assert.equal(seen.op, 'open');
    assert.deepEqual(seen.args, { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', package: 'com.google.android.youtube.tv' });
    assert.ok(supa.tables.tv_commands.some((row) => row.id === seen.id), 'the command is kept as its row');
    assert.match(hub.output(), /guide open of pk_ab12 failed on the TV: no activity/);
  } finally { close(); }
});

test('the remote still answers with the app\'s answer', async () => {
  const close = await tvApp((cmd) => hub.req('/api/tv/result', json({ id: cmd.id, result: { ok: true, volume: 12 } })));
  try {
    const r = await hub.req('/api/tv/remote', json({ op: 'volume', step: 1 }));
    assert.deepEqual(await r.json(), { ok: true, volume: 12 });
  } finally { close(); }
});

test('an unknown guide item is a 404', async () => {
  assert.equal((await hub.req('/api/tv/guide/open', json({ id: 'pk_ffff' }))).status, 404);
});
