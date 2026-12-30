// The hub's realtime channel after a drop: it is joined once more RENEW_MS later (lib/realtime.js), because a channel
// that rejoins while Supabase's server is restarting is told SUBSCRIBED and then has its subscription deleted.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');

test('a channel back after a drop is replaced once, 60 s later; a first join is not', () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1e12 });
  const channels = [];
  let removed = 0;
  const supa = {
    channel() { const c = { on() { return c; }, subscribe(cb) { c.status = cb; return c; } }; channels.push(c); return c; },
    removeChannel() { removed += 1; },
  };
  const path = require.resolve('@supabase/supabase-js');
  require.cache[path] = { id: path, filename: path, loaded: true, exports: { createClient: () => supa } };
  const lib = require('../lib/realtime');
  const noop = () => {};
  const any = new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : any), apply: () => any });
  const ctx = new Proxy({ sb: async () => [], broadcast: noop, REALTIME_SILENCE_LIMIT_MS: 1e9, FRESH_PROBE_MS: 1e9 },
    { get: (t, k) => (k in t ? t[k] : any), has: () => true });
  const rt = lib.createRealtime(ctx);
  (rt.start || rt.startRealtime)();
  channels[0].status('SUBSCRIBED');
  mock.timers.tick(61e3);
  assert.equal(channels.length, 1);
  channels[0].status('CHANNEL_ERROR');
  channels[0].status('SUBSCRIBED');     // the library rejoins by itself
  mock.timers.tick(61e3);
  assert.equal(channels.length, 2);
  assert.equal(removed, 1);
  channels[1].status('SUBSCRIBED');
  mock.timers.tick(180e3);
  assert.equal(channels.length, 2);     // once, not every minute
  mock.timers.reset();
});
