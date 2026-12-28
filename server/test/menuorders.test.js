'use strict';
// The Menu app's order list (routes/public.js, /api/cg/orders*) and its failure reports (/api/cg/failures,
// lib/menufail.js): what is written, what is kept, and what reaches the ops responder. Who may call them is
// routes.test.js.
const { test, describe, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('./harness');
const { menuFailure } = require('../lib/menufail');

test('what the app knew goes on with its failure, trusted behind the owner check, and only when it is an object', () => {
  const diagnostic = { kind: 'crash', signal: 5, threads: [] };
  const f = menuFailure({ kind: 'app_crash', device: 'watch', error: 'signal 5', diagnostic });
  assert.deepEqual([f.diagnostic, f.trusted, f.occurrence], [diagnostic, true, false]);
  assert.match(f.message, /^menu watch app_crash: signal 5/);
  assert.equal(menuFailure({ kind: 'x', error: 'y', diagnostic: 'words' }).diagnostic, undefined);
});

const spool = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'menu-orders-')), 'spool.jsonl');
const ROW = '11111111-1111-4111-8111-111111111111';
const ROW2 = '22222222-2222-4222-8222-222222222222';
const REC = '33333333-3333-4333-8333-333333333333';

let supa, hub;
before(async () => {
  supa = await h.fakeSupabase();
  // FLY_APP_NAME so the reporter is on; the harness gives it no token and a dead address, so it only spools.
  hub = await h.startHub(supa, { OPS_SPOOL: spool, FLY_APP_NAME: 'test' });
});
after(async () => { await hub.stop(); supa.close(); });
beforeEach(() => { supa.failWrites = false; supa.slowReads = {}; supa.tables.cg_orders = []; });

const post = async (p, body) => {
  const r = await hub.req(`/api/cg/${p}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Owner-Key': h.OWNER_KEY }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
};
const orders = () => supa.tables.cg_orders;

describe('listing what was heard', () => {
  test('each item is a row as heard, waiting for the menu pass', async () => {
    const r = await post('orders', { interaction_id: REC, heard: 'a ribeye medium and two old fashioneds',
      items: [{ name: 'ribeye', qty: 1, note: 'medium' }, { name: 'old fashioned', qty: 2 }] });
    assert.equal(r.status, 200);
    assert.deepEqual(orders().map((o) => [o.name, o.qty, o.note, o.standardized_at]),
      [['ribeye', 1, 'medium', null], ['old fashioned', 2, null, null]]);
    assert.equal(r.json.added.length, 2);
  });
  test('a recording sent again answers with its rows and adds none', async () => {
    const body = { interaction_id: REC, heard: 'one ribeye', items: [{ name: 'ribeye', qty: 1 }] };
    await post('orders', body);
    const again = await post('orders', body);
    assert.equal(orders().length, 1);
    assert.equal(again.json.added.length, 1);
  });
  test('the same recording sent twice at once is still one set of rows', async () => {
    supa.slowReads = { cg_orders: 60 };
    const body = { interaction_id: REC, heard: 'one ribeye', items: [{ name: 'ribeye', qty: 1 }] };
    const both = await Promise.all([post('orders', body), post('orders', body)]);
    assert.deepEqual(both.map((r) => r.status), [200, 200]);
    assert.equal(orders().length, 1);
  });
  test('a write that failed does not stop the retry behind it', async () => {
    const body = { interaction_id: REC, heard: 'one ribeye', items: [{ name: 'ribeye', qty: 1 }] };
    supa.failWrites = true;
    assert.equal((await post('orders', body)).status, 502);
    supa.failWrites = false;
    assert.equal((await post('orders', body)).status, 200);
    assert.equal(orders().length, 1);
  });
  test('a whole transcript listed as one row keeps its end, and is not left for the menu pass to rename', async () => {
    const heard = `${'two ribeyes medium rare and a wedge salad, '.repeat(12)}and she has a shellfish allergy`;
    await post('orders', { interaction_id: REC, heard, items: [{ name: heard, qty: 1 }] });
    assert.equal(orders()[0].name, heard);
    assert.ok(orders()[0].standardized_at);
  });
  test('nothing to list is refused', async () => {
    assert.equal((await post('orders', { heard: 'hello', items: [] })).status, 400);
    assert.equal((await post('orders', { heard: 'hello', items: [{ name: '  ' }] })).status, 400);
  });
});

describe('matching to the menu', () => {
  const seed = (note) => { supa.tables.cg_orders = [{ id: ROW, name: 'salmon', kind: 'other', qty: 1, note, standardized_at: null },
    { id: ROW2, name: 'a beer', kind: 'other', qty: 1, note: 'cold', standardized_at: null }]; };
  const match = (note) => post('orders/standardize', { updates: [
    { id: ROW, kind: 'dish', item_id: 'Seared Salmon', name: 'Seared Salmon', ...(note === undefined ? {} : { note }) }, { id: ROW2 }] });

  test('a matched row takes the menu name; one left as heard only stops waiting', async () => {
    seed(null);
    await match('med');
    const [a, b] = orders();
    assert.deepEqual([a.name, a.kind, a.item_id, a.note], ['Seared Salmon', 'dish', 'Seared Salmon', 'med']);
    assert.deepEqual([b.name, b.note], ['a beer', 'cold']);
    assert.ok(a.standardized_at && b.standardized_at);
  });
  test('a note is never emptied', async () => {
    for (const empty of [null, '', '   ']) {
      seed('no butter');
      await match(empty);
      assert.equal(orders()[0].note, 'no butter');
    }
  });
  test('a note already there is kept word for word, whatever it says', async () => {
    for (const note of ['medium, she is allergic to tree nuts', 'celiac', 'gluten free, sauce on the side', 'no nuts']) {
      seed(note);
      await match('medium');
      assert.equal(orders()[0].note, note);
      assert.equal(orders()[0].name, 'Seared Salmon');
    }
  });
});

describe('marking done', () => {
  beforeEach(() => { supa.tables.cg_orders = [{ id: ROW, name: 'a' }, { id: ROW2, name: 'b' }]; });
  const open = () => orders().filter((o) => !o.done_at).map((o) => o.name);
  test('one, or all when asked in so many words', async () => {
    await post('orders/done', { id: ROW });
    assert.deepEqual(open(), ['b']);
    assert.equal((await post('orders/done', { all: 'yes' })).status, 400);
    assert.deepEqual(open(), ['b']);
    await post('orders/done', { all: true });
    assert.deepEqual(open(), []);
  });
});

describe('failure reports', () => {
  const base = { at: '2026-01-02T03:04:05Z', device: 'watch', build: '53', interaction_id: REC };
  test('a failure is raised, and one of the network is counted', () => {
    const raised = menuFailure({ ...base, kind: 'orders_failed', error: 'The model did not call add_orders' });
    assert.equal(raised.message, 'menu watch orders_failed: The model did not call add_orders');
    assert.equal(raised.occurrence, false);
    assert.equal(raised.context.interaction, REC);
    for (const error of ['The request timed out.', 'Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost."']) {
      assert.equal(menuFailure({ ...base, kind: 'api_error', error }).occurrence, true, error);
    }
  });
  test('a kind nobody listed here is reported all the same, even with no error text', () => {
    assert.match(menuFailure({ ...base, kind: 'brand_new_failure' }).message, /^menu watch brand_new_failure/);
  });
  test('what the hub already reported is not reported twice; what Anthropic or Supabase answered is', () => {
    for (const error of ['http(502)', 'http(422)', 'HTTP 502: {"error":"supabase POST cg_orders -> 500"}',
      String.raw`httpError(502, "{\"error\":\"supabase POST cg_orders -> 500\"}")`]) {
      assert.equal(menuFailure({ ...base, kind: 'k', error }), null, error);
    }
    for (const error of ['HTTP 529: {"type":"error","error":{"type":"overloaded_error"}}', String.raw`httpError(529, "{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}")`,
      String.raw`httpError(400, "{\"error\":\"bad item\"}")`, 'Supabase HTTP 503: x', 'HTTP 400: {"error":"bad item"}']) {
      assert.equal(menuFailure({ ...base, kind: 'k', error }).occurrence, false, error);
    }
  });
  test('what is not a failure is skipped', () => {
    for (const bad of [null, 'x', 7, {}, { kind: 5 }]) assert.equal(menuFailure(bad), null);
  });
  test('the route hands them to the reporter', async () => {
    const r = await post('failures', { failures: [{ ...base, kind: 'cache_failed', tool: 'menu_dishes', error: 'bad row' }, null] });
    assert.equal(r.status, 204);
    let line;
    for (let i = 0; i < 50 && !line; i++) {
      await new Promise((done) => setTimeout(done, 50));
      if (fs.existsSync(spool)) line = fs.readFileSync(spool, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => /cache_failed/.test(l.item.message));
    }
    assert.equal(line.kind, 'error');
    assert.equal(line.item.machine, 'client');
    assert.equal(line.item.service, 'menu-app');
    assert.equal((await post('failures', {})).status, 400);
  });
});
