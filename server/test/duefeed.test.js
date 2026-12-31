'use strict';
// /api/due-widget is the feed every ringer reads (the page's alarm clock, the watch, the TV), as well
// as what the widget draws. The widget's cap never takes an alarm out of it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });

const item = (i, extra = {}) => ({ id: `it${i}`, list_name: 'todo', text: `item ${i}`, deleted: false, completed_at: null,
  due: `2099-01-01T${String(i).padStart(2, '0')}:00`, scheduled_at: `2099-01-01T${String(i).padStart(2, '0')}:00`, priority: 0, ...extra });

test('an alarm behind more dated items than the widget draws is still in the feed', async () => {
  supa.tables.list_items = [...Array.from({ length: 15 }, (_, i) => item(i)),
    item(20, { id: 'wake', alarm: true }), item(21, { id: 'egg', alarm: true, timer: true }), item(22)];
  const r = await hub.req('/api/due-widget', { headers: { 'X-Hub-Token': h.PASSWORD_TOKEN } });
  assert.equal(r.status, 200);
  const { items } = await r.json();
  const ids = items.map((x) => x.id);
  assert.deepEqual(ids.slice(0, 12), Array.from({ length: 12 }, (_, i) => `it${i}`));
  assert.ok(ids.includes('wake') && ids.includes('egg'), `alarms missing from ${ids}`);
  assert.equal(ids.length, 14);   // the cap still holds for everything that does not ring
  assert.equal(items.find((x) => x.id === 'wake').alarm, true);
  assert.deepEqual(items.filter((x) => x.hold).map((x) => x.id), ['wake'], 'the phone holds alarms, never a timer or a plain item');
});
